"""Unified LLM gateway supporting OpenAI-compatible providers + deterministic Mock + integer billing."""
from __future__ import annotations

import math
import sqlite3
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

from ..config import ProviderConfig, settings
from ..db import tx, utc_now
from ..errors import AppError
from .pinmap import parse_pin


def _estimate_tokens(text: str) -> int:
    if not text:
        return 1
    return max(1, math.ceil(len(text) / 2))


def _calc_cost_micro_usd(
    prompt_tokens: int,
    completion_tokens: int,
    in_price_per_1k: int,
    out_price_per_1k: int,
) -> int:
    raw = (prompt_tokens * in_price_per_1k + completion_tokens * out_price_per_1k) / 1000.0
    return max(0, math.ceil(raw))


def get_model_pricing_row(conn: sqlite3.Connection, provider: str, model: str) -> Tuple[int, int]:
    row = conn.execute(
        "SELECT input_micro_usd_per_1k, output_micro_usd_per_1k FROM model_pricing WHERE provider=? AND model=?",
        (provider, model),
    ).fetchone()
    if row:
        return int(row["input_micro_usd_per_1k"]), int(row["output_micro_usd_per_1k"])
    cfg = settings.provider_map().get((provider, model))
    if cfg:
        return cfg.default_in_price, cfg.default_out_price
    return 100, 100


def list_models_dto(conn: sqlite3.Connection) -> List[Dict[str, Any]]:
    providers = settings.get_providers()
    items: List[Dict[str, Any]] = []
    for p in providers:
        in_p, out_p = get_model_pricing_row(conn, p.provider, p.model)
        items.append(
            {
                "provider": p.provider,
                "model": p.model,
                "display_name": p.display_name,
                "available": True if p.is_mock else bool(p.api_key and p.base_url),
                "is_mock": p.is_mock,
                "input_micro_usd_per_1k": in_p,
                "output_micro_usd_per_1k": out_p,
            }
        )
    return items


def check_quota(conn: sqlite3.Connection, user_id: int) -> None:
    row = conn.execute(
        "SELECT quota_micro_usd, used_micro_usd FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()
    if not row:
        raise AppError(401, "UNAUTHORIZED", "用户不存在")
    if int(row["used_micro_usd"]) >= int(row["quota_micro_usd"]):
        raise AppError(
            429,
            "QUOTA_EXCEEDED",
            f"配额已用尽（已用 ${int(row['used_micro_usd']) / 1e6:.4f} / 上限 ${int(row['quota_micro_usd']) / 1e6:.4f}），请联系管理员 B 调整配额",
        )


def _record_llm_call(
    conn: sqlite3.Connection,
    user_id: int,
    scene: str,
    provider: str,
    model: str,
    prompt_tokens: int,
    completion_tokens: int,
    usage_estimated: bool,
    cost_micro_usd: int,
    latency_ms: int,
    success: bool,
    standalone_tx: bool = True,
) -> None:
    def _do() -> None:
        conn.execute(
            """
            INSERT INTO llm_calls(
                user_id, scene, provider, model, prompt_tokens, completion_tokens,
                usage_estimated, cost_micro_usd, latency_ms, success, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                user_id,
                scene,
                provider,
                model,
                prompt_tokens,
                completion_tokens,
                1 if usage_estimated else 0,
                cost_micro_usd,
                latency_ms,
                1 if success else 0,
                utc_now(),
            ),
        )
        if success and cost_micro_usd > 0:
            conn.execute(
                "UPDATE users SET used_micro_usd = used_micro_usd + ? WHERE id = ?",
                (cost_micro_usd, user_id),
            )

    if standalone_tx:
        with tx(conn):
            _do()
    else:
        _do()


def build_mock_micropython(frozen_pkg: Dict[str, Any]) -> str:
    """Deterministic MicroPython code generated strictly from frozen package (guaranteed valid)."""
    board = str(frozen_pkg.get("board") or "ESP32-S3")
    bk = frozen_pkg.get("board_knowledge") or {}
    kb_ver = bk.get("version_label", "builtin")
    snap = str(frozen_pkg.get("snapshot_hash") or "")[:12]
    nodes = list(frozen_pkg.get("nodes") or [])

    sensors = [n for n in nodes if n.get("type") == "sensor"]
    actuators = [n for n in nodes if n.get("type") == "actuator"]
    logic = next((n for n in nodes if n.get("type") == "logic"), {})
    err_node = next((n for n in nodes if n.get("type") == "error_handler"), {})

    logic_data = logic.get("data") or {}
    th_on = logic_data.get("threshold_on", 30)
    th_off = logic_data.get("threshold_off", 28)
    goal = str(logic_data.get("goal") or f"值 > {th_on} 开启, <= {th_off} 关闭")
    interval_ms = 1000
    if sensors:
        interval_ms = int((sensors[0].get("data") or {}).get("interval") or 1000)
    on_error = str((err_node.get("data") or {}).get("on_error") or "retry_3_then_safe_off")

    lines: List[str] = [
        f"# Auto-generated MicroPython firmware for {board}",
        f"# Frozen Snapshot: {snap} | KB Version: {kb_ver}",
        f"# Goal: {goal}",
        "import time",
        "from machine import Pin, WDT",
    ]
    needs_dht = any("dht" in str((s.get("data") or {}).get("peripheral", "")).lower() or "温湿度" in str(s.get("label", "")) for s in sensors)
    needs_i2c = any(str((s.get("data") or {}).get("bus", "")).lower() == "i2c" for s in sensors)
    needs_pwm = any(str((a.get("data") or {}).get("bus", "")).lower() == "pwm" for a in actuators)
    needs_adc = any(str((s.get("data") or {}).get("bus", "")).lower() == "adc" for s in sensors)

    if needs_dht:
        lines.append("import dht")
    extra_machine = []
    if needs_i2c:
        extra_machine.append("I2C")
    if needs_pwm:
        extra_machine.append("PWM")
    if needs_adc:
        extra_machine.append("ADC")
    if extra_machine:
        lines.append(f"from machine import {', '.join(extra_machine)}")

    lines.append("")
    lines.append(f"SAMPLE_INTERVAL_MS = {interval_ms}")
    lines.append(f"THRESHOLD_ON = {th_on}")
    lines.append(f"THRESHOLD_OFF = {th_off}")
    lines.append(f'ERROR_POLICY = "{on_error}"')

    # Declare sensor constants and instances
    sensor_inits: List[str] = []
    read_lines: List[str] = []
    i2c_initialized = False
    for idx, s in enumerate(sensors):
        d = s.get("data") or {}
        bus = str(d.get("bus") or "gpio").lower()
        periph = str(d.get("peripheral") or s.get("label") or f"sensor_{idx}")
        if bus == "i2c":
            sda = parse_pin(d.get("sda")) or 8
            scl = parse_pin(d.get("scl")) or 9
            if not i2c_initialized:
                lines.append(f"I2C_SDA_PIN = {sda}")
                lines.append(f"I2C_SCL_PIN = {scl}")
                sensor_inits.append("i2c = I2C(0, scl=Pin(I2C_SCL_PIN), sda=Pin(I2C_SDA_PIN), freq=100000)")
                i2c_initialized = True
            read_lines.append(f"            # I2C read: {periph}")
            read_lines.append("            i2c_addrs = i2c.scan()")
        else:
            pin_num = parse_pin(d.get("pin"))
            if pin_num is None:
                pin_num = 4 + idx
            cname = f"SENSOR_{idx}_PIN"
            lines.append(f"{cname} = {pin_num}")
            if "dht" in periph.lower() or "温湿度" in periph:
                sensor_inits.append(f"sensor_{idx} = dht.DHT22(Pin({cname}))")
                read_lines.append(f"            sensor_{idx}.measure()")
                read_lines.append(f"            temp_{idx} = sensor_{idx}.temperature()")
                read_lines.append(f"            hum_{idx} = sensor_{idx}.humidity()")
                if idx == 0:
                    read_lines.append("            metric_value = temp_0")
            elif bus == "adc":
                sensor_inits.append(f"sensor_{idx} = ADC(Pin({cname}))")
                read_lines.append(f"            adc_raw_{idx} = sensor_{idx}.read()")
                if idx == 0:
                    read_lines.append(f"            metric_value = adc_raw_{idx} * 100 / 4095")
            else:
                sensor_inits.append(f"sensor_{idx} = Pin({cname}, Pin.IN)")
                read_lines.append(f"            sig_{idx} = sensor_{idx}.value()")
                if idx == 0:
                    read_lines.append(f"            metric_value = 25 + sig_{idx} * 10")

    if not any("metric_value =" in ln for ln in read_lines):
        read_lines.append("            metric_value = 26.5")

    act_inits: List[str] = []
    act_on_lines: List[str] = []
    act_off_lines: List[str] = []
    safe_off_lines: List[str] = []
    for idx, a in enumerate(actuators):
        d = a.get("data") or {}
        bus = str(d.get("bus") or "gpio").lower()
        pin_num = parse_pin(d.get("pin"))
        if pin_num is None:
            pin_num = 5 + idx
        cname = f"ACTUATOR_{idx}_PIN"
        lines.append(f"{cname} = {pin_num}")
        if bus == "pwm":
            freq = int(d.get("freq") or 2000)
            act_inits.append(f"actuator_{idx} = PWM(Pin({cname}), freq={freq}, duty=0)")
            act_on_lines.append(f"                actuator_{idx}.duty(512)")
            act_off_lines.append(f"                actuator_{idx}.duty(0)")
            safe_off_lines.append(f"    actuator_{idx}.duty(0)")
        else:
            act_inits.append(f"actuator_{idx} = Pin({cname}, Pin.OUT, value=0)")
            act_on_lines.append(f"                actuator_{idx}.value(1)")
            act_off_lines.append(f"                actuator_{idx}.value(0)")
            safe_off_lines.append(f"    actuator_{idx}.value(0)")

    lines.append("")
    lines.extend(sensor_inits)
    lines.extend(act_inits)
    lines.append("wdt = WDT(timeout=15000)")
    lines.append("")
    lines.append("def safe_shutdown():")
    if safe_off_lines:
        lines.extend(safe_off_lines)
    else:
        lines.append("    pass")
    lines.append('    print("[SAFE] All actuators switched to safe OFF state")')
    lines.append("")
    lines.append("def main():")
    lines.append("    fail_count = 0")
    lines.append("    output_active = False")
    lines.append("    while True:")
    lines.append("        wdt.feed()")
    lines.append("        try:")
    lines.extend(read_lines)
    lines.append("            fail_count = 0")
    lines.append("            if metric_value > THRESHOLD_ON:")
    lines.append("                output_active = True")
    if act_on_lines:
        lines.extend(act_on_lines)
    lines.append("            elif metric_value <= THRESHOLD_OFF:")
    lines.append("                output_active = False")
    if act_off_lines:
        lines.extend(act_off_lines)
    lines.append('            print("val=", metric_value, "active=", output_active)')
    lines.append("        except Exception as exc:")
    lines.append("            fail_count += 1")
    lines.append('            print("[ERR]", exc, "retry=", fail_count, "policy=", ERROR_POLICY)')
    lines.append('            if ERROR_POLICY == "immediate_safe_off" or fail_count >= 3:')
    lines.append("                safe_shutdown()")
    lines.append("                fail_count = 0")
    lines.append("        time.sleep_ms(SAMPLE_INTERVAL_MS)")
    lines.append("")
    lines.append('if __name__ == "__main__":')
    lines.append("    main()")
    return "\n".join(lines) + "\n"


def _build_mock_qa(query: str, citations: List[Dict[str, Any]]) -> str:
    if not citations:
        return f"当前知识库中未检索到与「{query}」直接相关的片段，建议上传对应硬件知识包或更换关键词重试。"
    bullets = []
    for c in citations[:3]:
        bullets.append(
            f"[{c['index']}] 《{c['title']}》（{c['version_label']} · {c['board'] or '通用'}）：{c['snippet']}"
        )
    return (
        f"根据当前可访问的知识库片段，针对「{query}」的要点整理如下：\n"
        + "\n".join(bullets)
        + "\n（当前为离线 Mock 模式生成的引用摘要；配置真实 LLM API Key 后可切换至真实模型生成深度推理回答。）"
    )


def call_llm(
    user_id: int,
    scene: str,
    provider: str,
    model: str,
    messages: List[Dict[str, str]],
    conn_for_check_and_bill: sqlite3.Connection,
    mock_frozen_pkg: Optional[Dict[str, Any]] = None,
    mock_qa_query: str = "",
    mock_citations: Optional[List[Dict[str, Any]]] = None,
    record_billing: bool = True,
) -> Dict[str, Any]:
    """Check quota, invoke OpenAI-compatible provider or Mock, optionally record billing immediately."""
    check_quota(conn_for_check_and_bill, user_id)

    pmap = settings.provider_map()
    cfg: Optional[ProviderConfig] = pmap.get((provider, model))
    if not cfg:
        raise AppError(400, "UNKNOWN_MODEL", f"未注册的模型: {provider}/{model}")

    in_price, out_price = get_model_pricing_row(conn_for_check_and_bill, provider, model)
    prompt_text = "\n".join(m.get("content", "") for m in messages)
    t0 = time.monotonic()

    if cfg.is_mock:
        if scene == "code_gen" and mock_frozen_pkg is not None:
            content = build_mock_micropython(mock_frozen_pkg)
        else:
            content = _build_mock_qa(mock_qa_query, mock_citations or [])
        prompt_tokens = _estimate_tokens(prompt_text)
        completion_tokens = _estimate_tokens(content)
        usage_estimated = True
        latency_ms = max(12, int((time.monotonic() - t0) * 1000))
        cost_micro_usd = _calc_cost_micro_usd(prompt_tokens, completion_tokens, in_price, out_price)
        if record_billing:
            _record_llm_call(
                conn_for_check_and_bill,
                user_id,
                scene,
                provider,
                model,
                prompt_tokens,
                completion_tokens,
                usage_estimated,
                cost_micro_usd,
                latency_ms,
                success=True,
                standalone_tx=True,
            )
        return {
            "content": content,
            "provider": provider,
            "model": model,
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "usage_estimated": usage_estimated,
            "cost_micro_usd": cost_micro_usd,
            "latency_ms": latency_ms,
        }

    if not cfg.api_key:
        raise AppError(
            502,
            "PROVIDER_NOT_CONFIGURED",
            f"模型 {provider}/{model} 未配置 API Key 环境变量，请在 .env 中配置或切换至 Mock 模型",
        )

    url = f"{cfg.base_url}/chat/completions"
    headers = {
        "Authorization": f"Bearer {cfg.api_key}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": cfg.model,
        "messages": messages,
        "temperature": 0.2,
        "max_tokens": 4096 if scene == "code_gen" else 2048,
    }
    try:
        with httpx.Client(timeout=90.0) as client:
            resp = client.post(url, headers=headers, json=payload)
            resp.raise_for_status()
            data = resp.json()
    except Exception as exc:
        latency_ms = int((time.monotonic() - t0) * 1000)
        _record_llm_call(
            conn_for_check_and_bill,
            user_id,
            scene,
            provider,
            model,
            0,
            0,
            False,
            0,
            latency_ms,
            success=False,
            standalone_tx=True,
        )
        raise AppError(
            502,
            "LLM_CALL_FAILED",
            f"真实模型调用失败 ({provider}/{model}): {exc}。系统未静默降级，请检查 Key/网络或手动切换至 Mock 模型。",
        )

    choices = data.get("choices") or []
    content = ""
    if choices and isinstance(choices[0], dict):
        msg = choices[0].get("message") or {}
        content = str(msg.get("content") or "")
    if not content:
        raise AppError(502, "LLM_EMPTY_RESPONSE", f"模型 {provider}/{model} 返回空内容")

    usage = data.get("usage") or {}
    if isinstance(usage.get("prompt_tokens"), int) and isinstance(usage.get("completion_tokens"), int):
        prompt_tokens = int(usage["prompt_tokens"])
        completion_tokens = int(usage["completion_tokens"])
        usage_estimated = False
    else:
        prompt_tokens = _estimate_tokens(prompt_text)
        completion_tokens = _estimate_tokens(content)
        usage_estimated = True

    latency_ms = int((time.monotonic() - t0) * 1000)
    cost_micro_usd = _calc_cost_micro_usd(prompt_tokens, completion_tokens, in_price, out_price)

    if record_billing:
        _record_llm_call(
            conn_for_check_and_bill,
            user_id,
            scene,
            provider,
            model,
            prompt_tokens,
            completion_tokens,
            usage_estimated,
            cost_micro_usd,
            latency_ms,
            success=True,
            standalone_tx=True,
        )
    return {
        "content": content,
        "provider": provider,
        "model": model,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "usage_estimated": usage_estimated,
        "cost_micro_usd": cost_micro_usd,
        "latency_ms": latency_ms,
    }
