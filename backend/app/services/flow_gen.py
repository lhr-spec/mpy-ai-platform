"""Deterministic questionnaire->flowchart generator, canonical snapshot hash, and flow diff."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Dict, List, Tuple

from .pinmap import BUILTIN_PINMAPS, ESP32_S3_PINMAP, normalize_board, parse_pin
from .quiz_schema import option_label, option_value

_ACTUATOR_WORDS = ("继电器", "风扇", "排风", "电机", "蜂鸣器", "buzzer", "relay", "fan", "motor", "led", "灯", "泵", "阀", "加热")
_I2C_WORDS = ("i2c", "bh1750", "bme280", "bmp280", "oled", "ssd1306", "sht30", "sht31")
_PWM_WORDS = ("pwm", "蜂鸣器", "buzzer", "舵机", "servo", "调光")
_ADC_WORDS = ("adc", "模拟", "土壤", "光敏", "mq", "ntc", "电位器")
_NUM_RE = re.compile(r"-?\d+(?:\.\d+)?")


def compute_snapshot_hash(pkg_without_hash: Dict[str, Any]) -> str:
    payload = {k: v for k, v in pkg_without_hash.items() if k != "snapshot_hash"}
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _infer_peripheral_meta(val: str, schema_opt: Any) -> Dict[str, str]:
    label = val
    kind = ""
    bus = ""
    if isinstance(schema_opt, dict):
        label = option_label(schema_opt) or val
        kind = str(schema_opt.get("kind") or "").lower()
        bus = str(schema_opt.get("bus") or "").lower()

    hay = f"{val} {label}".lower()
    if kind not in ("sensor", "actuator"):
        kind = "actuator" if any(w in hay for w in _ACTUATOR_WORDS) else "sensor"
    if bus not in ("gpio", "i2c", "pwm", "adc"):
        if any(w in hay for w in _I2C_WORDS):
            bus = "i2c"
        elif any(w in hay for w in _PWM_WORDS):
            bus = "pwm"
        elif any(w in hay for w in _ADC_WORDS):
            bus = "adc"
        else:
            bus = "gpio"
    return {"value": val, "label": label, "kind": kind, "bus": bus}


def _find_opt_meta_map(schema: Dict[str, Any]) -> Dict[str, Any]:
    mapping: Dict[str, Any] = {}
    for q in schema.get("questions") or []:
        if q.get("key") == "peripherals":
            for opt in q.get("options") or []:
                mapping[option_value(opt)] = opt
    return mapping


def _extract_thresholds(goal: str) -> Tuple[float, float]:
    nums = [float(x) for x in _NUM_RE.findall(goal or "")]
    if len(nums) >= 2:
        a, b = nums[0], nums[1]
        return (int(a) if a.is_integer() else a, int(b) if b.is_integer() else b)
    if len(nums) == 1:
        a = nums[0]
        return (int(a) if a.is_integer() else a, int(a - 2) if (a - 2).is_integer() else round(a - 2, 1))
    return 30, 28


def generate_flow_from_answers(
    schema: Dict[str, Any],
    answers: Dict[str, Any],
    pinmap: Dict[str, Any] | None = None,
) -> Tuple[str, str, Dict[str, Any]]:
    """Return (title, board, {nodes, edges}) deterministically without calling an LLM."""
    board = normalize_board(str(answers.get("board") or "ESP32-S3"))
    pm = pinmap or BUILTIN_PINMAPS.get(board) or ESP32_S3_PINMAP
    i2c_def = pm.get("i2c_default") or {"sda": 8, "scl": 9}
    rec_pool: List[int] = list(pm.get("recommended_gpios") or [4, 5, 6, 7, 15, 16, 17, 18])
    adc_pool: List[int] = list(pm.get("adc_gpios") or [1, 2, 3, 4])

    raw_peripherals = answers.get("peripherals")
    if isinstance(raw_peripherals, str):
        selected = [raw_peripherals]
    elif isinstance(raw_peripherals, list) and raw_peripherals:
        selected = [str(x) for x in raw_peripherals]
    else:
        selected = ["dht22", "relay"]

    opt_map = _find_opt_meta_map(schema)
    metas = [_infer_peripheral_meta(v, opt_map.get(v)) for v in selected]
    sensors = [m for m in metas if m["kind"] == "sensor"]
    actuators = [m for m in metas if m["kind"] == "actuator"]
    if not sensors:
        sensors = [{"value": "dht22", "label": "DHT22 温湿度（默认补充）", "kind": "sensor", "bus": "gpio"}]

    sensor_pin = parse_pin(answers.get("sensor_pin"))
    if sensor_pin is None:
        sensor_pin = 4
    actuator_pin = parse_pin(answers.get("actuator_pin"))
    if actuator_pin is None:
        actuator_pin = 5 if sensor_pin != 5 else 6
    interval_ms = int(answers.get("interval_ms") or 1000)
    goal = str(answers.get("control_goal") or "温度 > 30 开启排风扇，<= 28 关闭")
    error_policy = str(answers.get("error_policy") or "retry_3_then_safe_off")
    buzzer_freq = int(answers.get("buzzer_freq") or 2000)
    th_on, th_off = _extract_thresholds(goal)

    used_pins: set[int] = set()
    # Reserve I2C bus pins if any I2C sensor exists so auto-allocation never collides with SDA/SCL
    has_i2c = any(m["bus"] == "i2c" for m in metas)
    if has_i2c:
        used_pins.add(int(i2c_def["sda"]))
        used_pins.add(int(i2c_def["scl"]))

    def _alloc_free_pin(preferred: int | None, bus: str) -> Tuple[int, bool]:
        if preferred is not None and preferred not in used_pins:
            used_pins.add(preferred)
            return preferred, False
        pool = adc_pool if bus == "adc" else rec_pool
        for cand in pool:
            if cand not in used_pins:
                used_pins.add(cand)
                return cand, True
        for cand in rec_pool:
            if cand not in used_pins:
                used_pins.add(cand)
                return cand, True
        return 15, True

    nodes: List[Dict[str, Any]] = []
    edges: List[Dict[str, Any]] = []

    nodes.append(
        {
            "id": "n_init",
            "type": "init",
            "label": f"{board} 初始化与看门狗",
            "position": {"x": 60, "y": 190},
            "data": {"board": board, "watchdog": True},
        }
    )

    first_gpio_sensor_done = False
    sensor_ids: List[str] = []
    for i, s in enumerate(sensors):
        nid = f"n_sensor_{i}"
        sensor_ids.append(nid)
        y_pos = 50 + i * 195
        if s["bus"] == "i2c":
            node_data: Dict[str, Any] = {
                "board": board,
                "peripheral": s["label"],
                "bus": "i2c",
                "sda": int(i2c_def["sda"]),
                "scl": int(i2c_def["scl"]),
                "pin": None,
                "pin_auto": False,
                "interval": interval_ms,
                "on_error": error_policy,
            }
        else:
            pref = sensor_pin if not first_gpio_sensor_done else None
            first_gpio_sensor_done = True
            assigned, is_auto = _alloc_free_pin(pref, s["bus"])
            node_data = {
                "board": board,
                "peripheral": s["label"],
                "bus": s["bus"],
                "pin": assigned,
                "pin_auto": is_auto,
                "interval": interval_ms,
                "on_error": error_policy,
            }
        nodes.append(
            {
                "id": nid,
                "type": "sensor",
                "label": f"读取 {s['label']}",
                "position": {"x": 310, "y": y_pos},
                "data": node_data,
            }
        )
        edges.append({"id": f"e_init_{nid}", "source": "n_init", "target": nid, "label": "初始化完成"})

    nodes.append(
        {
            "id": "n_logic",
            "type": "logic",
            "label": "阈值控制判定",
            "position": {"x": 580, "y": 190},
            "data": {"board": board, "goal": goal, "threshold_on": th_on, "threshold_off": th_off},
        }
    )

    safe_pins: List[int] = []
    out_ids: List[str] = []
    if actuators:
        for j, a in enumerate(actuators):
            nid = f"n_act_{j}"
            out_ids.append(nid)
            pref = actuator_pin if j == 0 else None
            assigned, is_auto = _alloc_free_pin(pref, a["bus"])
            safe_pins.append(assigned)
            data: Dict[str, Any] = {
                "board": board,
                "peripheral": a["label"],
                "bus": a["bus"],
                "pin": assigned,
                "pin_auto": is_auto,
                "on_error": error_policy,
            }
            if a["bus"] == "pwm" or "buzzer" in a["value"].lower() or "蜂鸣" in a["label"]:
                data["freq"] = buzzer_freq
            nodes.append(
                {
                    "id": nid,
                    "type": "actuator",
                    "label": f"控制 {a['label']}",
                    "position": {"x": 860, "y": 50 + j * 195},
                    "data": data,
                }
            )
            edges.append({"id": f"e_logic_{nid}", "source": "n_logic", "target": nid, "label": "触发动作"})
    else:
        nid = "n_report"
        out_ids.append(nid)
        nodes.append(
            {
                "id": nid,
                "type": "output",
                "label": "串口状态上报",
                "position": {"x": 850, "y": 190},
                "data": {"board": board, "peripheral": "UART0 REPL 上报"},
            }
        )
        edges.append({"id": "e_logic_report", "source": "n_logic", "target": nid, "label": "上报读数"})

    nodes.append(
        {
            "id": "n_error",
            "type": "error_handler",
            "label": f"异常处理 ({error_policy})",
            "position": {"x": 580, "y": 430},
            "data": {"board": board, "on_error": error_policy, "safe_pins": safe_pins},
        }
    )

    for sid in sensor_ids:
        edges.append({"id": f"e_{sid}_logic", "source": sid, "target": "n_logic", "label": "采样正常"})
        edges.append({"id": f"e_{sid}_err", "source": sid, "target": "n_error", "label": "超时/校验失败"})
    edges.append({"id": "e_err_init", "source": "n_error", "target": "n_init", "label": "安全关断后重试"})

    title = f"{board} · {sensors[0]['label']}控制流"
    return title, board, {"nodes": nodes, "edges": edges}


def diff_flows(
    from_ver: int,
    to_ver: int,
    graph_from: Dict[str, Any],
    graph_to: Dict[str, Any],
) -> Dict[str, Any]:
    nf = {str(n["id"]): n for n in (graph_from.get("nodes") or [])}
    nt = {str(n["id"]): n for n in (graph_to.get("nodes") or [])}
    added_nodes = [f"{n['id']} ({n.get('label', '')})" for nid, n in nt.items() if nid not in nf]
    removed_nodes = [f"{n['id']} ({n.get('label', '')})" for nid, n in nf.items() if nid not in nt]
    modified_nodes: List[Dict[str, Any]] = []
    for nid, after in nt.items():
        if nid not in nf:
            continue
        before = nf[nid]
        changes: List[str] = []
        if before.get("label") != after.get("label"):
            changes.append(f"label: {before.get('label')} -> {after.get('label')}")
        if before.get("type") != after.get("type"):
            changes.append(f"type: {before.get('type')} -> {after.get('type')}")
        pb, pa = before.get("position") or {}, after.get("position") or {}
        if round(float(pb.get("x", 0))) != round(float(pa.get("x", 0))) or round(float(pb.get("y", 0))) != round(float(pa.get("y", 0))):
            changes.append(f"position: ({round(float(pb.get('x', 0)))},{round(float(pb.get('y', 0)))}) -> ({round(float(pa.get('x', 0)))},{round(float(pa.get('y', 0)))})")
        db_, da_ = before.get("data") or {}, after.get("data") or {}
        for k in sorted(set(db_.keys()) | set(da_.keys())):
            if db_.get(k) != da_.get(k):
                changes.append(f"{k}: {db_.get(k)} -> {da_.get(k)}")
        if changes:
            modified_nodes.append({"id": nid, "label": str(after.get("label") or nid), "changes": changes})

    ef = {(e.get("source"), e.get("target"), e.get("label", "")) for e in (graph_from.get("edges") or [])}
    et = {(e.get("source"), e.get("target"), e.get("label", "")) for e in (graph_to.get("edges") or [])}
    added_edges = [f"{s} -> {t} [{lb}]" for (s, t, lb) in sorted(et - ef)]
    removed_edges = [f"{s} -> {t} [{lb}]" for (s, t, lb) in sorted(ef - et)]

    return {
        "from_version": from_ver,
        "to_version": to_ver,
        "added_nodes": added_nodes,
        "removed_nodes": removed_nodes,
        "modified_nodes": modified_nodes,
        "added_edges": added_edges,
        "removed_edges": removed_edges,
    }
