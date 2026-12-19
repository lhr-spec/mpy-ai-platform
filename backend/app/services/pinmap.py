"""Real board pinmaps, GPIO parser, and pin precheck rules."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Dict, List, Optional, Tuple

_PIN_RE = re.compile(r"^(?:GPIO|GP|IO|P)?\s*(\d+)$", re.IGNORECASE)

ESP32_S3_PINMAP: Dict[str, Any] = {
    "board": "ESP32-S3",
    "model": "ESP32-S3-DevKitC-1",
    "valid_gpios": list(range(0, 22)) + list(range(26, 49)),  # GPIO22-25 do not exist on ESP32-S3
    "forbidden_gpios": {
        "19": "USB D- 原生调试接口占用",
        "20": "USB D+ 原生调试接口占用",
        "26": "内部 SPI Flash/PSRAM 占用，严禁使用",
        "27": "内部 SPI Flash/PSRAM 占用，严禁使用",
        "28": "内部 SPI Flash/PSRAM 占用，严禁使用",
        "29": "内部 SPI Flash/PSRAM 占用，严禁使用",
        "30": "内部 SPI Flash/PSRAM 占用，严禁使用",
        "31": "内部 SPI Flash/PSRAM 占用，严禁使用",
        "32": "内部 SPI Flash/PSRAM 占用，严禁使用",
    },
    "warning_gpios": {
        "0": "Strapping 启动配置引脚，外接强上下拉可能影响启动",
        "3": "Strapping 启动配置引脚，需注意上电电平",
        "33": "Octal PSRAM 模组(N8R8等)可能占用",
        "34": "Octal PSRAM 模组(N8R8等)可能占用",
        "35": "Octal PSRAM 模组(N8R8等)可能占用",
        "36": "Octal PSRAM 模组(N8R8等)可能占用",
        "37": "Octal PSRAM 模组(N8R8等)可能占用",
        "43": "UART0 TX REPL 串口占用，谨慎复用",
        "44": "UART0 RX REPL 串口占用，谨慎复用",
        "45": "Strapping VDD_SPI 电压选择引脚",
        "46": "Strapping 启动/ROM 日志引脚",
    },
    "adc_gpios": list(range(1, 11)),  # ADC1 (safe with Wi-Fi)
    "i2c_default": {"sda": 8, "scl": 9},
    "recommended_gpios": [4, 5, 6, 7, 15, 16, 17, 18, 38, 39, 40, 41, 42],
    "max_loop_ms": 60000,
}

RP2040_PINMAP: Dict[str, Any] = {
    "board": "RP2040",
    "model": "Raspberry Pi Pico",
    "valid_gpios": list(range(0, 29)),
    "forbidden_gpios": {
        "23": "SMPS 电源模式控制占用",
        "24": "VBUS 检测占用",
        "29": "VSYS 电压采样占用",
    },
    "warning_gpios": {
        "25": "板载 LED 占用，复用可能影响状态指示",
    },
    "adc_gpios": [26, 27, 28],
    "i2c_default": {"sda": 8, "scl": 9},
    "recommended_gpios": [2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15, 16],
    "max_loop_ms": 60000,
}

BUILTIN_PINMAPS: Dict[str, Dict[str, Any]] = {
    "ESP32-S3": ESP32_S3_PINMAP,
    "RP2040": RP2040_PINMAP,
}


def normalize_board(board: str) -> str:
    return (board or "").strip().upper()


def parse_pin(value: Any) -> Optional[int]:
    """Normalize GPIO4 / GP4 / IO4 / '4' / 4 -> int 4."""
    if value is None or value == "" or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    s = str(value).strip()
    if not s:
        return None
    m = _PIN_RE.match(s)
    if not m:
        return None
    return int(m.group(1))


def normalize_pinmap(raw: Dict[str, Any], board: str = "") -> Dict[str, Any]:
    """Ensure JSON dict keys for forbidden_gpios/warning_gpios are always expanded strings."""
    if not raw or not isinstance(raw, dict):
        return {}
    pm = dict(raw)
    if board and not pm.get("board"):
        pm["board"] = normalize_board(board)
    valid = pm.get("valid_gpios")
    if isinstance(valid, list):
        pm["valid_gpios"] = sorted({int(x) for x in valid if parse_pin(x) is not None})
    adc = pm.get("adc_gpios")
    if isinstance(adc, list):
        pm["adc_gpios"] = sorted({int(x) for x in adc if parse_pin(x) is not None})
    rec = pm.get("recommended_gpios")
    if isinstance(rec, list):
        pm["recommended_gpios"] = [int(x) for x in rec if parse_pin(x) is not None]
    for key in ("forbidden_gpios", "warning_gpios"):
        src = pm.get(key)
        expanded: Dict[str, str] = {}
        if isinstance(src, dict):
            for k, v in src.items():
                ks = str(k).strip()
                if ".." in ks or "-" in ks:
                    sep = ".." if ".." in ks else "-"
                    parts = ks.split(sep, 1)
                    if len(parts) == 2 and parts[0].strip().isdigit() and parts[1].strip().isdigit():
                        for p in range(int(parts[0]), int(parts[1]) + 1):
                            expanded[str(p)] = str(v)
                        continue
                pin_num = parse_pin(ks)
                if pin_num is not None:
                    expanded[str(pin_num)] = str(v)
                else:
                    expanded[ks] = str(v)
        elif isinstance(src, list):
            for item in src:
                pin_num = parse_pin(item)
                if pin_num is not None:
                    expanded[str(pin_num)] = "受限引脚"
        pm[key] = expanded
    pm.setdefault("max_loop_ms", 60000)
    return pm


def pinmap_checksum(pm: Dict[str, Any]) -> str:
    canonical = json.dumps(pm, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def diff_pinmaps(old_pm: Dict[str, Any], new_pm: Dict[str, Any]) -> str:
    """Return human-readable conflict summary when a fixed KB updates its pinmap."""
    if not old_pm or not new_pm:
        return ""
    diffs: List[str] = []
    old_valid = set(old_pm.get("valid_gpios") or [])
    new_valid = set(new_pm.get("valid_gpios") or [])
    removed_valid = sorted(old_valid - new_valid)
    added_valid = sorted(new_valid - old_valid)
    if removed_valid:
        diffs.append(f"移除可用引脚: {removed_valid[:8]}")
    if added_valid:
        diffs.append(f"新增可用引脚: {added_valid[:8]}")

    old_forb = set((old_pm.get("forbidden_gpios") or {}).keys())
    new_forb = set((new_pm.get("forbidden_gpios") or {}).keys())
    added_forb = sorted(new_forb - old_forb, key=lambda x: int(x) if x.isdigit() else 999)
    removed_forb = sorted(old_forb - new_forb, key=lambda x: int(x) if x.isdigit() else 999)
    if added_forb:
        diffs.append(f"新增禁用引脚: {added_forb[:8]}")
    if removed_forb:
        diffs.append(f"解除禁用引脚: {removed_forb[:8]}")

    old_i2c = old_pm.get("i2c_default")
    new_i2c = new_pm.get("i2c_default")
    if old_i2c and new_i2c and old_i2c != new_i2c:
        diffs.append(f"默认 I2C 变更: {old_i2c} -> {new_i2c}")

    return "；".join(diffs)


def precheck_flow_pins(
    nodes: List[Dict[str, Any]],
    constraints: Dict[str, Any],
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Validate flowchart nodes against board pinmap before confirmation."""
    errors: List[Dict[str, Any]] = []
    warnings: List[str] = []

    valid_gpios = set(int(x) for x in (constraints.get("valid_gpios") or []))
    forbidden = {str(k): str(v) for k, v in (constraints.get("forbidden_gpios") or {}).items()}
    warn_map = {str(k): str(v) for k, v in (constraints.get("warning_gpios") or {}).items()}
    adc_gpios = set(int(x) for x in (constraints.get("adc_gpios") or []))

    # pin_num -> list of (node_id, label, bus)
    used: Dict[int, List[Tuple[str, str, str]]] = {}

    def _check_single_pin(node_id: str, label: str, pin_raw: Any, bus: str, role: str) -> None:
        pin = parse_pin(pin_raw)
        if pin is None:
            if pin_raw not in (None, ""):
                errors.append({"node_id": node_id, "message": f"节点「{label}」引脚格式无效: {pin_raw}"})
            return
        if valid_gpios and pin not in valid_gpios:
            errors.append({"node_id": node_id, "message": f"节点「{label}」使用了不存在的引脚 GPIO{pin}"})
            return
        if str(pin) in forbidden:
            errors.append({"node_id": node_id, "message": f"节点「{label}」引脚 GPIO{pin} 禁用：{forbidden[str(pin)]}"})
            return
        if bus == "adc" and adc_gpios and pin not in adc_gpios:
            errors.append({"node_id": node_id, "message": f"节点「{label}」ADC 引脚 GPIO{pin} 不在安全 ADC1 集合 {sorted(adc_gpios)}"})
            return
        if str(pin) in warn_map:
            warnings.append(f"节点「{label}」引脚 GPIO{pin} 告警：{warn_map[str(pin)]}")
        used.setdefault(pin, []).append((node_id, label, bus if bus == "i2c" else role))

    for node in nodes:
        nid = str(node.get("id", ""))
        ntype = str(node.get("type", ""))
        label = str(node.get("label", nid))
        data = node.get("data") or {}
        if ntype in ("init", "logic", "error_handler", "output"):
            continue
        bus = str(data.get("bus") or "gpio").lower()
        if bus == "i2c":
            sda = data.get("sda")
            scl = data.get("scl")
            if sda is None and scl is None and data.get("pin") is not None:
                _check_single_pin(nid, label, data.get("pin"), "i2c", "i2c")
            else:
                _check_single_pin(nid, label, sda, "i2c", "i2c_sda")
                _check_single_pin(nid, label, scl, "i2c", "i2c_scl")
        else:
            if data.get("pin") is not None:
                _check_single_pin(nid, label, data.get("pin"), bus, ntype)

    # Check duplicate non-I2C pin conflicts
    for pin, owners in used.items():
        if len(owners) <= 1:
            continue
        non_i2c = [o for o in owners if o[2] != "i2c"]
        if len(owners) > 1 and len(non_i2c) >= 1:
            names = "、".join(f"「{o[1]}」" for o in owners)
            for o in owners:
                errors.append(
                    {
                        "node_id": o[0],
                        "message": f"引脚 GPIO{pin} 被多个节点重复占用：{names}",
                    }
                )
    return errors, warnings
