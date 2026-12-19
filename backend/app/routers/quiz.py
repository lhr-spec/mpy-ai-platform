"""Questionnaire upload, live validation, visual editor versioning, diff, and answer->flowchart submission."""
from __future__ import annotations

import json
import sqlite3
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, File, Form, Query, UploadFile
from pydantic import BaseModel, ConfigDict, Field

from ..auth import get_current_user, require_flag
from ..db import get_db, tx, utc_now, write_audit
from ..errors import AppError
from ..services.flow_gen import generate_flow_from_answers
from ..services.pinmap import BUILTIN_PINMAPS, normalize_board
from ..services.quiz_schema import (
    diff_questionnaires,
    parse_template_bytes,
    validate_and_clean_answers,
    validate_schema,
)
from ..services.rag_index import bump_version_label

router = APIRouter(prefix="/api/questionnaires")


class UpdateQuizRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    schema_data: Dict[str, Any] = Field(alias="schema")
    version_label: Optional[str] = None
    change_note: Optional[str] = None


class SubmitAnswersRequest(BaseModel):
    template_rev: int
    answers: Dict[str, Any]


def _template_summary(conn: sqlite3.Connection, tpl: sqlite3.Row) -> Dict[str, Any]:
    cur_v = conn.execute(
        "SELECT warnings_json FROM questionnaire_versions WHERE template_id=? AND rev=?",
        (tpl["id"], tpl["current_rev"]),
    ).fetchone()
    creator = conn.execute("SELECT username FROM users WHERE id=?", (tpl["created_by"],)).fetchone()
    schema = json.loads(tpl["schema_json"] or "{}")
    return {
        "id": tpl["id"],
        "title": tpl["title"],
        "current_rev": int(tpl["current_rev"]),
        "version_label": tpl["version_label"],
        "question_count": len(schema.get("questions") or []),
        "warnings": json.loads(cur_v["warnings_json"] or "[]") if cur_v else [],
        "created_by_username": creator["username"] if creator else "unknown",
        "updated_at": tpl["updated_at"],
    }


def _template_detail(conn: sqlite3.Connection, tpl: sqlite3.Row, rev: Optional[int] = None) -> Dict[str, Any]:
    summary = _template_summary(conn, tpl)
    target_rev = int(rev) if rev is not None else int(tpl["current_rev"])
    vrow = conn.execute(
        "SELECT * FROM questionnaire_versions WHERE template_id=? AND rev=?",
        (tpl["id"], target_rev),
    ).fetchone()
    if not vrow:
        raise AppError(404, "VERSION_NOT_FOUND", f"未找到问卷版本 rev {target_rev}")

    all_vers = conn.execute(
        """
        SELECT qv.*, u.username AS created_by_username
        FROM questionnaire_versions qv JOIN users u ON u.id = qv.created_by
        WHERE qv.template_id = ? ORDER BY qv.rev DESC
        """,
        (tpl["id"],),
    ).fetchall()
    return {
        **summary,
        "rev": target_rev,
        "schema": json.loads(vrow["schema_json"]),
        "warnings": json.loads(vrow["warnings_json"] or "[]"),
        "versions": [
            {
                "rev": int(vr["rev"]),
                "version_label": vr["version_label"],
                "raw_format": vr["raw_format"],
                "warnings": json.loads(vr["warnings_json"] or "[]"),
                "change_note": vr["change_note"],
                "created_by_username": vr["created_by_username"],
                "created_at": vr["created_at"],
            }
            for vr in all_vers
        ],
    }


@router.post("/upload")
async def upload_questionnaire(
    file: UploadFile = File(...),
    template_id: str = Form(""),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    require_flag(conn, user, "can_upload", "POST /api/questionnaires/upload", "上传问卷模板")
    raw = await file.read()
    if len(raw) > 2 * 1024 * 1024:
        raise AppError(413, "PAYLOAD_TOO_LARGE", "问卷模板文件超过 2 MB")
    try:
        schema, fmt = parse_template_bytes(raw, file.filename or "template.json")
    except Exception as exc:
        raise AppError(422, "TEMPLATE_PARSE_ERROR", f"模板解析失败: {exc}")

    errors, warnings = validate_schema(schema)
    if errors:
        raise AppError(422, "TEMPLATE_SCHEMA_INVALID", f"问卷 Schema 校验未通过（共 {len(errors)} 项错误）", errors=errors)

    now = utc_now()
    title = str(schema.get("title")).strip()
    schema_json = json.dumps(schema, ensure_ascii=False)
    warn_json = json.dumps(warnings, ensure_ascii=False)

    with tx(conn):
        if template_id.strip():
            tpl = conn.execute("SELECT * FROM questionnaire_templates WHERE id=?", (template_id.strip(),)).fetchone()
            if not tpl:
                raise AppError(404, "TEMPLATE_NOT_FOUND", "指定 template_id 不存在")
            existing_labels = {
                r["version_label"]
                for r in conn.execute("SELECT version_label FROM questionnaire_versions WHERE template_id=?", (tpl["id"],)).fetchall()
            }
            new_rev = int(tpl["current_rev"]) + 1
            ver_label = str(schema.get("version_label") or f"v{new_rev}").strip()
            if ver_label in existing_labels:
                ver_label = bump_version_label(ver_label, existing_labels)
            conn.execute(
                """
                UPDATE questionnaire_templates
                SET title=?, current_rev=?, version_label=?, schema_json=?, updated_at=?
                WHERE id=?
                """,
                (title, new_rev, ver_label, schema_json, now, tpl["id"]),
            )
            conn.execute(
                """
                INSERT INTO questionnaire_versions(
                    template_id, rev, version_label, schema_json, raw_format,
                    warnings_json, change_note, created_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (tpl["id"], new_rev, ver_label, schema_json, fmt, warn_json, f"上传新版本 ({file.filename})", int(user["id"]), now),
            )
            tid = tpl["id"]
        else:
            tid = f"tpl_{uuid.uuid4().hex[:8]}"
            ver_label = str(schema.get("version_label") or "v1").strip()
            conn.execute(
                """
                INSERT INTO questionnaire_templates(
                    id, title, current_rev, version_label, schema_json, created_by, created_at, updated_at
                ) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
                """,
                (tid, title, ver_label, schema_json, int(user["id"]), now, now),
            )
            conn.execute(
                """
                INSERT INTO questionnaire_versions(
                    template_id, rev, version_label, schema_json, raw_format,
                    warnings_json, change_note, created_by, created_at
                ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
                """,
                (tid, ver_label, schema_json, fmt, warn_json, f"上传模板 ({file.filename})", int(user["id"]), now),
            )
        write_audit(conn, int(user["id"]), user["username"], "quiz_upload", tid, f"上传问卷《{title}》({fmt}, {ver_label})")
        tpl_row = conn.execute("SELECT * FROM questionnaire_templates WHERE id=?", (tid,)).fetchone()
        return _template_detail(conn, tpl_row)


@router.post("/validate")
def validate_questionnaire_endpoint(
    payload: Dict[str, Any],
    user: Dict[str, Any] = Depends(get_current_user),
) -> Dict[str, Any]:
    schema = payload.get("schema", payload)
    errors, warnings = validate_schema(schema)
    return {"valid": len(errors) == 0, "errors": errors, "warnings": warnings}


@router.get("")
def list_questionnaires(
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    rows = conn.execute("SELECT * FROM questionnaire_templates ORDER BY updated_at DESC").fetchall()
    return {"items": [_template_summary(conn, r) for r in rows]}


@router.get("/{template_id}")
def get_questionnaire(
    template_id: str,
    rev: Optional[int] = Query(None),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    tpl = conn.execute("SELECT * FROM questionnaire_templates WHERE id=?", (template_id,)).fetchone()
    if not tpl:
        raise AppError(404, "TEMPLATE_NOT_FOUND", "问卷模板不存在")
    return _template_detail(conn, tpl, rev=rev)


@router.get("/{template_id}/versions")
def get_questionnaire_versions(
    template_id: str,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    tpl = conn.execute("SELECT * FROM questionnaire_templates WHERE id=?", (template_id,)).fetchone()
    if not tpl:
        raise AppError(404, "TEMPLATE_NOT_FOUND", "问卷模板不存在")
    rows = conn.execute(
        """
        SELECT qv.*, u.username AS created_by_username
        FROM questionnaire_versions qv JOIN users u ON u.id = qv.created_by
        WHERE qv.template_id = ? ORDER BY qv.rev DESC
        """,
        (template_id,),
    ).fetchall()
    return {
        "template_id": template_id,
        "current_rev": int(tpl["current_rev"]),
        "items": [
            {
                "rev": int(vr["rev"]),
                "version_label": vr["version_label"],
                "raw_format": vr["raw_format"],
                "warnings": json.loads(vr["warnings_json"] or "[]"),
                "change_note": vr["change_note"],
                "created_by_username": vr["created_by_username"],
                "created_at": vr["created_at"],
            }
            for vr in rows
        ],
    }


@router.put("/{template_id}")
def update_questionnaire(
    template_id: str,
    body: UpdateQuizRequest,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    require_flag(conn, user, "can_upload", f"PUT /api/questionnaires/{template_id}", "保存问卷新版本")
    errors, warnings = validate_schema(body.schema_data)
    if errors:
        raise AppError(422, "TEMPLATE_SCHEMA_INVALID", f"问卷校验未通过（共 {len(errors)} 项错误）", errors=errors)

    now = utc_now()
    schema_json = json.dumps(body.schema_data, ensure_ascii=False)
    warn_json = json.dumps(warnings, ensure_ascii=False)
    title = str(body.schema_data.get("title")).strip()

    with tx(conn):
        tpl = conn.execute("SELECT * FROM questionnaire_templates WHERE id=?", (template_id,)).fetchone()
        if not tpl:
            raise AppError(404, "TEMPLATE_NOT_FOUND", "问卷模板不存在")
        existing_labels = {
            r["version_label"]
            for r in conn.execute("SELECT version_label FROM questionnaire_versions WHERE template_id=?", (template_id,)).fetchall()
        }
        new_rev = int(tpl["current_rev"]) + 1
        ver_label = (body.version_label or "").strip() or f"v{new_rev}"
        if ver_label in existing_labels:
            ver_label = bump_version_label(ver_label, existing_labels)

        conn.execute(
            """
            UPDATE questionnaire_templates
            SET title=?, current_rev=?, version_label=?, schema_json=?, updated_at=?
            WHERE id=?
            """,
            (title, new_rev, ver_label, schema_json, now, template_id),
        )
        conn.execute(
            """
            INSERT INTO questionnaire_versions(
                template_id, rev, version_label, schema_json, raw_format,
                warnings_json, change_note, created_by, created_at
            ) VALUES (?, ?, ?, ?, 'editor', ?, ?, ?, ?)
            """,
            (template_id, new_rev, ver_label, schema_json, warn_json, body.change_note or "可视化编辑保存新版本", int(user["id"]), now),
        )
        write_audit(conn, int(user["id"]), user["username"], "quiz_save", template_id, f"可视化保存新版本 rev {new_rev} ({ver_label})")
        fresh = conn.execute("SELECT * FROM questionnaire_templates WHERE id=?", (template_id,)).fetchone()
        return _template_detail(conn, fresh)


@router.get("/{template_id}/diff")
def diff_questionnaire_versions(
    template_id: str,
    from_rev: int = Query(..., alias="from"),
    to_rev: int = Query(..., alias="to"),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    v1 = conn.execute("SELECT schema_json FROM questionnaire_versions WHERE template_id=? AND rev=?", (template_id, from_rev)).fetchone()
    v2 = conn.execute("SELECT schema_json FROM questionnaire_versions WHERE template_id=? AND rev=?", (template_id, to_rev)).fetchone()
    if not v1 or not v2:
        raise AppError(404, "VERSION_NOT_FOUND", "对比的问卷版本不存在")
    return diff_questionnaires(from_rev, to_rev, json.loads(v1["schema_json"]), json.loads(v2["schema_json"]))


def _lookup_board_pinmap(conn: sqlite3.Connection, board: str) -> Optional[Dict[str, Any]]:
    row = conn.execute(
        """
        SELECT pinmap_json FROM rag_docs
        WHERE scope='fixed' AND board=? AND status='active' AND pinmap_json != '{}'
        ORDER BY updated_at DESC LIMIT 1
        """,
        (normalize_board(board),),
    ).fetchone()
    if row:
        try:
            pm = json.loads(row["pinmap_json"])
            if pm:
                return pm
        except Exception:
            pass
    return BUILTIN_PINMAPS.get(normalize_board(board))


@router.post("/{template_id}/answers")
def submit_answers(
    template_id: str,
    body: SubmitAnswersRequest,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    vrow = conn.execute(
        "SELECT schema_json FROM questionnaire_versions WHERE template_id=? AND rev=?",
        (template_id, body.template_rev),
    ).fetchone()
    if not vrow:
        raise AppError(404, "VERSION_NOT_FOUND", f"问卷模板版本 rev {body.template_rev} 不存在")
    schema = json.loads(vrow["schema_json"])
    cleaned, errors = validate_and_clean_answers(schema, body.answers)
    if errors:
        raise AppError(422, "ANSWERS_INVALID", "问卷填写校验未通过", errors=errors)

    board_hint = normalize_board(str(cleaned.get("board") or "ESP32-S3"))
    pm = _lookup_board_pinmap(conn, board_hint)
    title, board, graph = generate_flow_from_answers(schema, cleaned, pinmap=pm)

    answer_id = f"ans_{uuid.uuid4().hex[:10]}"
    flow_id = f"flow_{uuid.uuid4().hex[:8]}"
    now = utc_now()
    graph_json = json.dumps(graph, ensure_ascii=False)
    answers_json = json.dumps(cleaned, ensure_ascii=False)

    with tx(conn):
        conn.execute(
            """
            INSERT INTO questionnaire_answers(id, template_id, template_rev, owner_id, answers_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (answer_id, template_id, body.template_rev, int(user["id"]), answers_json, now),
        )
        conn.execute(
            """
            INSERT INTO flow_graphs(
                id, owner_id, questionnaire_id, questionnaire_rev, answer_id,
                title, board, graph_json, frozen_package_json, status, version,
                confirm_round, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'draft', 1, 0, ?, ?)
            """,
            (flow_id, int(user["id"]), template_id, body.template_rev, answer_id, title, board, graph_json, now, now),
        )
        conn.execute(
            """
            INSERT INTO flow_versions(
                flow_id, version, event_type, status, graph_json, frozen_package_json,
                snapshot_hash, actor_name, created_at
            ) VALUES (?, 1, 'created', 'draft', ?, NULL, NULL, ?, ?)
            """,
            (flow_id, graph_json, user["username"], now),
        )
        write_audit(conn, int(user["id"]), user["username"], "flow_save", flow_id, f"提交问卷生成流程图草案 v1 ({board})")

    from .flow import build_flow_detail_dto

    frow = conn.execute("SELECT * FROM flow_graphs WHERE id=?", (flow_id,)).fetchone()
    return {"answer_id": answer_id, "flow": build_flow_detail_dto(conn, frow)}
