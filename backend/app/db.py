"""SQLite WAL connection helper, transaction manager, and schema initialization."""
from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Dict, Generator, Iterator, Optional

from .config import settings

FTS5_ENABLED: bool = False


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def get_conn() -> sqlite3.Connection:
    settings.ensure_dirs()
    conn = sqlite3.connect(
        str(settings.db_path),
        isolation_level=None,
        check_same_thread=False,
        timeout=10.0,
    )
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


def get_db() -> Generator[sqlite3.Connection, None, None]:
    conn = get_conn()
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def tx(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """Immediate write transaction avoiding SQLite deferred read->write upgrade deadlocks."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def write_audit(
    conn: sqlite3.Connection,
    actor_id: int,
    actor_name: str,
    action: str,
    target: str,
    detail: str,
    commit_standalone: bool = False,
) -> None:
    if commit_standalone:
        if conn.in_transaction:
            audit_conn = get_conn()
            try:
                with tx(audit_conn):
                    audit_conn.execute(
                        """
                        INSERT INTO audit_logs(actor_id, actor_name, action, target, detail, created_at)
                        VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (actor_id, actor_name, action, target, detail[:1000], utc_now()),
                    )
            finally:
                audit_conn.close()
        else:
            with tx(conn):
                conn.execute(
                    """
                    INSERT INTO audit_logs(actor_id, actor_name, action, target, detail, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (actor_id, actor_name, action, target, detail[:1000], utc_now()),
                )
    else:
        conn.execute(
            """
            INSERT INTO audit_logs(actor_id, actor_name, action, target, detail, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (actor_id, actor_name, action, target, detail[:1000], utc_now()),
        )


def _detect_fts5(conn: sqlite3.Connection) -> bool:
    try:
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_probe USING fts5(x)")
        conn.execute("DROP TABLE IF EXISTS _fts5_probe")
        return True
    except sqlite3.OperationalError:
        return False


_DDL = """
CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL DEFAULT 'acme',
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('A','B')),
    can_upload INTEGER NOT NULL DEFAULT 1,
    can_download INTEGER NOT NULL DEFAULT 0,
    can_generate INTEGER NOT NULL DEFAULT 1,
    quota_micro_usd INTEGER NOT NULL DEFAULT 5000000,
    used_micro_usd INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    disabled_at TEXT
);

CREATE TABLE IF NOT EXISTS user_sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);

CREATE TABLE IF NOT EXISTS rag_docs (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL DEFAULT 'acme',
    scope TEXT NOT NULL CHECK(scope IN ('fixed','private')),
    owner_id INTEGER NOT NULL REFERENCES users(id),
    managed_by INTEGER REFERENCES users(id),
    title TEXT NOT NULL,
    board TEXT NOT NULL DEFAULT '',
    firmware TEXT NOT NULL DEFAULT '',
    current_rev INTEGER NOT NULL DEFAULT 1,
    version_label TEXT NOT NULL,
    industry_tags TEXT NOT NULL DEFAULT '[]',
    pinmap_json TEXT NOT NULL DEFAULT '{}',
    conflict_warning TEXT NOT NULL DEFAULT '',
    storage_file TEXT NOT NULL,
    orig_filename TEXT NOT NULL,
    checksum TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rag_docs_scope ON rag_docs(scope, tenant_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_rag_docs_board ON rag_docs(scope, board, title);

CREATE TABLE IF NOT EXISTS rag_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id TEXT NOT NULL REFERENCES rag_docs(id),
    rev INTEGER NOT NULL,
    version_label TEXT NOT NULL,
    board TEXT NOT NULL DEFAULT '',
    firmware TEXT NOT NULL DEFAULT '',
    industry_tags TEXT NOT NULL DEFAULT '[]',
    pinmap_json TEXT NOT NULL DEFAULT '{}',
    storage_file TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    orig_filename TEXT NOT NULL DEFAULT '',
    change_type TEXT NOT NULL DEFAULT 'upload',
    change_note TEXT NOT NULL DEFAULT '',
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    UNIQUE(doc_id, rev),
    UNIQUE(doc_id, version_label)
);
CREATE INDEX IF NOT EXISTS idx_rag_versions_hash ON rag_versions(content_hash);

CREATE TABLE IF NOT EXISTS rag_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id TEXT NOT NULL REFERENCES rag_docs(id),
    rev INTEGER NOT NULL,
    chunk_index INTEGER NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    restricted_snippet TEXT NOT NULL,
    segmented_tokens TEXT NOT NULL,
    embedding BLOB
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc_rev ON rag_chunks(doc_id, rev);

CREATE TABLE IF NOT EXISTS questionnaire_templates (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    current_rev INTEGER NOT NULL DEFAULT 1,
    version_label TEXT NOT NULL DEFAULT 'v1',
    schema_json TEXT NOT NULL,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS questionnaire_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id TEXT NOT NULL REFERENCES questionnaire_templates(id),
    rev INTEGER NOT NULL,
    version_label TEXT NOT NULL,
    schema_json TEXT NOT NULL,
    raw_format TEXT NOT NULL DEFAULT 'json',
    warnings_json TEXT NOT NULL DEFAULT '[]',
    change_note TEXT NOT NULL DEFAULT '',
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    UNIQUE(template_id, rev)
);

CREATE TABLE IF NOT EXISTS questionnaire_answers (
    id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL REFERENCES questionnaire_templates(id),
    template_rev INTEGER NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    answers_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS flow_graphs (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    questionnaire_id TEXT NOT NULL REFERENCES questionnaire_templates(id),
    questionnaire_rev INTEGER NOT NULL,
    answer_id TEXT NOT NULL REFERENCES questionnaire_answers(id),
    title TEXT NOT NULL,
    board TEXT NOT NULL,
    graph_json TEXT NOT NULL,
    frozen_package_json TEXT,
    status TEXT NOT NULL CHECK(status IN ('draft','confirmed')),
    version INTEGER NOT NULL DEFAULT 1,
    confirm_round INTEGER NOT NULL DEFAULT 0,
    confirmed_by_id INTEGER REFERENCES users(id),
    confirmed_by TEXT,
    confirmed_at TEXT,
    snapshot_hash TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flows_owner ON flow_graphs(owner_id);

CREATE TABLE IF NOT EXISTS flow_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    flow_id TEXT NOT NULL REFERENCES flow_graphs(id),
    version INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    status TEXT NOT NULL,
    graph_json TEXT NOT NULL,
    frozen_package_json TEXT,
    snapshot_hash TEXT,
    actor_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(flow_id, version)
);

CREATE TABLE IF NOT EXISTS generated_codes (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    flow_id TEXT NOT NULL REFERENCES flow_graphs(id),
    flow_version INTEGER NOT NULL,
    snapshot_hash TEXT NOT NULL,
    board TEXT NOT NULL,
    board_knowledge_ref TEXT NOT NULL,
    code TEXT NOT NULL,
    syntax_ok INTEGER NOT NULL,
    pin_ok INTEGER NOT NULL,
    validation_json TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    cost_micro_usd INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_codes_flow ON generated_codes(flow_id, created_at DESC);

CREATE TABLE IF NOT EXISTS device_jobs (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    username TEXT NOT NULL,
    flow_id TEXT NOT NULL REFERENCES flow_graphs(id),
    code_id TEXT NOT NULL REFERENCES generated_codes(id),
    board TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','flashing','running','completed','failed')),
    logs_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_jobs_status ON device_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS llm_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    scene TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    usage_estimated INTEGER NOT NULL DEFAULT 0,
    cost_micro_usd INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    success INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_calls_user_time ON llm_calls(user_id, created_at);

CREATE TABLE IF NOT EXISTS model_pricing (
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    display_name TEXT NOT NULL,
    input_micro_usd_per_1k INTEGER NOT NULL,
    output_micro_usd_per_1k INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(provider, model)
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id INTEGER NOT NULL REFERENCES users(id),
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS scheduled_tasks (
    task_key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    interval_sec INTEGER NOT NULL,
    last_run_at TEXT,
    last_status TEXT NOT NULL DEFAULT 'idle',
    last_detail TEXT NOT NULL DEFAULT '',
    run_count INTEGER NOT NULL DEFAULT 0
);
"""


def init_db() -> None:
    global FTS5_ENABLED
    conn = get_conn()
    try:
        conn.executescript(_DDL)
        # Idempotent migration for existing DBs adding embedding BLOB column
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(rag_chunks)").fetchall()}
        if "embedding" not in cols:
            conn.execute("ALTER TABLE rag_chunks ADD COLUMN embedding BLOB")
        FTS5_ENABLED = _detect_fts5(conn)
        if FTS5_ENABLED:
            conn.execute(
                """
                CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
                    chunk_id UNINDEXED,
                    segmented_tokens
                )
                """
            )
        conn.execute(
            "INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)",
            ("version", "2.1.1"),
        )
        conn.execute(
            "INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)",
            ("fts5_enabled", "1" if FTS5_ENABLED else "0"),
        )
    finally:
        conn.close()


def user_row_to_dto(row: sqlite3.Row, private_doc_count: Optional[int] = None) -> Dict[str, Any]:
    dto: Dict[str, Any] = {
        "id": row["id"],
        "tenant_id": row["tenant_id"],
        "username": row["username"],
        "role": row["role"],
        "can_upload": bool(row["can_upload"]),
        "can_download": bool(row["can_download"]),
        "can_generate": bool(row["can_generate"]),
        "quota_micro_usd": int(row["quota_micro_usd"]),
        "used_micro_usd": int(row["used_micro_usd"]),
        "active": bool(row["active"]),
        "created_at": row["created_at"],
        "disabled_at": row["disabled_at"],
    }
    if private_doc_count is not None:
        dto["private_doc_count"] = int(private_doc_count)
    return dto
