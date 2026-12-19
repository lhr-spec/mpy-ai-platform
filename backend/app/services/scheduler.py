"""Single-thread scheduled tasks (P1): private RAG compact backup & fixed KB inbox sync."""
from __future__ import annotations

import json
import os
import shutil
import threading
import time
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

from ..config import settings
from ..db import get_conn, tx, utc_now, write_audit
from .pinmap import diff_pinmaps, normalize_board
from .rag_index import (
    ALLOWED_EXTENSIONS,
    auto_tag,
    bump_version_label,
    extract_metadata,
    extract_pinmap,
    index_doc_version,
    normalize_text_bytes,
    verify_cas_file,
    write_cas_file,
)

_sched_thread: threading.Thread | None = None
_stop_event = threading.Event()
_lock = threading.Lock()


def run_private_rag_compact(actor_id: int = 1, actor_name: str = "system") -> Dict[str, Any]:
    settings.ensure_dirs()
    conn = get_conn()
    try:
        tenants = [r["tenant_id"] for r in conn.execute("SELECT DISTINCT tenant_id FROM rag_docs WHERE scope='private' AND status='active'").fetchall()]
        if not tenants:
            tenants = [settings.tenant_default]

        archives: List[str] = []
        total_docs = 0
        for tenant in tenants:
            rows = conn.execute(
                """
                SELECT d.*, u.username AS owner_username, mb.username AS managed_by_username
                FROM rag_docs d
                JOIN users u ON u.id = d.owner_id
                LEFT JOIN users mb ON mb.id = d.managed_by
                WHERE d.scope='private' AND d.status='active' AND d.tenant_id=?
                """,
                (tenant,),
            ).fetchall()
            stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
            zip_name = f"private_{tenant}_{stamp}.zip"
            zip_path = settings.backups_dir / zip_name
            docs_meta: List[Dict[str, Any]] = []
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for r in rows:
                    ok, data = verify_cas_file(r["storage_file"], r["checksum"])
                    ext = Path(r["storage_file"]).suffix or ".md"
                    arc_name = f"docs/{r['id']}_r{r['current_rev']}{ext}"
                    if ok and data is not None:
                        zf.writestr(arc_name, data)
                        integrity = "ok"
                    else:
                        integrity = "failed"
                    docs_meta.append(
                        {
                            "id": r["id"],
                            "scope": r["scope"],
                            "owner": r["owner_username"],
                            "version": r["version_label"],
                            "rev": r["current_rev"],
                            "tags": json.loads(r["industry_tags"] or "[]"),
                            "checksum": r["checksum"],
                            "integrity": integrity,
                            "file": arc_name if ok else None,
                            "updated_at": r["updated_at"],
                        }
                    )
                    total_docs += 1
                manifest = {
                    "exported_at": utc_now(),
                    "exported_by": actor_name,
                    "tenant_id": tenant,
                    "scope": "private",
                    "doc_count": len(docs_meta),
                    "documents": docs_meta,
                }
                zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
            archives.append(zip_name)

            # Retain latest 3 backups per tenant
            existing = sorted(settings.backups_dir.glob(f"private_{tenant}_*.zip"), key=lambda p: p.stat().st_mtime, reverse=True)
            for old in existing[3:]:
                old.unlink(missing_ok=True)

        detail = f"已归档 {total_docs} 份私有文档 -> {', '.join(archives)}（保留最近 3 份）"
        now = utc_now()
        with tx(conn):
            conn.execute(
                """
                UPDATE scheduled_tasks
                SET last_run_at = ?, last_status = 'ok', last_detail = ?, run_count = run_count + 1
                WHERE task_key = 'private_rag_compact'
                """,
                (now, detail),
            )
            write_audit(conn, actor_id, actor_name, "task_private_compact", "private_rag_compact", detail)
        row = conn.execute("SELECT * FROM scheduled_tasks WHERE task_key = 'private_rag_compact'").fetchone()
        return dict(row)
    except Exception as exc:
        with tx(conn):
            conn.execute(
                "UPDATE scheduled_tasks SET last_run_at = ?, last_status = 'error', last_detail = ? WHERE task_key = 'private_rag_compact'",
                (utc_now(), str(exc)[:300]),
            )
        raise
    finally:
        conn.close()


def run_fixed_pack_sync(actor_id: int = 1, actor_name: str = "system") -> Dict[str, Any]:
    settings.ensure_dirs()
    imported = 0
    skipped = 0
    errors: List[str] = []
    conn = get_conn()
    try:
        files = sorted(p for p in settings.inbox_fixed_dir.iterdir() if p.is_file() and p.suffix.lower() in ALLOWED_EXTENSIONS)
        for p in files:
            try:
                raw = p.read_bytes()
                if len(raw) > settings.max_upload_bytes:
                    skipped += 1
                    errors.append(f"{p.name}: 超过 2MB")
                    continue
                text, data, digest, content_hash = normalize_text_bytes(raw)
                ext = p.suffix.lower()
                meta = extract_metadata(text, ext)
                board = normalize_board(str(meta.get("board") or ""))
                firmware = str(meta.get("firmware") or "").strip()
                version_label = str(meta.get("version_label") or "").strip()
                title = str(meta.get("title") or p.stem).strip()
                if not board or not firmware or not version_label:
                    skipped += 1
                    errors.append(f"{p.name}: 缺少 board/firmware/version_label")
                    continue
                pm = extract_pinmap(text, ext, board)
                tags = auto_tag(text, title)
                storage_file, _ = write_cas_file(digest, ext, data)
                now = utc_now()
                with tx(conn):
                    existing = conn.execute(
                        "SELECT * FROM rag_docs WHERE scope='fixed' AND board=? AND title=? AND status='active'",
                        (board, title),
                    ).fetchone()
                    if existing:
                        dup = conn.execute(
                            "SELECT rev FROM rag_versions WHERE doc_id=? AND content_hash=?",
                            (existing["id"], content_hash),
                        ).fetchone()
                        if dup:
                            skipped += 1
                        else:
                            labels = {
                                r["version_label"]
                                for r in conn.execute("SELECT version_label FROM rag_versions WHERE doc_id=?", (existing["id"],)).fetchall()
                            }
                            if version_label in labels:
                                version_label = bump_version_label(existing["version_label"], labels)
                            new_rev = int(existing["current_rev"]) + 1
                            old_pm = json.loads(existing["pinmap_json"] or "{}")
                            eff_pm = pm if pm else old_pm
                            conflict = diff_pinmaps(old_pm, pm) if (pm and old_pm) else ""
                            conn.execute(
                                """
                                INSERT INTO rag_versions(
                                    doc_id, rev, version_label, board, firmware, industry_tags,
                                    pinmap_json, storage_file, content_hash, size_bytes, orig_filename,
                                    change_type, change_note, created_by, created_at
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'upload_version', '定时同步导入', ?, ?)
                                """,
                                (
                                    existing["id"],
                                    new_rev,
                                    version_label,
                                    board,
                                    firmware,
                                    json.dumps(tags, ensure_ascii=False),
                                    json.dumps(eff_pm, ensure_ascii=False),
                                    storage_file,
                                    content_hash,
                                    len(data),
                                    p.name,
                                    actor_id,
                                    now,
                                ),
                            )
                            conn.execute(
                                """
                                UPDATE rag_docs SET firmware=?, current_rev=?, version_label=?, industry_tags=?,
                                    pinmap_json=?, conflict_warning=?, storage_file=?, orig_filename=?, checksum=?, updated_at=?
                                WHERE id=?
                                """,
                                (
                                    firmware,
                                    new_rev,
                                    version_label,
                                    json.dumps(tags, ensure_ascii=False),
                                    json.dumps(eff_pm, ensure_ascii=False),
                                    conflict,
                                    storage_file,
                                    p.name,
                                    content_hash,
                                    now,
                                    existing["id"],
                                ),
                            )
                            index_doc_version(conn, existing["id"], new_rev, text, ext, title, board, tags)
                            imported += 1
                    else:
                        doc_id = uuid.uuid4().hex
                        conn.execute(
                            """
                            INSERT INTO rag_docs(
                                id, tenant_id, scope, owner_id, title, board, firmware, current_rev, version_label,
                                industry_tags, pinmap_json, conflict_warning, storage_file, orig_filename, checksum,
                                status, created_at, updated_at
                            ) VALUES (?, '*', 'fixed', ?, ?, ?, ?, 1, ?, ?, ?, '', ?, ?, ?, 'active', ?, ?)
                            """,
                            (
                                doc_id,
                                actor_id,
                                title,
                                board,
                                firmware,
                                version_label,
                                json.dumps(tags, ensure_ascii=False),
                                json.dumps(pm, ensure_ascii=False),
                                storage_file,
                                p.name,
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
                            ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'create', '定时同步导入', ?, ?)
                            """,
                            (
                                doc_id,
                                version_label,
                                board,
                                firmware,
                                json.dumps(tags, ensure_ascii=False),
                                json.dumps(pm, ensure_ascii=False),
                                storage_file,
                                content_hash,
                                len(data),
                                p.name,
                                actor_id,
                                now,
                            ),
                        )
                        index_doc_version(conn, doc_id, 1, text, ext, title, board, tags)
                        imported += 1
                shutil.move(str(p), str(settings.processed_fixed_dir / f"{int(time.time())}_{p.name}"))
            except Exception as exc:
                skipped += 1
                errors.append(f"{p.name}: {exc}")

        detail = f"扫描目录 data/inbox/fixed：导入 {imported} 份，跳过 {skipped} 份"
        if errors:
            detail += f"（{'; '.join(errors[:3])}）"
        with tx(conn):
            conn.execute(
                """
                UPDATE scheduled_tasks
                SET last_run_at = ?, last_status = 'ok', last_detail = ?, run_count = run_count + 1
                WHERE task_key = 'fixed_pack_sync'
                """,
                (utc_now(), detail),
            )
            write_audit(conn, actor_id, actor_name, "task_fixed_sync", "fixed_pack_sync", detail)
        row = conn.execute("SELECT * FROM scheduled_tasks WHERE task_key = 'fixed_pack_sync'").fetchone()
        return dict(row)
    finally:
        conn.close()


def trigger_task(task_key: str, actor_id: int, actor_name: str) -> Dict[str, Any]:
    if task_key == "private_rag_compact":
        return run_private_rag_compact(actor_id, actor_name)
    if task_key == "fixed_pack_sync":
        return run_fixed_pack_sync(actor_id, actor_name)
    raise KeyError(task_key)


def _scheduler_loop() -> None:
    while not _stop_event.wait(15.0):
        conn = get_conn()
        try:
            rows = conn.execute("SELECT task_key, interval_sec, last_run_at FROM scheduled_tasks").fetchall()
        finally:
            conn.close()
        now_ts = time.time()
        for r in rows:
            last_str = r["last_run_at"]
            interval = int(r["interval_sec"])
            due = True
            if last_str:
                try:
                    last_dt = datetime.strptime(last_str, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
                    due = (now_ts - last_dt.timestamp()) >= interval
                except ValueError:
                    due = True
            if due:
                try:
                    trigger_task(r["task_key"], actor_id=1, actor_name="system")
                except Exception:
                    pass


def start_scheduler() -> None:
    global _sched_thread
    with _lock:
        if _sched_thread and _sched_thread.is_alive():
            return
        _stop_event.clear()
        _sched_thread = threading.Thread(target=_scheduler_loop, name="platform-scheduler", daemon=True)
        _sched_thread.start()


def stop_scheduler() -> None:
    _stop_event.set()
