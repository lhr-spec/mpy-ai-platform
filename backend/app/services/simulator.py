"""Single-worker background device simulator queue with crash/restart recovery."""
from __future__ import annotations

import json
import queue
import random
import threading
import time
from typing import Any, Dict, List

from ..db import get_conn, tx, utc_now

_job_queue: "queue.Queue[str]" = queue.Queue()
_worker_thread: threading.Thread | None = None
_stop_event = threading.Event()
_lock = threading.Lock()


def _append_log(
    job_id: str,
    level: str,
    stage: str,
    message: str,
    new_status: str | None = None,
    set_started: bool = False,
    set_finished: bool = False,
) -> bool:
    conn = get_conn()
    try:
        with tx(conn):
            row = conn.execute("SELECT status, logs_json FROM device_jobs WHERE id = ?", (job_id,)).fetchone()
            if not row or row["status"] == "failed":
                return False
            logs: List[Dict[str, Any]] = json.loads(row["logs_json"] or "[]")
            logs.append({"ts": utc_now(), "level": level, "stage": stage, "message": message})
            status_val = new_status or row["status"]
            sets = ["logs_json = ?", "status = ?"]
            params: List[Any] = [json.dumps(logs, ensure_ascii=False), status_val]
            if set_started:
                sets.append("started_at = ?")
                params.append(utc_now())
            if set_finished:
                sets.append("finished_at = ?")
                params.append(utc_now())
            params.append(job_id)
            conn.execute(f"UPDATE device_jobs SET {', '.join(sets)} WHERE id = ?", params)
            return True
    finally:
        conn.close()


def _run_job(job_id: str) -> None:
    conn = get_conn()
    try:
        row = conn.execute(
            """
            SELECT j.id, j.status, j.board, j.flow_id, j.code_id, c.code, c.board_knowledge_ref, f.frozen_package_json
            FROM device_jobs j
            JOIN generated_codes c ON c.id = j.code_id
            JOIN flow_graphs f ON f.id = j.flow_id
            WHERE j.id = ?
            """,
            (job_id,),
        ).fetchone()
    finally:
        conn.close()

    if not row or row["status"] == "failed":
        return

    code_bytes = len((row["code"] or "").encode("utf-8"))
    board = row["board"]
    kb_ref = row["board_knowledge_ref"]
    frozen: Dict[str, Any] = {}
    if row["frozen_package_json"]:
        try:
            frozen = json.loads(row["frozen_package_json"])
        except Exception:
            frozen = {}

    nodes = frozen.get("nodes") or []
    logic = next((n for n in nodes if n.get("type") == "logic"), {})
    err_node = next((n for n in nodes if n.get("type") == "error_handler"), {})
    th_on = float((logic.get("data") or {}).get("threshold_on", 30))
    th_off = float((logic.get("data") or {}).get("threshold_off", 28))
    policy = str((err_node.get("data") or {}).get("on_error") or "retry_3_then_safe_off")
    sensors = [n for n in nodes if n.get("type") == "sensor"]
    sensor_name = str(sensors[0].get("label", "传感器")) if sensors else "主传感器"

    if not _append_log(job_id, "INFO", "flash", f"连接虚拟设备 {board}，加载知识基线 {kb_ref}", new_status="flashing", set_started=True):
        return
    time.sleep(0.55)
    if not _append_log(job_id, "INFO", "flash", f"写入 main.py ({code_bytes} bytes) 并校验 SHA-256 完成"):
        return
    time.sleep(0.55)
    if not _append_log(job_id, "INFO", "boot", "软复位重启 MicroPython VM，启动主循环（绝不在宿主执行用户代码）", new_status="running"):
        return

    rng = random.Random(job_id)
    active = False
    for cycle in range(1, 7):
        if _stop_event.is_set():
            return
        time.sleep(0.55)
        if cycle == 4:
            if not _append_log(
                job_id,
                "WARN",
                "fault",
                f"[周期 {cycle}/6] {sensor_name} 读取超时 (ETIMEDOUT)，触发异常策略: {policy}",
            ):
                return
            time.sleep(0.45)
            active = False
            action_msg = (
                "已执行重试 3 次后安全关断执行器"
                if "retry" in policy
                else "已立即安全关断执行器"
                if "immediate" in policy
                else "保持上一状态并触发告警灯"
            )
            if not _append_log(job_id, "INFO", "fault", f"[周期 {cycle}/6] {action_msg}"):
                return
            continue

        val = round(rng.uniform(th_off - 3.0, th_on + 4.5), 1)
        if cycle == 2:
            val = round(th_on + 2.2, 1)
        if cycle == 5:
            val = round(th_off - 1.5, 1)
        if val > th_on:
            active = True
        elif val <= th_off:
            active = False
        state = "ON" if active else "OFF"
        if not _append_log(
            job_id,
            "INFO",
            "cycle",
            f"[周期 {cycle}/6] 采样值={val} | 阈值(开>{th_on}, 关<={th_off}) | 执行器={state}",
        ):
            return

    _append_log(job_id, "INFO", "done", "模拟运行 6 个控制周期全部完成，无未捕获异常", new_status="completed", set_finished=True)


def _worker_loop() -> None:
    while not _stop_event.is_set():
        try:
            job_id = _job_queue.get(timeout=0.5)
        except queue.Empty:
            continue
        try:
            _run_job(job_id)
        except Exception as exc:
            _append_log(job_id, "ERROR", "done", f"模拟执行异常: {exc}", new_status="failed", set_finished=True)
        finally:
            _job_queue.task_done()


def enqueue_job(job_id: str) -> None:
    _job_queue.put(job_id)


def start_simulator_worker() -> None:
    """Recover any unfinished jobs from previous run and start single worker thread."""
    global _worker_thread
    with _lock:
        if _worker_thread and _worker_thread.is_alive():
            return
        _stop_event.clear()

        conn = get_conn()
        try:
            with tx(conn):
                rows = conn.execute(
                    "SELECT id, status, logs_json FROM device_jobs WHERE status IN ('queued', 'flashing', 'running') ORDER BY created_at ASC"
                ).fetchall()
                for r in rows:
                    if r["status"] in ("flashing", "running"):
                        logs = json.loads(r["logs_json"] or "[]")
                        logs.append(
                            {
                                "ts": utc_now(),
                                "level": "SYSTEM",
                                "stage": "boot",
                                "message": "[SYSTEM] 服务重启，任务已自动恢复排队",
                            }
                        )
                        conn.execute(
                            "UPDATE device_jobs SET status = 'queued', logs_json = ? WHERE id = ?",
                            (json.dumps(logs, ensure_ascii=False), r["id"]),
                        )
            pending_ids = [r["id"] for r in rows]
        finally:
            conn.close()

        for jid in pending_ids:
            _job_queue.put(jid)

        _worker_thread = threading.Thread(target=_worker_loop, name="device-sim-worker", daemon=True)
        _worker_thread.start()


def stop_simulator_worker() -> None:
    _stop_event.set()
