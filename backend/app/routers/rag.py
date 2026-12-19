"""RAG document upload, immutable versioning, SHA-256 dedup, search/QA, patch, rollback, and zip export."""
from __future__ import annotations

import io
import json
import sqlite3
import uuid
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, Query, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from ..auth import deny_and_audit, get_current_user, require_b, require_flag
from ..config import settings
from ..db import get_db, tx, utc_now, write_audit
from ..errors import AppError
from ..services.llm_gateway import call_llm
from ..services.pinmap import diff_pinmaps, normalize_board
from ..services.rag_index import (
    ALLOWED_EXTENSIONS,
    auto_tag,
    bump_version_label,
    embed_doc_revision,
    extract_metadata,
    extract_pinmap,
    index_doc_version,
    is_version_downgrade,
    make_restricted_snippet,
    normalize_text_bytes,
    parse_tags_input,
    search_chunks_with_mode,
    verify_cas_file,
    write_cas_file,
)

router = APIRouter(prefix="/api/rag")


class PatchRagDocRequest(BaseModel):
    title: Optional[str] = None
    content: Optional[str] = None
    tags: Optional[List[str]] = None
    version_label: Optional[str] = None
    board: Optional[str] = None
    firmware: Optional[str] = None
    change_note: Optional[str] = None
    base_rev: Optional[int] = None


class RollbackRequest(BaseModel):
    to_rev: int
    change_note: Optional[str] = None


async def _read_upload_limited(upload: UploadFile) -> tuple[bytes, str, str]:
    orig_name = (upload.filename or "upload.txt").strip()
    ext = Path(orig_name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise AppError(415, "UNSUPPORTED_MEDIA_TYPE", f"不支持的文件类型 '{ext or '无扩展名'}'，仅允许 .md / .txt / .json")

    chunks: List[bytes] = []
    total = 0
    limit = settings.max_upload_bytes
    while True:
        buf = await upload.read(65536)
        if not buf:
            break
        total += len(buf)
        if total > limit:
            raise AppError(413, "PAYLOAD_TOO_LARGE", "上传文件超过 2 MB 上限")
        chunks.append(buf)
    if total == 0:
        raise AppError(422, "EMPTY_FILE", "上传文件内容为空")
    return b"".join(chunks), ext, orig_name


def _is_doc_visible(user: Dict[str, Any], doc: sqlite3.Row) -> bool:
    if doc["scope"] == "fixed":
        return True
    if doc["tenant_id"] != user["tenant_id"]:
        return False
    return user["role"] == "B" or int(doc["owner_id"]) == int(user["id"])


def _doc_summary_dto(conn: sqlite3.Connection, doc: sqlite3.Row) -> Dict[str, Any]:
    owner = conn.execute("SELECT username FROM users WHERE id = ?", (doc["owner_id"],)).fetchone()
    mb = conn.execute("SELECT username FROM users WHERE id = ?", (doc["managed_by"],)).fetchone() if doc["managed_by"] else None
    pm = json.loads(doc["pinmap_json"] or "{}")
    return {
        "id": doc["id"],
        "tenant_id": doc["tenant_id"],
        "scope": doc["scope"],
        "owner_id": doc["owner_id"],
        "owner_username": owner["username"] if owner else "unknown",
        "managed_by": doc["managed_by"],
        "managed_by_username": mb["username"] if mb else None,
        "title": doc["title"],
        "board": doc["board"],
        "firmware": doc["firmware"],
        "current_rev": int(doc["current_rev"]),
        "version_label": doc["version_label"],
        "tags": json.loads(doc["industry_tags"] or "[]"),
        "has_pinmap": bool(pm),
        "conflict_warning": doc["conflict_warning"] or "",
        "orig_filename": doc["orig_filename"],
        "checksum": doc["checksum"],
        "created_at": doc["created_at"],
        "updated_at": doc["updated_at"],
    }


def _version_dto(conn: sqlite3.Connection, v: sqlite3.Row) -> Dict[str, Any]:
    creator = conn.execute("SELECT username FROM users WHERE id = ?", (v["created_by"],)).fetchone()
    pm = json.loads(v["pinmap_json"] or "{}")
    return {
        "rev": int(v["rev"]),
        "version_label": v["version_label"],
        "board": v["board"],
        "firmware": v["firmware"],
        "tags": json.loads(v["industry_tags"] or "[]"),
        "has_pinmap": bool(pm),
        "content_hash": v["content_hash"],
        "size_bytes": int(v["size_bytes"]),
        "orig_filename": v["orig_filename"],
        "change_type": v["change_type"],
        "change_note": v["change_note"],
        "created_by": v["created_by"],
        "created_by_username": creator["username"] if creator else "unknown",
        "created_at": v["created_at"],
    }


def _doc_detail_dto(
    conn: sqlite3.Connection,
    user: Dict[str, Any],
    doc: sqlite3.Row,
    target_rev: Optional[int] = None,
) -> Dict[str, Any]:
    summary = _doc_summary_dto(conn, doc)
    rev_num = int(target_rev) if target_rev is not None else int(doc["current_rev"])
    ver = conn.execute(
        "SELECT * FROM rag_versions WHERE doc_id = ? AND rev = ?",
        (doc["id"], rev_num),
    ).fetchone()
    if not ver:
        raise AppError(404, "VERSION_NOT_FOUND", f"未找到版本 rev {rev_num}")

    ok, raw_bytes = verify_cas_file(ver["storage_file"], ver["content_hash"])
    text = raw_bytes.decode("utf-8", errors="replace") if (ok and raw_bytes is not None) else ""
    preview = make_restricted_snippet(text, 140)
    versions_rows = conn.execute(
        "SELECT * FROM rag_versions WHERE doc_id = ? ORDER BY rev DESC",
        (doc["id"],),
    ).fetchall()

    dto: Dict[str, Any] = {
        **summary,
        "snippet_preview": preview,
        "versions": [_version_dto(conn, vr) for vr in versions_rows],
    }
    pm = json.loads(ver["pinmap_json"] or "{}")
    if pm:
        dto["pinmap"] = pm
    # STRICT: Never serialize `content` key for role A!
    if user["role"] == "B":
        dto["content"] = text
    return dto


def _append_version_tx(
    conn: sqlite3.Connection,
    user: Dict[str, Any],
    doc: sqlite3.Row,
    text: str,
    data: bytes,
    ext: str,
    orig_name: str,
    digest: str,
    content_hash: str,
    version_label: str,
    firmware: str,
    tags: List[str],
    pinmap_obj: Dict[str, Any],
    change_type: str,
    change_note: str,
    base_rev: Optional[int] = None,
    new_title: Optional[str] = None,
    new_board: Optional[str] = None,
    allow_same_hash: bool = False,
) -> tuple[sqlite3.Row, List[str]]:
    warnings: List[str] = []
    doc_id = doc["id"]
    cur_rev = int(doc["current_rev"])

    if not allow_same_hash:
        dup = conn.execute(
            "SELECT rev FROM rag_versions WHERE doc_id = ? AND content_hash = ? ORDER BY rev DESC LIMIT 1",
            (doc_id, content_hash),
        ).fetchone()
        if dup:
            dup_rev = int(dup["rev"])
            code = "DUPLICATE_CONTENT" if dup_rev == cur_rev else "DUPLICATE_OF_HISTORY"
            msg = (
                f"内容与当前版本 rev {dup_rev} 完全相同，未生成新版本"
                if dup_rev == cur_rev
                else f"内容与历史 rev {dup_rev} 完全相同；如需恢复旧版请联系管理员回滚"
            )
            raise AppError(409, code, msg, errors=[{"path": "doc_id", "message": doc_id}])

    existing_labels = {
        r["version_label"]
        for r in conn.execute("SELECT version_label FROM rag_versions WHERE doc_id = ?", (doc_id,)).fetchall()
    }
    final_label = (version_label or "").strip()
    if not final_label:
        final_label = bump_version_label(doc["version_label"], existing_labels)
    elif final_label in existing_labels:
        raise AppError(409, "VERSION_LABEL_EXISTS", f"版本号 '{final_label}' 已存在于该文档，请换一个版本号")

    if is_version_downgrade(doc["version_label"], final_label) and change_type != "rollback":
        warnings.append(f"新版本号 {final_label} 不高于当前版本 {doc['version_label']}（已按模拟降级/修订保留）")

    expected_rev = base_rev if base_rev is not None else cur_rev
    new_rev = expected_rev + 1
    old_pm = json.loads(doc["pinmap_json"] or "{}")
    eff_pm = pinmap_obj if pinmap_obj else old_pm
    conflict = diff_pinmaps(old_pm, pinmap_obj) if (doc["scope"] == "fixed" and pinmap_obj and old_pm) else (doc["conflict_warning"] or "")
    if conflict and doc["scope"] == "fixed" and pinmap_obj and old_pm:
        warnings.append(f"检测到引脚规格变更：{conflict}")

    final_board = normalize_board(new_board) if new_board is not None else doc["board"]
    final_title = new_title.strip() if new_title is not None and new_title.strip() else doc["title"]
    final_fw = firmware.strip() if firmware is not None and firmware.strip() else doc["firmware"]

    storage_file, _ = write_cas_file(digest, ext, data)
    now = utc_now()

    cur_upd = conn.execute(
        """
        UPDATE rag_docs
        SET title=?, board=?, firmware=?, current_rev=?, version_label=?, industry_tags=?,
            pinmap_json=?, conflict_warning=?, storage_file=?, orig_filename=?, checksum=?, updated_at=?
        WHERE id=? AND current_rev=?
        """,
        (
            final_title,
            final_board,
            final_fw,
            new_rev,
            final_label,
            json.dumps(tags, ensure_ascii=False),
            json.dumps(eff_pm, ensure_ascii=False),
            conflict,
            storage_file,
            orig_name,
            content_hash,
            now,
            doc_id,
            expected_rev,
        ),
    )
    if cur_upd.rowcount == 0:
        raise AppError(409, "REV_CONFLICT", "文档已被其他会话更新，请刷新后重试")

    conn.execute(
        """
        INSERT INTO rag_versions(
            doc_id, rev, version_label, board, firmware, industry_tags,
            pinmap_json, storage_file, content_hash, size_bytes, orig_filename,
            change_type, change_note, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            doc_id,
            new_rev,
            final_label,
            final_board,
            final_fw,
            json.dumps(tags, ensure_ascii=False),
            json.dumps(eff_pm, ensure_ascii=False),
            storage_file,
            content_hash,
            len(data),
            orig_name,
            change_type,
            change_note or "",
            int(user["id"]),
            now,
        ),
    )
    index_doc_version(conn, doc_id, new_rev, text, ext, final_title, final_board, tags)
    action_map = {
        "upload_version": "rag_upload_version",
        "patch_content": "rag_patch",
        "patch_meta": "rag_patch",
        "rollback": "rag_rollback",
    }
    write_audit(
        conn,
        int(user["id"]),
        user["username"],
        action_map.get(change_type, "rag_upload_version"),
        doc_id,
        f"{change_type}: rev {expected_rev} -> {new_rev} ({final_label}) {change_note}".strip(),
    )
    updated_doc = conn.execute("SELECT * FROM rag_docs WHERE id = ?", (doc_id,)).fetchone()
    return updated_doc, warnings


@router.post("/upload")
async def upload_rag(
    file: UploadFile = File(...),
    scope: str = Form(...),
    title: str = Form(""),
    version_label: str = Form(""),
    board: str = Form(""),
    firmware: str = Form(""),
    tags: str = Form(""),
    change_note: str = Form(""),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    require_flag(conn, user, "can_upload", "POST /api/rag/upload", "上传知识库")
    scope_norm = scope.strip().lower()
    if scope_norm not in ("fixed", "private"):
        raise AppError(422, "INVALID_SCOPE", "scope 必须为 fixed 或 private")

    raw, ext, orig_name = await _read_upload_limited(file)
    try:
        text, data, digest, content_hash = normalize_text_bytes(raw)
    except UnicodeDecodeError:
        raise AppError(422, "INVALID_ENCODING", "文件必须为 UTF-8 编码文本")

    if ext == ".json":
        try:
            json.loads(text)
        except json.JSONDecodeError as exc:
            raise AppError(422, "INVALID_JSON", f"JSON 文件解析失败: {exc.msg}")

    meta = extract_metadata(text, ext)
    final_title = (title.strip() or str(meta.get("title") or "").strip() or Path(orig_name).stem).strip()
    final_ver = (version_label.strip() or str(meta.get("version_label") or "").strip())
    final_board = normalize_board(board or str(meta.get("board") or ""))
    final_fw = (firmware.strip() or str(meta.get("firmware") or "").strip())

    warnings: List[str] = []
    if scope_norm == "fixed":
        missing = []
        if not final_ver:
            missing.append("version_label (版本号)")
        if not final_board:
            missing.append("board (板卡)")
        if not final_fw:
            missing.append("firmware (固件版本)")
        if missing:
            raise AppError(422, "MISSING_FIXED_METADATA", f"固定硬件知识包缺少必填字段：{', '.join(missing)}")
    else:
        if not final_ver:
            final_ver = "1.0.0"

    # Tags: only B can override with manual tags; A always gets deterministic auto-tags
    auto_tags = auto_tag(text, final_title)
    if user["role"] == "B" and (tags.strip() or meta.get("tags")):
        manual = parse_tags_input(tags) if tags.strip() else (
            [str(x).strip() for x in meta["tags"]] if isinstance(meta.get("tags"), list) else parse_tags_input(str(meta.get("tags")))
        )
        final_tags = list(dict.fromkeys(manual)) or auto_tags
    else:
        final_tags = auto_tags

    pm = extract_pinmap(text, ext, final_board)
    if scope_norm == "fixed" and not pm:
        warnings.append("未附结构化 pinmap JSON 块（如为新版本将自动继承上一版引脚表）")

    try:
        with tx(conn):
            if scope_norm == "fixed":
                existing = conn.execute(
                    "SELECT * FROM rag_docs WHERE scope='fixed' AND board=? AND title=? AND status='active'",
                    (final_board, final_title),
                ).fetchone()
                if existing:
                    # Auto-merge into new revision for fixed library iteration
                    updated, ver_warnings = _append_version_tx(
                        conn,
                        user,
                        existing,
                        text,
                        data,
                        ext,
                        orig_name,
                        digest,
                        content_hash,
                        final_ver,
                        final_fw,
                        final_tags,
                        pm,
                        "upload_version",
                        change_note or "同板卡同名知识包自动迭代",
                    )
                    result_payload = {
                        "action": "new_version",
                        "warnings": ver_warnings,
                        "doc": _doc_summary_dto(conn, updated),
                    }
                    embed_target = (updated["id"], int(updated["current_rev"]))
                else:
                    result_payload = None
                    embed_target = None
            else:
                result_payload = None
                embed_target = None

            if result_payload is not None:
                pass
            else:
                if scope_norm == "fixed":
                    dup_fixed = conn.execute(
                        """
                        SELECT d.id, d.title, d.current_rev, d.version_label
                        FROM rag_versions v JOIN rag_docs d ON d.id = v.doc_id
                        WHERE d.scope='fixed' AND d.status='active' AND v.content_hash=?
                        LIMIT 1
                        """,
                        (content_hash,),
                    ).fetchone()
                    if dup_fixed:
                        raise AppError(
                            409,
                            "DUPLICATE_CONTENT",
                            f"固定知识库已存在完全相同内容：《{dup_fixed['title']}》({dup_fixed['version_label']} / rev {dup_fixed['current_rev']})",
                            errors=[{"path": "doc_id", "message": str(dup_fixed["id"])}],
                        )
                else:
                    # Private dedup: only check self (or whole tenant for B) so A cannot probe other A's files via hash
                    if user["role"] == "B":
                        dup_priv = conn.execute(
                            """
                            SELECT d.id, d.title, d.current_rev, d.version_label
                            FROM rag_versions v JOIN rag_docs d ON d.id = v.doc_id
                            WHERE d.scope='private' AND d.tenant_id=? AND d.status='active' AND v.content_hash=?
                            LIMIT 1
                            """,
                            (user["tenant_id"], content_hash),
                        ).fetchone()
                    else:
                        dup_priv = conn.execute(
                            """
                            SELECT d.id, d.title, d.current_rev, d.version_label
                            FROM rag_versions v JOIN rag_docs d ON d.id = v.doc_id
                            WHERE d.scope='private' AND d.tenant_id=? AND d.owner_id=? AND d.status='active' AND v.content_hash=?
                            LIMIT 1
                            """,
                            (user["tenant_id"], int(user["id"]), content_hash),
                        ).fetchone()
                    if dup_priv:
                        raise AppError(
                            409,
                            "DUPLICATE_CONTENT",
                            f"已存在完全相同的私有文档：《{dup_priv['title']}》({dup_priv['version_label']} / rev {dup_priv['current_rev']})",
                            errors=[{"path": "doc_id", "message": str(dup_priv["id"])}],
                        )

                storage_file, _ = write_cas_file(digest, ext, data)
                doc_id = uuid.uuid4().hex
                now = utc_now()
                tenant_val = "*" if scope_norm == "fixed" else user["tenant_id"]
                conn.execute(
                    """
                    INSERT INTO rag_docs(
                        id, tenant_id, scope, owner_id, title, board, firmware, current_rev, version_label,
                        industry_tags, pinmap_json, conflict_warning, storage_file, orig_filename, checksum,
                        status, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, '', ?, ?, ?, 'active', ?, ?)
                    """,
                    (
                        doc_id,
                        tenant_val,
                        scope_norm,
                        int(user["id"]),
                        final_title,
                        final_board,
                        final_fw,
                        final_ver,
                        json.dumps(final_tags, ensure_ascii=False),
                        json.dumps(pm, ensure_ascii=False),
                        storage_file,
                        orig_name,
                        content_hash,
                        now,
                        now,
                    ),
                )
                conn.execute(
                    """
                    INSERT INTO rag_versions(
                        doc_id, rev, version_label, board, firmware, industry_tags,
                        pinmap_json, storage_file, content_hash, size_bytes, orig_filename,
                        change_type, change_note, created_by, created_at
                    ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'create', ?, ?, ?)
                    """,
                    (
                        doc_id,
                        final_ver,
                        final_board,
                        final_fw,
                        json.dumps(final_tags, ensure_ascii=False),
                        json.dumps(pm, ensure_ascii=False),
                        storage_file,
                        content_hash,
                        len(data),
                        orig_name,
                        change_note or "首次上传",
                        int(user["id"]),
                        now,
                    ),
                )
                index_doc_version(conn, doc_id, 1, text, ext, final_title, final_board, final_tags)
                write_audit(
                    conn,
                    int(user["id"]),
                    user["username"],
                    "rag_create",
                    doc_id,
                    f"新建 {scope_norm} 文档《{final_title}》{final_ver} ({final_board or '-'})",
                )
                doc_row = conn.execute("SELECT * FROM rag_docs WHERE id = ?", (doc_id,)).fetchone()
                result_payload = {"action": "created", "warnings": warnings, "doc": _doc_summary_dto(conn, doc_row)}
                embed_target = (doc_id, 1)
        if embed_target is not None:
            embed_doc_revision(conn, embed_target[0], embed_target[1])
        return result_payload
    except AppError as exc:
        if exc.code in ("DUPLICATE_CONTENT", "DUPLICATE_OF_HISTORY"):
            target_id = exc.errors[0]["message"] if exc.errors else final_title
            write_audit(conn, int(user["id"]), user["username"], "rag_duplicate_rejected", target_id, exc.message, commit_standalone=True)
        raise


@router.post("/docs/{doc_id}/versions")
async def upload_new_version(
    doc_id: str,
    file: UploadFile = File(...),
    version_label: str = Form(""),
    change_note: str = Form(""),
    base_rev: Optional[int] = Form(None),
    title: str = Form(""),
    board: str = Form(""),
    firmware: str = Form(""),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    doc = conn.execute("SELECT * FROM rag_docs WHERE id = ? AND status = 'active'", (doc_id,)).fetchone()
    if not doc:
        raise AppError(404, "DOC_NOT_FOUND", "文档不存在")

    if not _is_doc_visible(user, doc):
        deny_and_audit(conn, user, f"POST /api/rag/docs/{doc_id}/versions", "无权操作他人私有文档")

    # Per v2.1.1: private library new version is strictly B-only (aligning PDF 4.3); fixed allows A with can_upload
    if doc["scope"] == "private" and user["role"] != "B":
        deny_and_audit(conn, user, f"POST /api/rag/docs/{doc_id}/versions", "私有知识库仅管理员 (B) 可生成新版本")
    if doc["scope"] == "fixed":
        require_flag(conn, user, "can_upload", f"POST /api/rag/docs/{doc_id}/versions", "上传知识库新版本")

    # Reject immutable field changes by A
    if user["role"] == "A":
        if title.strip() and title.strip() != doc["title"]:
            raise AppError(422, "IMMUTABLE_FIELD", "普通用户上传新版本不可修改文档标题")
        if board.strip() and normalize_board(board) != doc["board"]:
            raise AppError(422, "IMMUTABLE_FIELD", "普通用户上传新版本不可修改板卡型号")

    raw, ext, orig_name = await _read_upload_limited(file)
    try:
        text, data, digest, content_hash = normalize_text_bytes(raw)
    except UnicodeDecodeError:
        raise AppError(422, "INVALID_ENCODING", "文件必须为 UTF-8 编码")
    if ext == ".json":
        try:
            json.loads(text)
        except json.JSONDecodeError as exc:
            raise AppError(422, "INVALID_JSON", f"JSON 解析失败: {exc.msg}")

    meta = extract_metadata(text, ext)
    new_ver = version_label.strip() or str(meta.get("version_label") or "").strip()
    new_fw = firmware.strip() or str(meta.get("firmware") or "").strip() or doc["firmware"]
    pm = extract_pinmap(text, ext, doc["board"])
    tags = auto_tag(text, doc["title"]) if user["role"] == "A" else (
        json.loads(doc["industry_tags"] or "[]") or auto_tag(text, doc["title"])
    )

    try:
        with tx(conn):
            fresh = conn.execute("SELECT * FROM rag_docs WHERE id = ? AND status = 'active'", (doc_id,)).fetchone()
            if not fresh:
                raise AppError(404, "DOC_NOT_FOUND", "文档不存在")
            updated, warnings = _append_version_tx(
                conn,
                user,
                fresh,
                text,
                data,
                ext,
                orig_name,
                digest,
                content_hash,
                new_ver,
                new_fw,
                tags,
                pm,
                "upload_version",
                change_note or "上传新版本",
                base_rev=base_rev,
            )
    except AppError as exc:
        if exc.code in ("DUPLICATE_CONTENT", "DUPLICATE_OF_HISTORY"):
            write_audit(conn, int(user["id"]), user["username"], "rag_duplicate_rejected", doc_id, exc.message, commit_standalone=True)
        raise
    embed_doc_revision(conn, doc_id, int(updated["current_rev"]))
    return {"action": "new_version", "warnings": warnings, "doc": _doc_summary_dto(conn, updated)}


@router.get("/docs")
def list_docs(
    scope: str = Query("all"),
    board: str = Query(""),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    is_b = 1 if user["role"] == "B" else 0
    scope_norm = scope if scope in ("all", "fixed", "private") else "all"
    board_norm = normalize_board(board) if board else ""
    rows = conn.execute(
        """
        SELECT * FROM rag_docs
        WHERE status = 'active'
          AND (scope = 'fixed' OR (tenant_id = :tenant AND (:is_b = 1 OR owner_id = :uid)))
          AND (:scope = 'all' OR scope = :scope)
          AND (:board = '' OR board = :board)
        ORDER BY updated_at DESC
        """,
        {"tenant": user["tenant_id"], "is_b": is_b, "uid": int(user["id"]), "scope": scope_norm, "board": board_norm},
    ).fetchall()
    return {"items": [_doc_summary_dto(conn, r) for r in rows]}


@router.get("/docs/{doc_id}")
def get_doc_detail(
    doc_id: str,
    rev: Optional[int] = Query(None),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    doc = conn.execute("SELECT * FROM rag_docs WHERE id = ? AND status = 'active'", (doc_id,)).fetchone()
    if not doc:
        raise AppError(404, "DOC_NOT_FOUND", "文档不存在")
    if not _is_doc_visible(user, doc):
        deny_and_audit(conn, user, f"GET /api/rag/docs/{doc_id}", "无权查看他人私有文档")
    return _doc_detail_dto(conn, user, doc, target_rev=rev)


@router.get("/docs/{doc_id}/versions")
def get_doc_versions(
    doc_id: str,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    doc = conn.execute("SELECT * FROM rag_docs WHERE id = ? AND status = 'active'", (doc_id,)).fetchone()
    if not doc:
        raise AppError(404, "DOC_NOT_FOUND", "文档不存在")
    if not _is_doc_visible(user, doc):
        deny_and_audit(conn, user, f"GET /api/rag/docs/{doc_id}/versions", "无权查看他人私有文档版本历史")
    rows = conn.execute("SELECT * FROM rag_versions WHERE doc_id = ? ORDER BY rev DESC", (doc_id,)).fetchall()
    return {
        "doc_id": doc_id,
        "current_rev": int(doc["current_rev"]),
        "items": [_version_dto(conn, r) for r in rows],
    }


@router.get("/docs/{doc_id}/download")
def download_doc(
    doc_id: str,
    rev: Optional[int] = Query(None),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Response:
    if user["role"] != "B" and not int(user.get("can_download", 0)):
        deny_and_audit(conn, user, f"GET /api/rag/docs/{doc_id}/download", "当前账号未开启下载原文权限")
    doc = conn.execute("SELECT * FROM rag_docs WHERE id = ? AND status = 'active'", (doc_id,)).fetchone()
    if not doc:
        raise AppError(404, "DOC_NOT_FOUND", "文档不存在")
    if not _is_doc_visible(user, doc):
        deny_and_audit(conn, user, f"GET /api/rag/docs/{doc_id}/download", "无权下载他人私有文档")

    target_rev = int(rev) if rev is not None else int(doc["current_rev"])
    ver = conn.execute("SELECT * FROM rag_versions WHERE doc_id = ? AND rev = ?", (doc_id, target_rev)).fetchone()
    if not ver:
        raise AppError(404, "VERSION_NOT_FOUND", f"未找到版本 rev {target_rev}")

    ok, data = verify_cas_file(ver["storage_file"], ver["content_hash"])
    if not ok or data is None:
        write_audit(conn, int(user["id"]), user["username"], "rag_integrity_failed", doc_id, f"rev {target_rev} 磁盘文件哈希校验失败", commit_standalone=True)
        raise AppError(500, "INTEGRITY_FAILED", "文件完整性校验失败，已被阻止下载")

    ext = Path(ver["storage_file"]).suffix or ".txt"
    safe_ascii = f"{doc_id}_r{target_rev}{ext}"
    utf8_name = quote(ver["orig_filename"] or safe_ascii)
    write_audit(conn, int(user["id"]), user["username"], "rag_download", doc_id, f"下载 rev {target_rev} ({ver['version_label']})", commit_standalone=True)
    return Response(
        content=data,
        media_type="application/octet-stream",
        headers={"Content-Disposition": f"attachment; filename=\"{safe_ascii}\"; filename*=UTF-8''{utf8_name}"},
    )


@router.get("/export.zip")
def export_zip(
    scope: str = Query("private"),
    include_history: bool = Query(False),
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> StreamingResponse:
    scope_norm = scope if scope in ("private", "fixed", "all") else "private"
    rows = conn.execute(
        """
        SELECT d.*, u.username AS owner_username, mb.username AS managed_by_username
        FROM rag_docs d
        JOIN users u ON u.id = d.owner_id
        LEFT JOIN users mb ON mb.id = d.managed_by
        WHERE d.status = 'active'
          AND (d.scope = 'fixed' OR d.tenant_id = :tenant)
          AND (:scope = 'all' OR d.scope = :scope)
        ORDER BY d.scope ASC, d.updated_at DESC
        """,
        {"tenant": admin["tenant_id"], "scope": scope_norm},
    ).fetchall()

    buf = io.BytesIO()
    docs_manifest: List[Dict[str, Any]] = []
    integrity_failures = 0

    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for r in rows:
            ver_rows = conn.execute(
                """
                SELECT v.*, u.username AS created_by_username
                FROM rag_versions v JOIN users u ON u.id = v.created_by
                WHERE v.doc_id = ? ORDER BY v.rev ASC
                """,
                (r["id"],),
            ).fetchall()
            cur_ok, cur_data = verify_cas_file(r["storage_file"], r["checksum"])
            ext = Path(r["storage_file"]).suffix or ".md"
            arc_name = f"docs/{r['id']}_r{r['current_rev']}{ext}"
            if cur_ok and cur_data is not None:
                zf.writestr(arc_name, cur_data)
                integrity = "ok"
            else:
                integrity = "failed"
                integrity_failures += 1
                write_audit(conn, int(admin["id"]), admin["username"], "rag_integrity_failed", r["id"], "导出时检测到磁盘 SHA-256 不一致", commit_standalone=True)

            if include_history:
                for vr in ver_rows:
                    if int(vr["rev"]) == int(r["current_rev"]):
                        continue
                    v_ok, v_data = verify_cas_file(vr["storage_file"], vr["content_hash"])
                    if v_ok and v_data is not None:
                        v_ext = Path(vr["storage_file"]).suffix or ".md"
                        zf.writestr(f"docs/{r['id']}_r{vr['rev']}{v_ext}", v_data)

            docs_manifest.append(
                {
                    "id": r["id"],
                    "scope": r["scope"],
                    "owner": r["owner_username"],
                    "owner_id": r["owner_id"],
                    "managed_by": r["managed_by_username"],
                    "title": r["title"],
                    "version": r["version_label"],
                    "rev": int(r["current_rev"]),
                    "board": r["board"],
                    "firmware": r["firmware"],
                    "tags": json.loads(r["industry_tags"] or "[]"),
                    "checksum": r["checksum"],
                    "integrity": integrity,
                    "file": arc_name if cur_ok else None,
                    "version_history": [
                        {
                            "rev": int(vr["rev"]),
                            "version": vr["version_label"],
                            "checksum": vr["content_hash"],
                            "change_type": vr["change_type"],
                            "created_by": vr["created_by_username"],
                        }
                        for vr in ver_rows
                    ],
                    "updated_at": r["updated_at"],
                }
            )

        manifest = {
            "exported_at": utc_now(),
            "exported_by": admin["username"],
            "tenant_id": admin["tenant_id"],
            "scope": scope_norm,
            "doc_count": len(docs_manifest),
            "integrity_failures": integrity_failures,
            "documents": docs_manifest,
        }
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))

    write_audit(
        conn,
        int(admin["id"]),
        admin["username"],
        "rag_export",
        f"scope={scope_norm}",
        f"导出 {len(docs_manifest)} 份文档（完整性异常 {integrity_failures}）",
        commit_standalone=True,
    )
    buf.seek(0)
    filename = f"rag-export-{scope_norm}.zip"
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.patch("/docs/{doc_id}")
def patch_doc(
    doc_id: str,
    body: PatchRagDocRequest,
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    try:
        with tx(conn):
            doc = conn.execute("SELECT * FROM rag_docs WHERE id = ? AND status = 'active'", (doc_id,)).fetchone()
            if not doc:
                raise AppError(404, "DOC_NOT_FOUND", "文档不存在")
            if not _is_doc_visible(admin, doc):
                raise AppError(403, "FORBIDDEN", "无权修改其他租户文档")

            cur_ver = conn.execute("SELECT * FROM rag_versions WHERE doc_id = ? AND rev = ?", (doc_id, doc["current_rev"])).fetchone()
            ok, cur_bytes = verify_cas_file(cur_ver["storage_file"], cur_ver["content_hash"])
            cur_text = cur_bytes.decode("utf-8", errors="replace") if (ok and cur_bytes is not None) else ""
            ext = Path(doc["storage_file"]).suffix or ".md"

            content_changed = body.content is not None
            if content_changed:
                raw_new = (body.content or "").encode("utf-8")
                text, data, digest, content_hash = normalize_text_bytes(raw_new)
                if ext == ".json":
                    try:
                        json.loads(text)
                    except json.JSONDecodeError as exc:
                        raise AppError(422, "INVALID_JSON", f"内容不是合法 JSON: {exc.msg}")
                if content_hash == doc["checksum"]:
                    content_changed = False
            else:
                text, data = cur_text, cur_bytes or b""
                content_hash = doc["checksum"]
                digest = content_hash.replace("sha256:", "")

            new_tags = body.tags if body.tags is not None else json.loads(doc["industry_tags"] or "[]")
            new_pm = extract_pinmap(text, ext, body.board or doc["board"]) if content_changed else {}
            change_type = "patch_content" if content_changed else "patch_meta"
            existing_labels = {
                r["version_label"]
                for r in conn.execute("SELECT version_label FROM rag_versions WHERE doc_id = ?", (doc_id,)).fetchall()
            }
            desired_label = (body.version_label or "").strip()
            if not desired_label or desired_label in existing_labels:
                desired_label = bump_version_label(doc["version_label"], existing_labels)

            updated, _ = _append_version_tx(
                conn,
                admin,
                doc,
                text,
                data,
                ext,
                doc["orig_filename"],
                digest,
                content_hash,
                desired_label,
                body.firmware if body.firmware is not None else doc["firmware"],
                [str(t).strip() for t in new_tags if str(t).strip()],
                new_pm,
                change_type,
                body.change_note or ("在线编辑内容生成新版本" if content_changed else "更新标签/元数据生成新版本"),
                base_rev=body.base_rev,
                new_title=body.title,
                new_board=body.board,
                allow_same_hash=(not content_changed),
            )
    except AppError as exc:
        if exc.code in ("DUPLICATE_CONTENT", "DUPLICATE_OF_HISTORY"):
            write_audit(conn, int(admin["id"]), admin["username"], "rag_duplicate_rejected", doc_id, exc.message, commit_standalone=True)
        raise
    embed_doc_revision(conn, doc_id, int(updated["current_rev"]))
    return _doc_detail_dto(conn, admin, updated)


@router.post("/docs/{doc_id}/rollback")
def rollback_doc(
    doc_id: str,
    body: RollbackRequest,
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    with tx(conn):
        doc = conn.execute("SELECT * FROM rag_docs WHERE id = ? AND status = 'active'", (doc_id,)).fetchone()
        if not doc:
            raise AppError(404, "DOC_NOT_FOUND", "文档不存在")
        if not _is_doc_visible(admin, doc):
            raise AppError(403, "FORBIDDEN", "无权回滚其他租户文档")

        target_ver = conn.execute(
            "SELECT * FROM rag_versions WHERE doc_id = ? AND rev = ?",
            (doc_id, int(body.to_rev)),
        ).fetchone()
        if not target_ver:
            raise AppError(404, "VERSION_NOT_FOUND", f"历史版本 rev {body.to_rev} 不存在")

        ok, target_bytes = verify_cas_file(target_ver["storage_file"], target_ver["content_hash"])
        if not ok or target_bytes is None:
            raise AppError(500, "INTEGRITY_FAILED", "目标历史版本文件完整性校验失败")

        text = target_bytes.decode("utf-8", errors="replace")
        ext = Path(target_ver["storage_file"]).suffix or ".md"
        digest = target_ver["content_hash"].replace("sha256:", "")
        new_rev_num = int(doc["current_rev"]) + 1
        existing_labels = {
            r["version_label"]
            for r in conn.execute("SELECT version_label FROM rag_versions WHERE doc_id = ?", (doc_id,)).fetchall()
        }
        rb_label = f"{target_ver['version_label']}-rb.r{new_rev_num}"
        if rb_label in existing_labels:
            rb_label = bump_version_label(rb_label, existing_labels)

        pm = json.loads(target_ver["pinmap_json"] or "{}")
        tags = json.loads(target_ver["industry_tags"] or "[]")
        updated, _ = _append_version_tx(
            conn,
            admin,
            doc,
            text,
            target_bytes,
            ext,
            target_ver["orig_filename"] or doc["orig_filename"],
            digest,
            target_ver["content_hash"],
            rb_label,
            target_ver["firmware"] or doc["firmware"],
            tags,
            pm,
            "rollback",
            body.change_note or f"回滚至 rev {body.to_rev} ({target_ver['version_label']})",
            new_board=target_ver["board"] or doc["board"],
            allow_same_hash=True,
        )
    embed_doc_revision(conn, doc_id, int(updated["current_rev"]))
    return _doc_detail_dto(conn, admin, updated)


@router.get("/search")
def search_rag(
    q: str = Query(""),
    scope: str = Query("all"),
    board: str = Query(""),
    k: int = Query(5, ge=1, le=20),
    ask_llm: bool = Query(False),
    provider: str = Query("mock"),
    model: str = Query("mpy-template-v1"),
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    citations, retrieval_mode = search_chunks_with_mode(conn, user, q, scope=scope, board=board, k=k)
    answer: Optional[str] = None
    llm_error: Optional[str] = None
    llm_call_info: Optional[Dict[str, Any]] = None

    if ask_llm and q.strip():
        # STRICT ANTI-EXFILTRATION: Role A LLM prompt receives ONLY restricted_snippet, NEVER full content!
        is_b = user["role"] == "B"
        ctx_parts: List[str] = []
        for c in citations:
            body_text = c["content"] if (is_b and "content" in c) else c["snippet"]
            ctx_parts.append(
                f"[{c['index']}] 标题: {c['title']} | 版本: {c['version_label']} | 板卡: {c['board'] or '通用'} | 片段: {body_text}"
            )
        context_block = "\n".join(ctx_parts) if ctx_parts else "（无命中知识片段）"
        messages = [
            {
                "role": "system",
                "content": (
                    "你是 MicroPython 硬件与工艺知识助手。请严格依据提供的编号片段回答问题，"
                    "使用 [1][2] 标注引用来源；若片段不足以回答，请明确说明。"
                    "禁止编造未在片段中出现的引脚或工艺参数。"
                ),
            },
            {
                "role": "user",
                "content": f"问题：{q.strip()}\n\n可参考知识片段：\n{context_block}",
            },
        ]
        try:
            res = call_llm(
                user_id=int(user["id"]),
                scene="rag_qa",
                provider=provider,
                model=model,
                messages=messages,
                conn_for_check_and_bill=conn,
                mock_qa_query=q.strip(),
                mock_citations=citations,
                record_billing=True,
            )
            answer = res["content"]
            llm_call_info = {
                "provider": res["provider"],
                "model": res["model"],
                "prompt_tokens": res["prompt_tokens"],
                "completion_tokens": res["completion_tokens"],
                "cost_micro_usd": res["cost_micro_usd"],
                "usage_estimated": res["usage_estimated"],
            }
        except AppError as exc:
            # Decouple retrieval from LLM failure so citations are always returned
            llm_error = f"[{exc.status_code} {exc.code}] {exc.message}"

    return {
        "query": q.strip(),
        "retrieval_mode": retrieval_mode,
        "citations": citations,
        "answer": answer,
        "llm_error": llm_error,
        "llm_call": llm_call_info,
    }
