"""Static AST & pinout validator for generated MicroPython code (NEVER executes code)."""
from __future__ import annotations

import ast
import re
from typing import Any, Dict, List, Optional, Tuple

from .pinmap import parse_pin

_FENCE_RE = re.compile(r"```(?:python|py|micropython)?\s*\n(.*?)```", re.DOTALL | re.IGNORECASE)
_FORBIDDEN_IMPORTS = {"subprocess", "shutil", "ctypes", "multiprocessing", "urllib", "requests", "socket"}
_FORBIDDEN_CALLS = {"eval", "exec", "__import__"}


_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)


def strip_code_fences(raw: str) -> str:
    text = _THINK_RE.sub("", (raw or "")).strip()
    m = _FENCE_RE.search(text)
    if m:
        return m.group(1).strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if len(lines) >= 2 and lines[-1].strip().startswith("```"):
            return "\n".join(lines[1:-1]).strip()
        if len(lines) >= 2:
            return "\n".join(lines[1:]).strip()
    return text


def _call_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return f"{_call_name(node.value)}.{node.attr}"
    return ""


def _resolve_pin_expr(node: ast.AST, env: Dict[str, Any]) -> Optional[int]:
    if isinstance(node, ast.Constant):
        return parse_pin(node.value)
    if isinstance(node, ast.Name) and node.id in env:
        return parse_pin(env[node.id])
    if isinstance(node, ast.Call):
        cname = _call_name(node.func)
        if cname.endswith("Pin") or cname == "Pin":
            if node.args:
                return _resolve_pin_expr(node.args[0], env)
            for kw in node.keywords:
                if kw.arg == "id":
                    return _resolve_pin_expr(kw.value, env)
    return None


def validate_micropython(
    code: str,
    constraints: Dict[str, Any],
    frozen_nodes: List[Dict[str, Any]],
) -> Dict[str, Any]:
    errors: List[str] = []
    warnings: List[str] = []
    syntax_ok = True
    pin_ok = True
    pins_used: List[Dict[str, Any]] = []

    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        return {
            "syntax_ok": False,
            "pin_ok": False,
            "errors": [f"语法错误 (第 {exc.lineno} 行): {exc.msg}"],
            "warnings": [],
            "pins_used": [],
        }

    # Check forbidden imports
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root in _FORBIDDEN_IMPORTS:
                    syntax_ok = False
                    errors.append(f"禁止导入宿主/高危模块: {alias.name}")
        elif isinstance(node, ast.ImportFrom) and node.module:
            root = node.module.split(".")[0]
            if root in _FORBIDDEN_IMPORTS:
                syntax_ok = False
                errors.append(f"禁止从宿主/高危模块导入: {node.module}")

    # Build simple constant symbol table (top-level & function body)
    env: Dict[str, Any] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            if isinstance(node.value, ast.Constant) and isinstance(node.value.value, (int, str)):
                env[node.targets[0].id] = node.value.value
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
            if isinstance(node.value, ast.Constant) and isinstance(node.value.value, (int, str)):
                env[node.target.id] = node.value.value

    # Track calls and pin usage
    usage_by_pin: Dict[int, List[str]] = {}
    i2c_pins: set[int] = set()
    adc_used_pins: set[int] = set()
    seen_pin_call_ids: set[int] = set()

    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        cname = _call_name(node.func)
        short = cname.split(".")[-1]

        if short in _FORBIDDEN_CALLS or cname in ("os.system", "os.popen"):
            syntax_ok = False
            errors.append(f"禁止调用高危函数: {cname}")
            continue

        if short == "open":
            mode = "r"
            if len(node.args) >= 2 and isinstance(node.args[1], ast.Constant) and isinstance(node.args[1].value, str):
                mode = node.args[1].value
            for kw in node.keywords:
                if kw.arg == "mode" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                    mode = kw.value.value
            if any(flag in mode for flag in ("w", "a", "x", "+")):
                syntax_ok = False
                errors.append("禁止使用 open() 以写入模式操作文件路径")
            continue

        if short in ("I2C", "SoftI2C"):
            for kw in node.keywords:
                if kw.arg in ("scl", "sda"):
                    p = _resolve_pin_expr(kw.value, env)
                    if p is not None:
                        i2c_pins.add(p)
                        usage_by_pin.setdefault(p, []).append(f"I2C.{kw.arg}")
                        pins_used.append({"pin": p, "usage": f"I2C.{kw.arg}"})
                    if isinstance(kw.value, ast.Call):
                        seen_pin_call_ids.add(id(kw.value))
            continue

        if short == "ADC" and node.args:
            p = _resolve_pin_expr(node.args[0], env)
            if p is not None:
                adc_used_pins.add(p)
                usage_by_pin.setdefault(p, []).append("ADC")
                pins_used.append({"pin": p, "usage": "ADC"})
            if isinstance(node.args[0], ast.Call):
                seen_pin_call_ids.add(id(node.args[0]))
            continue

        if short == "PWM" and node.args:
            p = _resolve_pin_expr(node.args[0], env)
            if p is not None:
                usage_by_pin.setdefault(p, []).append("PWM")
                pins_used.append({"pin": p, "usage": "PWM"})
            if isinstance(node.args[0], ast.Call):
                seen_pin_call_ids.add(id(node.args[0]))
            continue

        if short in ("DHT22", "DHT11") and node.args:
            p = _resolve_pin_expr(node.args[0], env)
            if p is not None:
                usage_by_pin.setdefault(p, []).append(short)
                pins_used.append({"pin": p, "usage": short})
            if isinstance(node.args[0], ast.Call):
                seen_pin_call_ids.add(id(node.args[0]))
            continue

        if short == "Pin" and id(node) not in seen_pin_call_ids:
            p = _resolve_pin_expr(node, env)
            if p is not None:
                mode_hint = "Pin"
                if len(node.args) >= 2:
                    m_name = _call_name(node.args[1]).split(".")[-1]
                    if m_name in ("IN", "OUT", "OPEN_DRAIN"):
                        mode_hint = f"Pin.{m_name}"
                usage_by_pin.setdefault(p, []).append(mode_hint)
                pins_used.append({"pin": p, "usage": mode_hint})

    valid_gpios = set(int(x) for x in (constraints.get("valid_gpios") or []))
    forbidden = {str(k): str(v) for k, v in (constraints.get("forbidden_gpios") or {}).items()}
    warn_map = {str(k): str(v) for k, v in (constraints.get("warning_gpios") or {}).items()}
    adc_gpios = set(int(x) for x in (constraints.get("adc_gpios") or []))

    for pin, usages in sorted(usage_by_pin.items()):
        if valid_gpios and pin not in valid_gpios:
            pin_ok = False
            errors.append(f"非法引脚 GPIO{pin}：当前板卡不存在该引脚")
        elif str(pin) in forbidden:
            pin_ok = False
            errors.append(f"禁用引脚 GPIO{pin}：{forbidden[str(pin)]}")
        elif str(pin) in warn_map:
            warnings.append(f"引脚告警 GPIO{pin}：{warn_map[str(pin)]}")

        if pin in adc_used_pins and adc_gpios and pin not in adc_gpios:
            pin_ok = False
            errors.append(f"ADC 引脚不安全 GPIO{pin}：不在板卡推荐 ADC 引脚 {sorted(adc_gpios)} 内")

        if pin not in i2c_pins and len(usages) > 1:
            unique_modes = set(usages)
            if len(unique_modes) > 1:
                pin_ok = False
                errors.append(f"引脚冲突 GPIO{pin} 被不同用途重复初始化：{', '.join(sorted(unique_modes))}")

    # Cross-check against frozen包 nodes (warning only so real LLM function-parameter patterns don't block demo)
    frozen_pins: set[int] = set()
    for n in frozen_nodes or []:
        d = n.get("data") or {}
        if d.get("pin") is not None:
            p = parse_pin(d.get("pin"))
            if p is not None:
                frozen_pins.add(p)
        for k in ("sda", "scl"):
            if d.get(k) is not None:
                p = parse_pin(d.get(k))
                if p is not None:
                    frozen_pins.add(p)

    detected_pins = set(usage_by_pin.keys())
    for fp in sorted(frozen_pins - detected_pins):
        warnings.append(f"冻结包声明的 GPIO{fp} 未在 AST 直接检测到（可能经函数参数传递）")
    for dp in sorted(detected_pins - frozen_pins):
        if frozen_pins:
            warnings.append(f"代码中检测到未在冻结包声明的引脚 GPIO{dp}")

    # Deduplicate pins_used preserving order
    dedup: List[Dict[str, Any]] = []
    seen_pairs: set[Tuple[int, str]] = set()
    for item in pins_used:
        key = (int(item["pin"]), str(item["usage"]))
        if key not in seen_pairs:
            seen_pairs.add(key)
            dedup.append(item)

    return {
        "syntax_ok": syntax_ok,
        "pin_ok": pin_ok,
        "errors": errors,
        "warnings": warnings,
        "pins_used": dedup,
    }
