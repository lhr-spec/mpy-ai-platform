"""Health, authentication, and admin user/permission management routes."""
from __future__ import annotations

import json
import sqlite3
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from .. import db
from ..auth import create_session, get_current_user, hash_password, require_b, verify_password
from ..config import settings
from ..db import get_db, tx, user_row_to_dto, utc_now, write_audit
from ..errors import AppError

router = APIRouter()


class LoginRequest(BaseModel):
    username: str
    password: str


class CreateUserRequest(BaseModel):
    username: str
    password: str
    can_upload: bool = True
    can_download: bool = False
    can_generate: bool = True
    quota_micro_usd: int = 5_000_000


class UpdatePermissionsRequest(BaseModel):
    can_upload: Optional[bool] = None
    can_download: Optional[bool] = None
    can_generate: Optional[bool] = None
    quota_micro_usd: Optional[int] = None
    active: Optional[bool] = None


@router.get("/api/health")
def health(conn: sqlite3.Connection = Depends(get_db)) -> Dict[str, Any]:
    journal_mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
    providers = [
        {
            "provider": p.provider,
            "model": p.model,
            "available": True if p.is_mock else bool(p.api_key and p.base_url),
        }
        for p in settings.get_providers()
    ]
    return {
        "ok": True,
        "fts5_enabled": db.FTS5_ENABLED,
        "vector_enabled": bool(settings.embedding_api_key),
        "rerank_enabled": bool(settings.rerank_api_key),
        "db_wal": str(journal_mode).lower() == "wal",
        "providers": providers,
    }


@router.post("/api/auth/login")
def login(body: LoginRequest, conn: sqlite3.Connection = Depends(get_db)) -> Dict[str, Any]:
    username = body.username.strip()
    row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
    if not row or row["username"] == "system" or not verify_password(body.password, row["password_hash"]):
        actor_id = int(row["id"]) if row else 1
        write_audit(conn, actor_id, username or "unknown", "login_failed", username or "-", "用户名或密码错误", commit_standalone=True)
        raise AppError(401, "INVALID_CREDENTIALS", "用户名或密码错误")

    if not int(row["active"]):
        write_audit(conn, int(row["id"]), row["username"], "login_failed", row["username"], "账号已禁用", commit_standalone=True)
        raise AppError(403, "ACCOUNT_DISABLED", "该账号已被管理员禁用，无法登录")

    with tx(conn):
        token, expires_at = create_session(conn, int(row["id"]))
        write_audit(conn, int(row["id"]), row["username"], "login", row["username"], "登录成功")

    return {"token": token, "expires_at": expires_at, "user": user_row_to_dto(row)}


@router.post("/api/auth/logout")
def logout(
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    with tx(conn):
        conn.execute("DELETE FROM user_sessions WHERE token = ?", (user["session_token"],))
        write_audit(conn, int(user["id"]), user["username"], "logout", user["username"], "主动退出登录")
    return {"ok": True}


@router.get("/api/auth/me")
def me(user: Dict[str, Any] = Depends(get_current_user)) -> Dict[str, Any]:
    return user_row_to_dto(user)  # type: ignore[arg-type]


@router.get("/api/users")
def list_users(
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    rows = conn.execute(
        """
        SELECT u.*,
               (SELECT COUNT(*) FROM rag_docs d WHERE d.owner_id = u.id AND d.scope = 'private' AND d.status = 'active') AS private_doc_count
        FROM users u
        WHERE u.username != 'system' AND u.tenant_id = ?
        ORDER BY u.role DESC, u.id ASC
        """,
        (admin["tenant_id"],),
    ).fetchall()
    return {"items": [user_row_to_dto(r, private_doc_count=r["private_doc_count"]) for r in rows]}


@router.post("/api/users")
def create_user(
    body: CreateUserRequest,
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    username = body.username.strip()
    if len(username) < 2 or len(username) > 32:
        raise AppError(400, "INVALID_USERNAME", "用户名长度需在 2-32 位之间")
    if len(body.password) < 4:
        raise AppError(400, "INVALID_PASSWORD", "密码长度至少 4 位")
    if body.quota_micro_usd < 0:
        raise AppError(400, "INVALID_QUOTA", "配额不能为负数")

    pw_hash = hash_password(body.password)
    now = utc_now()
    try:
        with tx(conn):
            cur = conn.execute(
                """
                INSERT INTO users(
                    tenant_id, username, password_hash, role,
                    can_upload, can_download, can_generate, quota_micro_usd,
                    used_micro_usd, active, created_at
                ) VALUES (?, ?, ?, 'A', ?, ?, ?, ?, 0, 1, ?)
                """,
                (
                    admin["tenant_id"],
                    username,
                    pw_hash,
                    1 if body.can_upload else 0,
                    1 if body.can_download else 0,
                    1 if body.can_generate else 0,
                    int(body.quota_micro_usd),
                    now,
                ),
            )
            uid = int(cur.lastrowid)
            write_audit(
                conn,
                int(admin["id"]),
                admin["username"],
                "user_create",
                username,
                f"新增 A 账号 (id={uid}, upload={body.can_upload}, download={body.can_download}, generate={body.can_generate})",
            )
    except sqlite3.IntegrityError:
        raise AppError(409, "USERNAME_EXISTS", f"用户名 '{username}' 已存在")

    row = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    return user_row_to_dto(row, private_doc_count=0)


@router.delete("/api/users/{user_id}")
def disable_user(
    user_id: int,
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    if user_id == int(admin["id"]):
        raise AppError(400, "CANNOT_DELETE_SELF", "管理员不能禁用自己")
    target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if not target or target["username"] == "system":
        raise AppError(404, "USER_NOT_FOUND", "目标账号不存在")
    if target["role"] != "A":
        raise AppError(400, "CANNOT_DELETE_ADMIN", "仅允许逻辑删除普通贡献者 (A) 账号")
    if target["tenant_id"] != admin["tenant_id"]:
        raise AppError(403, "FORBIDDEN", "无权操作其他租户账号")

    now = utc_now()
    with tx(conn):
        conn.execute(
            "UPDATE users SET active = 0, disabled_at = ? WHERE id = ?",
            (now, user_id),
        )
        conn.execute("DELETE FROM user_sessions WHERE user_id = ?", (user_id,))
        cur_docs = conn.execute(
            "UPDATE rag_docs SET managed_by = ?, updated_at = ? WHERE owner_id = ? AND scope = 'private'",
            (int(admin["id"]), now, user_id),
        )
        transferred = int(cur_docs.rowcount)

        # Cancel queued device jobs belonging to disabled user
        queued_jobs = conn.execute(
            "SELECT id, logs_json FROM device_jobs WHERE user_id = ? AND status = 'queued'",
            (user_id,),
        ).fetchall()
        for j in queued_jobs:
            logs: List[Dict[str, Any]] = json.loads(j["logs_json"] or "[]")
            logs.append({"ts": now, "level": "SYSTEM", "stage": "done", "message": "账号已禁用，排队任务已取消"})
            conn.execute(
                "UPDATE device_jobs SET status = 'failed', logs_json = ?, finished_at = ? WHERE id = ?",
                (json.dumps(logs, ensure_ascii=False), now, j["id"]),
            )

        write_audit(
            conn,
            int(admin["id"]),
            admin["username"],
            "user_disable",
            target["username"],
            f"逻辑禁用 A 账号，吊销会话，接管私有 RAG 文档 {transferred} 份",
        )
    return {"ok": True, "disabled_user_id": user_id, "transferred_docs": transferred}


@router.patch("/api/users/{user_id}/permissions")
def update_permissions(
    user_id: int,
    body: UpdatePermissionsRequest,
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if not target or target["username"] == "system":
        raise AppError(404, "USER_NOT_FOUND", "目标账号不存在")
    if target["tenant_id"] != admin["tenant_id"]:
        raise AppError(403, "FORBIDDEN", "无权操作其他租户账号")
    if target["role"] != "A" and body.active is False:
        raise AppError(400, "CANNOT_DISABLE_ADMIN", "不可禁用管理员 B 账号")

    updates: List[str] = []
    params: List[Any] = []
    changes: List[str] = []
    if body.can_upload is not None:
        updates.append("can_upload = ?")
        params.append(1 if body.can_upload else 0)
        changes.append(f"can_upload={body.can_upload}")
    if body.can_download is not None:
        updates.append("can_download = ?")
        params.append(1 if body.can_download else 0)
        changes.append(f"can_download={body.can_download}")
    if body.can_generate is not None:
        updates.append("can_generate = ?")
        params.append(1 if body.can_generate else 0)
        changes.append(f"can_generate={body.can_generate}")
    if body.quota_micro_usd is not None:
        if body.quota_micro_usd < 0:
            raise AppError(400, "INVALID_QUOTA", "配额不能为负数")
        updates.append("quota_micro_usd = ?")
        params.append(int(body.quota_micro_usd))
        changes.append(f"quota=${body.quota_micro_usd / 1e6:.2f}")
    if body.active is not None:
        updates.append("active = ?")
        params.append(1 if body.active else 0)
        if body.active:
            updates.append("disabled_at = NULL")
        else:
            updates.append("disabled_at = ?")
            params.append(utc_now())
        changes.append(f"active={body.active}")

    if not updates:
        raise AppError(400, "NO_CHANGES", "未提供需要更新的字段")

    params.append(user_id)
    with tx(conn):
        conn.execute(f"UPDATE users SET {', '.join(updates)} WHERE id = ?", params)
        if body.active is False:
            conn.execute("DELETE FROM user_sessions WHERE user_id = ?", (user_id,))
        write_audit(
            conn,
            int(admin["id"]),
            admin["username"],
            "user_perm_update",
            target["username"],
            ", ".join(changes),
        )

    row = conn.execute(
        """
        SELECT u.*,
               (SELECT COUNT(*) FROM rag_docs d WHERE d.owner_id = u.id AND d.scope = 'private' AND d.status = 'active') AS private_doc_count
        FROM users u WHERE u.id = ?
        """,
        (user_id,),
    ).fetchone()
    return user_row_to_dto(row, private_doc_count=row["private_doc_count"])
