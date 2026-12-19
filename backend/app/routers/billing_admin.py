"""Models, billing dashboard/pricing, audit logs, and scheduled task endpoints."""
from __future__ import annotations

import sqlite3
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from ..auth import get_current_user, require_b
from ..db import get_db, tx, write_audit
from ..errors import AppError
from ..services.llm_gateway import list_models_dto
from ..services.scheduler import trigger_task

router = APIRouter()


class UpdatePricingRequest(BaseModel):
    provider: str
    model: str
    input_micro_usd_per_1k: int
    output_micro_usd_per_1k: int


def _build_billing_dashboard(
    conn: sqlite3.Connection,
    scope: str,
    tenant_id: str,
    user_id: Optional[int] = None,
) -> Dict[str, Any]:
    if scope == "global":
        q_row = conn.execute(
            "SELECT COALESCE(SUM(quota_micro_usd),0) AS q, COALESCE(SUM(used_micro_usd),0) AS u FROM users WHERE username != 'system' AND tenant_id=?",
            (tenant_id,),
        ).fetchone()
        where = "u.tenant_id = ?"
        params: List[Any] = [tenant_id]
    else:
        q_row = conn.execute(
            "SELECT quota_micro_usd AS q, used_micro_usd AS u FROM users WHERE id=?",
            (user_id,),
        ).fetchone()
        where = "c.user_id = ?"
        params = [user_id]

    sum_row = conn.execute(
        f"""
        SELECT COUNT(*) AS calls,
               COALESCE(SUM(c.prompt_tokens),0) AS p_tok,
               COALESCE(SUM(c.completion_tokens),0) AS c_tok,
               COALESCE(SUM(c.cost_micro_usd),0) AS cost
        FROM llm_calls c JOIN users u ON u.id = c.user_id
        WHERE {where}
        """,
        params,
    ).fetchone()

    by_model_rows = conn.execute(
        f"""
        SELECT c.provider, c.model,
               COALESCE(mp.display_name, c.provider || ' · ' || c.model) AS display_name,
               COUNT(*) AS calls,
               COALESCE(SUM(c.prompt_tokens + c.completion_tokens),0) AS total_tokens,
               COALESCE(SUM(c.cost_micro_usd),0) AS cost
        FROM llm_calls c
        JOIN users u ON u.id = c.user_id
        LEFT JOIN model_pricing mp ON mp.provider = c.provider AND mp.model = c.model
        WHERE {where}
        GROUP BY c.provider, c.model
        ORDER BY cost DESC, total_tokens DESC
        """,
        params,
    ).fetchall()

    trend_rows = conn.execute(
        f"""
        SELECT substr(c.created_at, 12, 5) AS bucket,
               COALESCE(SUM(c.prompt_tokens + c.completion_tokens),0) AS tokens,
               COALESCE(SUM(c.cost_micro_usd),0) AS cost,
               COUNT(*) AS calls
        FROM llm_calls c JOIN users u ON u.id = c.user_id
        WHERE {where}
        GROUP BY substr(c.created_at, 1, 16)
        ORDER BY substr(c.created_at, 1, 16) ASC
        LIMIT 60
        """,
        params,
    ).fetchall()

    item_rows = conn.execute(
        f"""
        SELECT c.*, u.username
        FROM llm_calls c JOIN users u ON u.id = c.user_id
        WHERE {where}
        ORDER BY c.id DESC
        LIMIT 200
        """,
        params,
    ).fetchall()

    p_tok = int(sum_row["p_tok"])
    c_tok = int(sum_row["c_tok"])
    return {
        "scope": scope,
        "quota_micro_usd": int(q_row["q"]) if q_row else 0,
        "used_micro_usd": int(q_row["u"]) if q_row else 0,
        "summary": {
            "total_calls": int(sum_row["calls"]),
            "prompt_tokens": p_tok,
            "completion_tokens": c_tok,
            "total_tokens": p_tok + c_tok,
            "total_cost_micro_usd": int(sum_row["cost"]),
        },
        "by_model": [
            {
                "provider": r["provider"],
                "model": r["model"],
                "display_name": r["display_name"],
                "calls": int(r["calls"]),
                "total_tokens": int(r["total_tokens"]),
                "cost_micro_usd": int(r["cost"]),
            }
            for r in by_model_rows
        ],
        "trend": [
            {
                "bucket": r["bucket"],
                "tokens": int(r["tokens"]),
                "cost_micro_usd": int(r["cost"]),
                "calls": int(r["calls"]),
            }
            for r in trend_rows
        ],
        "items": [
            {
                "id": int(r["id"]),
                "username": r["username"],
                "scene": r["scene"],
                "provider": r["provider"],
                "model": r["model"],
                "prompt_tokens": int(r["prompt_tokens"]),
                "completion_tokens": int(r["completion_tokens"]),
                "usage_estimated": bool(r["usage_estimated"]),
                "cost_micro_usd": int(r["cost_micro_usd"]),
                "latency_ms": int(r["latency_ms"]),
                "success": bool(r["success"]),
                "created_at": r["created_at"],
            }
            for r in item_rows
        ],
    }


@router.get("/api/models")
def get_models(
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    return {"items": list_models_dto(conn)}


@router.get("/api/billing/me")
def get_my_billing(
    user: Dict[str, Any] = Depends(get_current_user),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    return _build_billing_dashboard(conn, "me", str(user["tenant_id"]), user_id=int(user["id"]))


@router.get("/api/billing/global")
def get_global_billing(
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    return _build_billing_dashboard(conn, "global", str(admin["tenant_id"]))


@router.patch("/api/billing/pricing")
def update_pricing(
    body: UpdatePricingRequest,
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    if body.input_micro_usd_per_1k < 0 or body.output_micro_usd_per_1k < 0:
        raise AppError(400, "INVALID_PRICE", "单价不能为负数")
    with tx(conn):
        conn.execute(
            """
            INSERT INTO model_pricing(provider, model, display_name, input_micro_usd_per_1k, output_micro_usd_per_1k, enabled)
            VALUES (?, ?, ?, ?, ?, 1)
            ON CONFLICT(provider, model) DO UPDATE SET
                input_micro_usd_per_1k = excluded.input_micro_usd_per_1k,
                output_micro_usd_per_1k = excluded.output_micro_usd_per_1k
            """,
            (
                body.provider.strip(),
                body.model.strip(),
                f"{body.provider.upper()} · {body.model}",
                int(body.input_micro_usd_per_1k),
                int(body.output_micro_usd_per_1k),
            ),
        )
        write_audit(
            conn,
            int(admin["id"]),
            admin["username"],
            "pricing_update",
            f"{body.provider}/{body.model}",
            f"单价更新: in={body.input_micro_usd_per_1k}, out={body.output_micro_usd_per_1k} micro_usd/1K",
        )
    return {"items": list_models_dto(conn)}


@router.get("/api/audit/logs")
def get_audit_logs(
    action: str = Query(""),
    actor: str = Query(""),
    limit: int = Query(200, ge=1, le=500),
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    clauses: List[str] = ["1=1"]
    params: List[Any] = []
    if action.strip():
        clauses.append("action = ?")
        params.append(action.strip())
    if actor.strip():
        clauses.append("actor_name LIKE ?")
        params.append(f"%{actor.strip()}%")
    params.append(limit)
    rows = conn.execute(
        f"SELECT * FROM audit_logs WHERE {' AND '.join(clauses)} ORDER BY id DESC LIMIT ?",
        params,
    ).fetchall()
    return {
        "items": [
            {
                "id": int(r["id"]),
                "actor_id": int(r["actor_id"]),
                "actor_name": r["actor_name"],
                "action": r["action"],
                "target": r["target"],
                "detail": r["detail"],
                "created_at": r["created_at"],
            }
            for r in rows
        ]
    }


@router.get("/api/tasks")
def list_tasks(
    admin: Dict[str, Any] = Depends(require_b),
    conn: sqlite3.Connection = Depends(get_db),
) -> Dict[str, Any]:
    rows = conn.execute("SELECT * FROM scheduled_tasks ORDER BY task_key ASC").fetchall()
    return {"items": [dict(r) for r in rows]}


@router.post("/api/tasks/{task_key}/trigger")
def trigger_scheduled_task(
    task_key: str,
    admin: Dict[str, Any] = Depends(require_b),
) -> Dict[str, Any]:
    try:
        return trigger_task(task_key, actor_id=int(admin["id"]), actor_name=str(admin["username"]))
    except KeyError:
        raise AppError(404, "TASK_NOT_FOUND", f"未找到定时任务: {task_key}")
