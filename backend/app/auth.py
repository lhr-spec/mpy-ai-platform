"""Scrypt password hashing, opaque SQLite sessions, and RBAC dependencies."""
from __future__ import annotations

import hashlib
import hmac
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from fastapi import Depends, Header, Request

from .config import settings
from .db import get_db, tx, utc_now, write_audit
from .errors import AppError

SCRYPT_N = 1 << 14
SCRYPT_R = 8
SCRYPT_P = 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
    )
    return f"scrypt${salt.hex()}${dk.hex()}"


def verify_password(plain_password: str, stored_hash: str) -> bool:
    if not stored_hash or stored_hash == "!" or not plain_password:
        return False
    parts = stored_hash.split("$")
    if len(parts) != 3 or parts[0] != "scrypt":
        return False
    try:
        salt = bytes.fromhex(parts[1])
        expected = bytes.fromhex(parts[2])
    except ValueError:
        return False
    dk = hashlib.scrypt(
        plain_password.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
    )
    return hmac.compare_digest(dk, expected)


def create_session(conn: sqlite3.Connection, user_id: int) -> tuple[str, str]:
    token = secrets.token_urlsafe(32)
    now_dt = datetime.now(timezone.utc)
    expires_at = (now_dt + timedelta(hours=settings.session_ttl_hours)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    conn.execute(
        "INSERT INTO user_sessions(token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (token, user_id, expires_at, now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")),
    )
    return token, expires_at


def _extract_bearer(authorization: Optional[str]) -> str:
    if not authorization:
        raise AppError(401, "UNAUTHORIZED", "请先登录后再访问该接口")
    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise AppError(401, "INVALID_AUTH_HEADER", "认证头格式无效，应为 Bearer <token>")
    return parts[1].strip()


def get_current_user(
    authorization: Optional[str] = Header(default=None),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    token = _extract_bearer(authorization)
    row = conn.execute(
        """
        SELECT u.*, s.expires_at AS session_expires_at, s.token AS session_token
        FROM user_sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ?
        """,
        (token,),
    ).fetchone()
    if not row:
        raise AppError(401, "SESSION_INVALID", "登录态无效或已退出，请重新登录")
    if row["session_expires_at"] < utc_now():
        with tx(conn):
            conn.execute("DELETE FROM user_sessions WHERE token = ?", (token,))
        raise AppError(401, "SESSION_EXPIRED", "登录态已过期，请重新登录")
    if not row["active"]:
        raise AppError(401, "ACCOUNT_DISABLED", "账号已被管理员禁用，会话已失效")
    return dict(row)


def deny_and_audit(
    conn: sqlite3.Connection,
    user: Dict[str, Any],
    target: str,
    reason: str,
) -> None:
    write_audit(
        conn,
        actor_id=int(user["id"]),
        actor_name=str(user["username"]),
        action="permission_denied",
        target=target,
        detail=reason,
        commit_standalone=True,
    )
    raise AppError(403, "FORBIDDEN", reason)


def require_b(
    request: Request,
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    if user["role"] != "B":
        deny_and_audit(
            conn,
            user,
            f"{request.method} {request.url.path}",
            "仅管理员 (B) 可执行该操作",
        )
    return user


def require_flag(
    conn: sqlite3.Connection,
    user: Dict[str, Any],
    flag: str,
    target: str,
    label: str,
) -> None:
    if user["role"] == "B":
        return
    if not int(user.get(flag, 0)):
        deny_and_audit(conn, user, target, f"当前账号未开启「{label}」权限")


def require_owner_or_b(
    conn: sqlite3.Connection,
    user: Dict[str, Any],
    owner_id: int,
    target: str,
    resource_label: str = "资源",
) -> None:
    if user["role"] == "B":
        return
    if int(user["id"]) != int(owner_id):
        deny_and_audit(conn, user, target, f"无权访问或操作他人的{resource_label}")
