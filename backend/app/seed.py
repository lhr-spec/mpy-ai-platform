"""Idempotent startup seed: accounts, pricing, scheduled tasks, sample KB packs, template, and demo metrics."""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict

from .auth import hash_password
from .config import settings
from .db import get_conn, tx, utc_now, write_audit
from .services.pinmap import normalize_board
from .services.quiz_schema import validate_schema
from .services.rag_index import (
    auto_tag,
    extract_metadata,
    extract_pinmap,
    index_doc_version,
    normalize_text_bytes,
    write_cas_file,
)


def _seed_doc_from_sample(
    conn,
    filename: str,
    scope: str,
    owner_id: int,
    tenant_id: str,
) -> str | None:
    path = settings.samples_dir / filename
    if not path.exists():
        return None
    raw = path.read_bytes()
    ext = path.suffix.lower()
    text, data, digest, content_hash = normalize_text_bytes(raw)
    meta = extract_metadata(text, ext)
    title = str(meta.get("title") or path.stem).strip()
    board = normalize_board(str(meta.get("board") or "")) if scope == "fixed" else ""
    firmware = str(meta.get("firmware") or "").strip() if scope == "fixed" else ""
    ver_label = str(meta.get("version_label") or "1.0.0").strip()
    pm = extract_pinmap(text, ext, board) if scope == "fixed" else {}
    tags = auto_tag(text, title)
    storage_file, _ = write_cas_file(digest, ext, data)
    doc_id = uuid.uuid4().hex
    now = utc_now()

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
            "*" if scope == "fixed" else tenant_id,
            scope,
            owner_id,
            title,
            board,
            firmware,
            ver_label,
            json.dumps(tags, ensure_ascii=False),
            json.dumps(pm, ensure_ascii=False),
            storage_file,
            filename,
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
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'create', '系统预置演示知识包', ?, ?)
        """,
        (
            doc_id,
            ver_label,
            board,
            firmware,
            json.dumps(tags, ensure_ascii=False),
            json.dumps(pm, ensure_ascii=False),
            storage_file,
            content_hash,
            len(data),
            filename,
            owner_id,
            now,
        ),
    )
    index_doc_version(conn, doc_id, 1, text, ext, title, board, tags)
    return doc_id


def seed_if_empty() -> None:
    """Seed only when users table is completely empty so restarts NEVER overwrite user data."""
    conn = get_conn()
    try:
        cnt = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if int(cnt) > 0:
            # Ensure scheduled task & model pricing rows exist for configured providers
            with tx(conn):
                for p in settings.get_providers():
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO model_pricing(
                            provider, model, display_name, input_micro_usd_per_1k, output_micro_usd_per_1k, enabled
                        ) VALUES (?, ?, ?, ?, ?, 1)
                        """,
                        (p.provider, p.model, p.display_name, p.default_in_price, p.default_out_price),
                    )
            return

        now = utc_now()
        with tx(conn):
            # 1. Built-in non-loginable system account (id=1)
            conn.execute(
                """
                INSERT INTO users(
                    id, tenant_id, username, password_hash, role,
                    can_upload, can_download, can_generate, quota_micro_usd, used_micro_usd, active, created_at
                ) VALUES (1, 'acme', 'system', '!', 'B', 1, 1, 1, 0, 0, 0, ?)
                """,
                (now,),
            )

            # 2. Demo accounts
            admin_pw = hash_password("admin123")
            user_pw = hash_password("a123456")

            cur_b = conn.execute(
                """
                INSERT INTO users(
                    tenant_id, username, password_hash, role,
                    can_upload, can_download, can_generate, quota_micro_usd, used_micro_usd, active, created_at
                ) VALUES ('acme', 'adminB', ?, 'B', 1, 1, 1, 20000000, 0, 1, ?)
                """,
                (admin_pw, now),
            )
            admin_id = int(cur_b.lastrowid)

            cur_a = conn.execute(
                """
                INSERT INTO users(
                    tenant_id, username, password_hash, role,
                    can_upload, can_download, can_generate, quota_micro_usd, used_micro_usd, active, created_at
                ) VALUES ('acme', 'userA', ?, 'A', 1, 0, 1, 5000000, 0, 1, ?)
                """,
                (user_pw, now),
            )
            user_a_id = int(cur_a.lastrowid)

            cur_a2 = conn.execute(
                """
                INSERT INTO users(
                    tenant_id, username, password_hash, role,
                    can_upload, can_download, can_generate, quota_micro_usd, used_micro_usd, active, created_at
                ) VALUES ('acme', 'userA2', ?, 'A', 1, 0, 1, 5000000, 0, 1, ?)
                """,
                (user_pw, now),
            )
            user_a2_id = int(cur_a2.lastrowid)

            # 3. Model pricing
            for p in settings.get_providers():
                conn.execute(
                    """
                    INSERT OR REPLACE INTO model_pricing(
                        provider, model, display_name, input_micro_usd_per_1k, output_micro_usd_per_1k, enabled
                    ) VALUES (?, ?, ?, ?, ?, 1)
                    """,
                    (p.provider, p.model, p.display_name, p.default_in_price, p.default_out_price),
                )

            # 4. Scheduled tasks (P1)
            conn.execute(
                """
                INSERT OR REPLACE INTO scheduled_tasks(task_key, name, interval_sec, last_status, last_detail, run_count)
                VALUES ('private_rag_compact', '私有知识库定期压缩归档', 600, 'idle', '等待首次执行或手动触发', 0)
                """
            )
            conn.execute(
                """
                INSERT OR REPLACE INTO scheduled_tasks(task_key, name, interval_sec, last_status, last_detail, run_count)
                VALUES ('fixed_pack_sync', '固定硬件知识包目录定时同步', 300, 'idle', '扫描目录 data/inbox/fixed', 0)
                """
            )

            # 5. Seed RAG knowledge packs (2 fixed + 1 private owned by userA2)
            _seed_doc_from_sample(conn, "esp32s3_v1.0.md", "fixed", 1, "*")
            _seed_doc_from_sample(conn, "rp2040_pack.json", "fixed", 1, "*")
            priv_id = _seed_doc_from_sample(conn, "greenhouse_process.md", "private", user_a2_id, "acme")

            # 6. Seed default questionnaire template (v1.0, 8 questions with visible_when)
            tpl_path = settings.samples_dir / "template_v1.json"
            if tpl_path.exists():
                tpl_schema = json.loads(tpl_path.read_text(encoding="utf-8"))
                _, warnings = validate_schema(tpl_schema)
                tpl_id = "tpl_default_01"
                schema_json = json.dumps(tpl_schema, ensure_ascii=False)
                conn.execute(
                    """
                    INSERT INTO questionnaire_templates(
                        id, title, current_rev, version_label, schema_json, created_by, created_at, updated_at
                    ) VALUES (?, ?, 1, 'v1.0', ?, ?, ?, ?)
                    """,
                    (tpl_id, tpl_schema["title"], schema_json, admin_id, now, now),
                )
                conn.execute(
                    """
                    INSERT INTO questionnaire_versions(
                        template_id, rev, version_label, schema_json, raw_format, warnings_json, change_note, created_by, created_at
                    ) VALUES (?, 1, 'v1.0', ?, 'json', ?, '系统预置标准硬件问卷', ?, ?)
                    """,
                    (tpl_id, schema_json, json.dumps(warnings, ensure_ascii=False), admin_id, now),
                )

            # 7. Seed modest initial billing records so charts render meaningfully on first load
            base_dt = datetime.now(timezone.utc)
            seed_calls = [
                (admin_id, "rag_qa", "mock", "mpy-template-v1", 420, 260, 1, 600, 18, base_dt - timedelta(minutes=8)),
                (admin_id, "code_gen", "mock", "mpy-template-v1", 680, 520, 1, 1120, 24, base_dt - timedelta(minutes=5)),
                (user_a_id, "rag_qa", "mock", "mpy-template-v1", 310, 190, 1, 440, 15, base_dt - timedelta(minutes=3)),
            ]
            used_totals: Dict[int, int] = {}
            for uid, scene, prov, mod, pt, ct, est, cost, lat, ts_dt in seed_calls:
                conn.execute(
                    """
                    INSERT INTO llm_calls(
                        user_id, scene, provider, model, prompt_tokens, completion_tokens,
                        usage_estimated, cost_micro_usd, latency_ms, success, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                    """,
                    (uid, scene, prov, mod, pt, ct, est, cost, lat, ts_dt.strftime("%Y-%m-%dT%H:%M:%SZ")),
                )
                used_totals[uid] = used_totals.get(uid, 0) + cost
            for uid, total in used_totals.items():
                conn.execute("UPDATE users SET used_micro_usd = used_micro_usd + ? WHERE id = ?", (total, uid))

            write_audit(
                conn,
                1,
                "system",
                "seed_init",
                "platform",
                f"初始化完成：账号 adminB/userA/userA2，固定知识包 2 份，私有演示文档 {priv_id or '-'}，默认问卷 1 份",
            )
    finally:
        conn.close()
