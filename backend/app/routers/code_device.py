"""Code generation (strict 409 gate + 3-phase non-locking TX) and simulated device queue."""
from __future__ import annotations

import json
import sqlite3
import uuid
from typing import Any, Dict, List

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ..auth import get_current_user, require_flag, require_owner_or_b
from ..db import get_db, tx, utc_now, write_audit
from ..errors import AppError
from ..services.flow_gen import compute_snapshot_hash
from ..services.llm_gateway import _record_llm_call, call_llm, check_quota
from ..services.simulator import enqueue_job
from ..services.validator import strip_code_fences, validate_micropython

router = APIRouter()


class GenerateCodeRequest(BaseModel):
    flow_id: str
    snapshot_hash: str
    provider: str = "mock"
    model: str = "mpy-template-v1"


class SimulateDeviceRequest(BaseModel):
    code_id: str


def _code_dto(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "id": row["id"],
        "owner_id": row["owner_id"],
        "flow_id": row["flow_id"],
        "flow_version": int(row["flow_version"]),
        "snapshot_hash": row["snapshot_hash"],
        "board": row["board"],
        "board_knowledge_ref": row["board_knowledge_ref"],
        "code": row["code"],
        "syntax_ok": bool(row["syntax_ok"]),
        "pin_ok": bool(row["pin_ok"]),
        "validation": json.loads(row["validation_json"] or "{}"),
        "provider": row["provider"],
        "model": row["model"],
        "cost_micro_usd": int(row["cost_micro_usd"]),
        "created_at": row["created_at"],
    }


def _mask_username(name: str) -> str:
    if len(name) <= 2:
        return name[0] + "***"
    return name[:2] + "***"


def _job_summary_dto(row: sqlite3.Row, viewer: Dict[str, Any]) -> Dict[str, Any]:
    is_mine = int(row["user_id"]) == int(viewer["id"])
    show_name = row["username"] if (viewer["role"] == "B" or is_mine) else _mask_username(row["username"])
    return {
        "id": row["id"],
        "user_id": row["user_id"],
        "username": show_name,
        "is_mine": is_mine,
        "flow_id": row["flow_id"],
        "code_id": row["code_id"],
        "board": row["board"],
        "status": row["status"],
        "created_at": row["created_at"],
        "started_at": row["started_at"],
        "finished_at": row["finished_at"],
    }


@router.post("/api/code/generate")
def generate_code(
    body: GenerateCodeRequest,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    # Phase 1: short read-only validation before external LLM IO
    row = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (body.flow_id,)).fetchone()
    if not row:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(row["owner_id"]), f"POST /api/code/generate ({body.flow_id})", "流程图")
    require_flag(conn, user, "can_generate", "POST /api/code/generate", "生成代码")
    check_quota(conn, int(user["id"]))

    if row["status"] != "confirmed" or not row["snapshot_hash"] or not row["frozen_package_json"]:
        raise AppError(409, "FLOW_NOT_CONFIRMED", "流程图尚未确认锁定（当前为 draft），禁止生成可下发代码")

    if not body.snapshot_hash or body.snapshot_hash != row["snapshot_hash"]:
        raise AppError(409, "SNAPSHOT_HASH_MISMATCH", "传入的 snapshot_hash 与当前已确认版本不匹配，可能已修改或过期，请重新确认")

    frozen_pkg = json.loads(row["frozen_package_json"])
    recomputed = compute_snapshot_hash(frozen_pkg)
    if recomputed != row["snapshot_hash"]:
        raise AppError(409, "SNAPSHOT_TAMPERED", "冻结需求包哈希校验失败，请重新确认流程图")

    bk = frozen_pkg.get("board_knowledge")
    kb_snippets = ""
    kb_ref = "builtin-pinmap"
    if bk and isinstance(bk, dict) and bk.get("doc_id"):
        kb_ref = f"{bk['doc_id']}@rev{bk['rev']}({bk['version_label']})"
        chunks = conn.execute(
            "SELECT heading, restricted_snippet, content FROM rag_chunks WHERE doc_id=? AND rev=? ORDER BY chunk_index ASC LIMIT 4",
            (bk["doc_id"], int(bk["rev"])),
        ).fetchall()
        kb_snippets = "\n".join(
            f"- {c['heading']}: {c['content'] if user['role'] == 'B' else c['restricted_snippet']}"
            for c in chunks
        )

    constraints = frozen_pkg.get("constraints") or {}
    board = str(frozen_pkg.get("board") or row["board"])
    flow_ver = int(row["version"])
    expected_hash = str(row["snapshot_hash"])

    # Phase 2: call LLM & run static AST validator WITHOUT holding a DB write lock
    compact_pkg = {
        "flow_id": frozen_pkg.get("flow_id"),
        "flow_version": frozen_pkg.get("flow_version"),
        "board": board,
        "board_knowledge": bk,
        "answers": frozen_pkg.get("answers"),
        "nodes": frozen_pkg.get("nodes"),
        "edges": frozen_pkg.get("edges"),
        "forbidden_gpios": sorted((constraints.get("forbidden_gpios") or {}).keys()),
        "i2c_default": constraints.get("i2c_default"),
        "snapshot_hash": expected_hash[:16],
    }
    messages = [
        {
            "role": "system",
            "content": (
                f"你是资深 {board} MicroPython 嵌入式工程师。"
                "请直接输出精简、可直接运行的纯净 MicroPython main.py 代码（控制在 80 行以内，只输出 ```python 代码块，不要任何解释文字）。"
                "禁止导入 subprocess/socket/os.system/eval/exec；严格使用冻结需求包节点指定的 GPIO 引脚，不得使用 forbidden_gpios；包含 WDT 看门狗与 try/except 异常安全关断。"
            ),
        },
        {
            "role": "user",
            "content": (
                f"【冻结需求包】{json.dumps(compact_pkg, ensure_ascii=False, separators=(',', ':'))}\n"
                f"【板卡知识 {kb_ref}】{kb_snippets or '按上述约束'}\n"
                "请输出完整 MicroPython main.py 代码块。"
            ),
        },
    ]

    llm_res = call_llm(
        user_id=int(user["id"]),
        scene="code_gen",
        provider=body.provider,
        model=body.model,
        messages=messages,
        conn_for_check_and_bill=conn,
        mock_frozen_pkg=frozen_pkg,
        record_billing=False,
    )

    clean_code = strip_code_fences(llm_res["content"])
    report = validate_micropython(clean_code, constraints, frozen_pkg.get("nodes") or [])
    code_id = f"code_{uuid.uuid4().hex[:10]}"
    now = utc_now()

    # Phase 3: short BEGIN IMMEDIATE transaction re-checking confirmation state + billing
    changed_during_gen = False
    with tx(conn):
        _record_llm_call(
            conn,
            int(user["id"]),
            "code_gen",
            llm_res["provider"],
            llm_res["model"],
            llm_res["prompt_tokens"],
            llm_res["completion_tokens"],
            llm_res["usage_estimated"],
            llm_res["cost_micro_usd"],
            llm_res["latency_ms"],
            success=True,
            standalone_tx=False,
        )
        fresh = conn.execute("SELECT status, snapshot_hash FROM flow_graphs WHERE id=?", (body.flow_id,)).fetchone()
        if not fresh or fresh["status"] != "confirmed" or fresh["snapshot_hash"] != expected_hash:
            changed_during_gen = True
            write_audit(
                conn,
                int(user["id"]),
                user["username"],
                "code_generate",
                body.flow_id,
                "生成期间流程图被解锁/修改，已按 409 拦截落库（本次调用已计费）",
            )
        else:
            conn.execute(
                """
                INSERT INTO generated_codes(
                    id, owner_id, flow_id, flow_version, snapshot_hash, board, board_knowledge_ref,
                    code, syntax_ok, pin_ok, validation_json, provider, model, cost_micro_usd, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    code_id,
                    int(user["id"]),
                    body.flow_id,
                    flow_ver,
                    expected_hash,
                    board,
                    kb_ref,
                    clean_code,
                    1 if report["syntax_ok"] else 0,
                    1 if report["pin_ok"] else 0,
                    json.dumps(report, ensure_ascii=False),
                    llm_res["provider"],
                    llm_res["model"],
                    int(llm_res["cost_micro_usd"]),
                    now,
                ),
            )
            write_audit(
                conn,
                int(user["id"]),
                user["username"],
                "code_generate",
                code_id,
                f"基于 {body.flow_id}@{expected_hash[:12]} 生成 MicroPython 代码 ({llm_res['provider']}/{llm_res['model']}, syntax={report['syntax_ok']}, pin={report['pin_ok']})",
            )

    if changed_during_gen:
        raise AppError(409, "FLOW_CHANGED_DURING_GENERATION", "生成期间流程图已被修改或解锁，结果已拦截，请重新确认后再生成")

    saved = conn.execute("SELECT * FROM generated_codes WHERE id=?", (code_id,)).fetchone()
    return _code_dto(saved)


@router.get("/api/flow/{flow_id}/codes")
def list_flow_codes(
    flow_id: str,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    frow = conn.execute("SELECT owner_id FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    if not frow:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(frow["owner_id"]), f"GET /api/flow/{flow_id}/codes", "流程图代码")
    rows = conn.execute("SELECT * FROM generated_codes WHERE flow_id=? ORDER BY created_at DESC", (flow_id,)).fetchall()
    return {"items": [_code_dto(r) for r in rows]}


@router.get("/api/code/{code_id}")
def get_code(
    code_id: str,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    row = conn.execute("SELECT * FROM generated_codes WHERE id=?", (code_id,)).fetchone()
    if not row:
        raise AppError(404, "CODE_NOT_FOUND", "代码记录不存在")
    require_owner_or_b(conn, user, int(row["owner_id"]), f"GET /api/code/{code_id}", "代码记录")
    return _code_dto(row)


@router.post("/api/device/simulate")
def simulate_device(
    body: SimulateDeviceRequest,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    code_row = conn.execute("SELECT * FROM generated_codes WHERE id=?", (body.code_id,)).fetchone()
    if not code_row:
        raise AppError(404, "CODE_NOT_FOUND", "代码记录不存在")
    require_owner_or_b(conn, user, int(code_row["owner_id"]), f"POST /api/device/simulate ({body.code_id})", "代码记录")
    require_flag(conn, user, "can_generate", "POST /api/device/simulate", "模拟下发")

    flow_row = conn.execute("SELECT status, snapshot_hash FROM flow_graphs WHERE id=?", (code_row["flow_id"],)).fetchone()
    if not flow_row or flow_row["status"] != "confirmed" or flow_row["snapshot_hash"] != code_row["snapshot_hash"]:
        raise AppError(409, "FLOW_NOT_CONFIRMED", "该代码对应的流程图已被修改或解锁，请重新确认并生成后再下发")

    if not int(code_row["syntax_ok"]) or not int(code_row["pin_ok"]):
        report = json.loads(code_row["validation_json"] or "{}")
        raise AppError(
            422,
            "CODE_VALIDATION_FAILED",
            "代码语法或引脚校验未通过，禁止下发至模拟设备",
            errors=[{"message": e} for e in (report.get("errors") or [])],
        )

    job_id = f"job_{uuid.uuid4().hex[:8]}"
    now = utc_now()
    init_logs = [{"ts": now, "level": "INFO", "stage": "boot", "message": f"任务 {job_id} 已入队，等待虚拟设备空闲"}]
    with tx(conn):
        conn.execute(
            """
            INSERT INTO device_jobs(
                id, user_id, username, flow_id, code_id, board, status, logs_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)
            """,
            (
                job_id,
                int(user["id"]),
                user["username"],
                code_row["flow_id"],
                code_row["id"],
                code_row["board"],
                json.dumps(init_logs, ensure_ascii=False),
                now,
            ),
        )
        write_audit(conn, int(user["id"]), user["username"], "device_simulate", job_id, f"模拟下发代码 {code_row['id']} 至 {code_row['board']}")

    enqueue_job(job_id)
    jrow = conn.execute("SELECT * FROM device_jobs WHERE id=?", (job_id,)).fetchone()
    return _job_summary_dto(jrow, user)


@router.get("/api/device/jobs")
def list_device_jobs(
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    rows = conn.execute("SELECT * FROM device_jobs ORDER BY created_at DESC LIMIT 40").fetchall()
    return {"items": [_job_summary_dto(r, user) for r in rows]}


@router.get("/api/device/jobs/{job_id}")
def get_device_job_detail(
    job_id: str,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    row = conn.execute("SELECT * FROM device_jobs WHERE id=?", (job_id,)).fetchone()
    if not row:
        raise AppError(404, "JOB_NOT_FOUND", "设备任务不存在")
    require_owner_or_b(conn, user, int(row["user_id"]), f"GET /api/device/jobs/{job_id}", "设备任务日志")
    code_row = conn.execute("SELECT code FROM generated_codes WHERE id=?", (row["code_id"],)).fetchone()
    return {
        **_job_summary_dto(row, user),
        "logs": json.loads(row["logs_json"] or "[]"),
        "code": code_row["code"] if code_row else "",
    }
