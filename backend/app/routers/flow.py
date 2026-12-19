"""Flowchart layout persistence, optimistic lock, unlock, pin-prechecked confirm freeze, and diff."""
from __future__ import annotations

import json
import sqlite3
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from ..auth import get_current_user, require_owner_or_b
from ..db import get_db, tx, utc_now, write_audit
from ..errors import AppError
from ..services.flow_gen import compute_snapshot_hash, diff_flows
from ..services.pinmap import (
    BUILTIN_PINMAPS,
    ESP32_S3_PINMAP,
    normalize_board,
    parse_pin,
    pinmap_checksum,
    precheck_flow_pins,
)

router = APIRouter(prefix="/api/flow")


class LayoutUpdateRequest(BaseModel):
    base_version: int
    title: Optional[str] = None
    nodes: List[Dict[str, Any]]
    edges: List[Dict[str, Any]]


class BaseVersionRequest(BaseModel):
    base_version: int


def _normalize_nodes_edges(
    nodes: List[Dict[str, Any]],
    edges: List[Dict[str, Any]],
) -> tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    seen_ids: set[str] = set()
    clean_nodes: List[Dict[str, Any]] = []
    for n in nodes:
        nid = str(n.get("id") or "").strip()
        if not nid:
            raise AppError(422, "INVALID_FLOW", "存在缺少 id 的节点")
        if nid in seen_ids:
            raise AppError(422, "INVALID_FLOW", f"节点 id 重复: {nid}")
        seen_ids.add(nid)
        pos = n.get("position") or {}
        data = dict(n.get("data") or {})
        # Normalize pin fields to ints (or None) while accepting "GPIO4" strings
        if "pin" in data:
            if data["pin"] in (None, ""):
                data["pin"] = None
            else:
                parsed = parse_pin(data["pin"])
                data["pin"] = parsed if parsed is not None else data["pin"]
        for k in ("sda", "scl"):
            if k in data and data[k] not in (None, ""):
                parsed = parse_pin(data[k])
                data[k] = parsed if parsed is not None else data[k]
        if "interval" in data and data["interval"] not in (None, ""):
            try:
                data["interval"] = int(data["interval"])
            except (TypeError, ValueError):
                pass
        clean_nodes.append(
            {
                "id": nid,
                "type": str(n.get("type") or "sensor"),
                "label": str(n.get("label") or nid),
                "position": {"x": round(float(pos.get("x", 0)), 1), "y": round(float(pos.get("y", 0)), 1)},
                "data": data,
            }
        )

    clean_edges: List[Dict[str, Any]] = []
    for idx, e in enumerate(edges):
        src = str(e.get("source") or "").strip()
        tgt = str(e.get("target") or "").strip()
        if src not in seen_ids or tgt not in seen_ids:
            raise AppError(422, "INVALID_EDGE", f"连线端点不存在: {src} -> {tgt}")
        clean_edges.append(
            {
                "id": str(e.get("id") or f"e_{src}_{tgt}_{idx}"),
                "source": src,
                "target": tgt,
                "label": str(e.get("label") or ""),
            }
        )
    return clean_nodes, clean_edges


def build_flow_summary_dto(conn: sqlite3.Connection, row: sqlite3.Row) -> Dict[str, Any]:
    owner = conn.execute("SELECT username FROM users WHERE id=?", (row["owner_id"],)).fetchone()
    return {
        "id": row["id"],
        "owner_id": row["owner_id"],
        "owner_username": owner["username"] if owner else "unknown",
        "title": row["title"],
        "board": row["board"],
        "status": row["status"],
        "version": int(row["version"]),
        "confirm_round": int(row["confirm_round"]),
        "confirmed_by": row["confirmed_by"],
        "confirmed_at": row["confirmed_at"],
        "snapshot_hash": row["snapshot_hash"],
        "updated_at": row["updated_at"],
    }


def build_flow_detail_dto(conn: sqlite3.Connection, row: sqlite3.Row) -> Dict[str, Any]:
    summary = build_flow_summary_dto(conn, row)
    ans = conn.execute("SELECT answers_json FROM questionnaire_answers WHERE id=?", (row["answer_id"],)).fetchone()
    graph = json.loads(row["graph_json"] or '{"nodes":[],"edges":[]}')
    frozen = json.loads(row["frozen_package_json"]) if row["frozen_package_json"] else None
    return {
        **summary,
        "questionnaire_id": row["questionnaire_id"],
        "questionnaire_rev": int(row["questionnaire_rev"]),
        "answer_id": row["answer_id"],
        "answers": json.loads(ans["answers_json"]) if ans else {},
        "nodes": graph.get("nodes") or [],
        "edges": graph.get("edges") or [],
        "frozen_package": frozen,
    }


@router.get("")
def list_flows(
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    if user["role"] == "B":
        rows = conn.execute("SELECT * FROM flow_graphs ORDER BY updated_at DESC").fetchall()
    else:
        rows = conn.execute("SELECT * FROM flow_graphs WHERE owner_id=? ORDER BY updated_at DESC", (int(user["id"]),)).fetchall()
    return {"items": [build_flow_summary_dto(conn, r) for r in rows]}


@router.get("/{flow_id}")
def get_flow(
    flow_id: str,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    row = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    if not row:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(row["owner_id"]), f"GET /api/flow/{flow_id}", "流程图")
    return build_flow_detail_dto(conn, row)


@router.put("/{flow_id}/layout")
def update_layout(
    flow_id: str,
    body: LayoutUpdateRequest,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    nodes, edges = _normalize_nodes_edges(body.nodes, body.edges)
    now = utc_now()
    graph_json = json.dumps({"nodes": nodes, "edges": edges}, ensure_ascii=False)

    pre_row = conn.execute("SELECT owner_id FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    if not pre_row:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(pre_row["owner_id"]), f"PUT /api/flow/{flow_id}/layout", "流程图")

    with tx(conn):
        row = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
        if not row:
            raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")

        was_confirmed = row["status"] == "confirmed"
        new_title = body.title.strip() if body.title and body.title.strip() else row["title"]
        # Infer board from init node if updated
        init_node = next((n for n in nodes if n.get("type") == "init"), None)
        new_board = normalize_board(str((init_node.get("data") or {}).get("board") or row["board"])) if init_node else row["board"]

        cur = conn.execute(
            """
            UPDATE flow_graphs
            SET title=?, board=?, graph_json=?, status='draft', snapshot_hash=NULL,
                frozen_package_json=NULL, version=version+1, updated_at=?
            WHERE id=? AND version=?
            """,
            (new_title, new_board, graph_json, now, flow_id, body.base_version),
        )
        if cur.rowcount == 0:
            raise AppError(409, "VERSION_CONFLICT", "流程图已在其他会话被修改，请刷新加载最新版本")

        new_ver = body.base_version + 1
        event_type = "unlocked_by_edit" if was_confirmed else "saved"
        conn.execute(
            """
            INSERT INTO flow_versions(
                flow_id, version, event_type, status, graph_json, frozen_package_json,
                snapshot_hash, actor_name, created_at
            ) VALUES (?, ?, ?, 'draft', ?, NULL, NULL, ?, ?)
            """,
            (flow_id, new_ver, event_type, graph_json, user["username"], now),
        )
        write_audit(
            conn,
            int(user["id"]),
            user["username"],
            "flow_save",
            flow_id,
            f"保存布局 v{new_ver}（{'由 confirmed 自动退回 draft' if was_confirmed else '草稿更新'}，节点 {len(nodes)}，连线 {len(edges)}）",
        )
        fresh = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
        return build_flow_detail_dto(conn, fresh)


@router.post("/{flow_id}/unlock")
def unlock_flow(
    flow_id: str,
    body: BaseVersionRequest,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    now = utc_now()
    pre_row = conn.execute("SELECT owner_id FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    if not pre_row:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(pre_row["owner_id"]), f"POST /api/flow/{flow_id}/unlock", "流程图")

    with tx(conn):
        row = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
        if not row:
            raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")

        cur = conn.execute(
            """
            UPDATE flow_graphs
            SET status='draft', snapshot_hash=NULL, frozen_package_json=NULL,
                version=version+1, updated_at=?
            WHERE id=? AND version=?
            """,
            (now, flow_id, body.base_version),
        )
        if cur.rowcount == 0:
            raise AppError(409, "VERSION_CONFLICT", "流程图版本已变更，请刷新后重试")

        new_ver = body.base_version + 1
        conn.execute(
            """
            INSERT INTO flow_versions(
                flow_id, version, event_type, status, graph_json, frozen_package_json,
                snapshot_hash, actor_name, created_at
            ) VALUES (?, ?, 'unlocked', 'draft', ?, NULL, NULL, ?, ?)
            """,
            (flow_id, new_ver, row["graph_json"], user["username"], now),
        )
        write_audit(conn, int(user["id"]), user["username"], "flow_unlock", flow_id, f"解锁流程图退回 draft (v{new_ver})")
        fresh = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
        return build_flow_detail_dto(conn, fresh)


@router.post("/{flow_id}/confirm")
def confirm_flow(
    flow_id: str,
    body: BaseVersionRequest,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    now = utc_now()
    pre_row = conn.execute("SELECT owner_id FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    if not pre_row:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(pre_row["owner_id"]), f"POST /api/flow/{flow_id}/confirm", "流程图")

    with tx(conn):
        row = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
        if not row:
            raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")

        if int(row["version"]) != body.base_version:
            raise AppError(409, "VERSION_CONFLICT", "流程图已在其他会话更新，请刷新后再确认")

        graph = json.loads(row["graph_json"] or '{"nodes":[],"edges":[]}')
        nodes = graph.get("nodes") or []
        edges = graph.get("edges") or []
        if not nodes:
            raise AppError(422, "EMPTY_FLOW", "流程图为空，无法确认")

        board = normalize_board(row["board"] or "ESP32-S3")
        kb_row = conn.execute(
            """
            SELECT * FROM rag_docs
            WHERE scope='fixed' AND board=? AND status='active' AND pinmap_json != '{}'
            ORDER BY updated_at DESC LIMIT 1
            """,
            (board,),
        ).fetchone()

        if kb_row:
            pm = json.loads(kb_row["pinmap_json"] or "{}")
            bk_info: Optional[Dict[str, Any]] = {
                "doc_id": kb_row["id"],
                "rev": int(kb_row["current_rev"]),
                "version_label": kb_row["version_label"],
                "firmware": kb_row["firmware"],
                "pinmap_checksum": pinmap_checksum(pm),
            }
        else:
            pm = BUILTIN_PINMAPS.get(board) or ESP32_S3_PINMAP
            bk_info = None

        constraints = {
            "valid_gpios": list(pm.get("valid_gpios") or []),
            "forbidden_gpios": {str(k): str(v) for k, v in (pm.get("forbidden_gpios") or {}).items()},
            "warning_gpios": {str(k): str(v) for k, v in (pm.get("warning_gpios") or {}).items()},
            "adc_gpios": list(pm.get("adc_gpios") or []),
            "i2c_default": pm.get("i2c_default"),
            "max_loop_ms": int(pm.get("max_loop_ms") or 60000),
        }

        pin_errors, _ = precheck_flow_pins(nodes, constraints)
        if pin_errors:
            raise AppError(422, "PIN_PRECHECK_FAILED", "确认前引脚预检未通过，请修正标红节点后重试", errors=pin_errors)

        ans_row = conn.execute("SELECT answers_json FROM questionnaire_answers WHERE id=?", (row["answer_id"],)).fetchone()
        answers = json.loads(ans_row["answers_json"]) if ans_row else {}
        new_ver = int(row["version"]) + 1
        new_round = int(row["confirm_round"]) + 1

        pkg_no_hash: Dict[str, Any] = {
            "flow_id": flow_id,
            "flow_version": new_ver,
            "confirm_round": new_round,
            "status": "confirmed",
            "questionnaire": {"id": row["questionnaire_id"], "rev": int(row["questionnaire_rev"])},
            "answers": answers,
            "board": board,
            "board_knowledge": bk_info,
            "constraints": constraints,
            "nodes": nodes,
            "edges": edges,
            "confirmed_by": user["username"],
            "confirmed_at": now,
        }
        snap_hash = compute_snapshot_hash(pkg_no_hash)
        frozen_pkg = {**pkg_no_hash, "snapshot_hash": snap_hash}
        frozen_json = json.dumps(frozen_pkg, ensure_ascii=False)

        cur = conn.execute(
            """
            UPDATE flow_graphs
            SET status='confirmed', version=?, confirm_round=?, confirmed_by_id=?, confirmed_by=?,
                confirmed_at=?, snapshot_hash=?, frozen_package_json=?, updated_at=?
            WHERE id=? AND version=?
            """,
            (new_ver, new_round, int(user["id"]), user["username"], now, snap_hash, frozen_json, now, flow_id, body.base_version),
        )
        if cur.rowcount == 0:
            raise AppError(409, "VERSION_CONFLICT", "流程图版本冲突，请刷新后重试")

        conn.execute(
            """
            INSERT INTO flow_versions(
                flow_id, version, event_type, status, graph_json, frozen_package_json,
                snapshot_hash, actor_name, created_at
            ) VALUES (?, ?, 'confirmed', 'confirmed', ?, ?, ?, ?, ?)
            """,
            (flow_id, new_ver, row["graph_json"], frozen_json, snap_hash, user["username"], now),
        )
        write_audit(
            conn,
            int(user["id"]),
            user["username"],
            "flow_confirm",
            flow_id,
            f"第 {new_round} 轮确认锁定 (v{new_ver}, hash={snap_hash[:12]}, KB={bk_info['version_label'] if bk_info else 'builtin'})",
        )
        fresh = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
        return build_flow_detail_dto(conn, fresh)


@router.get("/{flow_id}/versions")
def get_flow_versions(
    flow_id: str,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    row = conn.execute("SELECT owner_id FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    if not row:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(row["owner_id"]), f"GET /api/flow/{flow_id}/versions", "流程图")
    vers = conn.execute("SELECT * FROM flow_versions WHERE flow_id=? ORDER BY version DESC", (flow_id,)).fetchall()
    return {
        "flow_id": flow_id,
        "items": [
            {
                "version": int(v["version"]),
                "event_type": v["event_type"],
                "status": v["status"],
                "snapshot_hash": v["snapshot_hash"],
                "actor_name": v["actor_name"],
                "created_at": v["created_at"],
            }
            for v in vers
        ],
    }


@router.get("/{flow_id}/diff")
def get_flow_diff(
    flow_id: str,
    from_ver: int = Query(..., alias="from"),
    to_ver: int = Query(..., alias="to"),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    row = conn.execute("SELECT owner_id FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    if not row:
        raise AppError(404, "FLOW_NOT_FOUND", "流程图不存在")
    require_owner_or_b(conn, user, int(row["owner_id"]), f"GET /api/flow/{flow_id}/diff", "流程图")
    v1 = conn.execute("SELECT graph_json FROM flow_versions WHERE flow_id=? AND version=?", (flow_id, from_ver)).fetchone()
    v2 = conn.execute("SELECT graph_json FROM flow_versions WHERE flow_id=? AND version=?", (flow_id, to_ver)).fetchone()
    if not v1 or not v2:
        raise AppError(404, "VERSION_NOT_FOUND", "对比的流程图版本不存在")
    return diff_flows(from_ver, to_ver, json.loads(v1["graph_json"]), json.loads(v2["graph_json"]))
