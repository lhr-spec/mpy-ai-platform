"""Questionnaire template YAML/JSON parsing, 2-tier validation, answer filtering, and diffing."""
from __future__ import annotations

import json
from typing import Any, Dict, List, Optional, Tuple

import yaml

from .pinmap import parse_pin

VALID_TYPES = {"single_select", "multi_select", "text", "number"}
VALID_OPS = {"equals", "not_equals", "contains"}
CORE_KEYS = ["board", "peripherals", "sensor_pin", "control_goal", "error_policy"]


def parse_template_bytes(raw: bytes, filename: str) -> Tuple[Dict[str, Any], str]:
    ext = (filename.rsplit(".", 1)[-1] if "." in filename else "").lower()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ValueError("模板文件必须为 UTF-8 编码")

    if ext in ("yaml", "yml"):
        fmt = "yaml"
        data = yaml.safe_load(text)
    elif ext == "json":
        fmt = "json"
        data = json.loads(text)
    else:
        raise ValueError("仅支持 .json / .yaml / .yml 模板文件")

    if not isinstance(data, dict):
        raise ValueError("模板根节点必须为对象 (JSON Object / YAML Mapping)")
    return data, fmt


def option_value(opt: Any) -> str:
    if isinstance(opt, dict):
        return str(opt.get("value", opt.get("label", ""))).strip()
    return str(opt).strip()


def option_label(opt: Any) -> str:
    if isinstance(opt, dict):
        return str(opt.get("label", opt.get("value", ""))).strip()
    return str(opt).strip()


def validate_schema(schema: Any) -> Tuple[List[Dict[str, str]], List[str]]:
    """Return (errors, warnings). Errors reject upload with 422; warnings allow rendering."""
    errors: List[Dict[str, str]] = []
    warnings: List[str] = []

    if not isinstance(schema, dict):
        return [{"path": "$", "message": "模板根节点必须是对象"}], []

    title = schema.get("title")
    if not isinstance(title, str) or not title.strip():
        errors.append({"path": "title", "message": "缺少非空 title 字段"})

    questions = schema.get("questions")
    if not isinstance(questions, list):
        errors.append({"path": "questions", "message": "questions 必须是数组"})
        return errors, warnings

    if len(questions) < 5:
        errors.append({"path": "questions", "message": f"题目数量必须 ≥ 5（当前 {len(questions)} 题）"})

    seen_ids: set[str] = set()
    seen_keys: set[str] = set()
    all_keys: set[str] = set()
    for q in questions:
        if isinstance(q, dict) and isinstance(q.get("key"), str) and q["key"].strip():
            all_keys.add(q["key"].strip())

    for idx, q in enumerate(questions):
        p = f"questions[{idx}]"
        if not isinstance(q, dict):
            errors.append({"path": p, "message": "题目定义必须是对象"})
            continue

        qid = str(q.get("id") or "").strip()
        qkey = str(q.get("key") or "").strip()
        qlabel = str(q.get("label") or "").strip()
        qtype = str(q.get("type") or "").strip()

        if not qid:
            errors.append({"path": f"{p}.id", "message": "缺少题目 id"})
        elif qid in seen_ids:
            errors.append({"path": f"{p}.id", "message": f"题目 id 重复: {qid}"})
        else:
            seen_ids.add(qid)

        if not qkey:
            errors.append({"path": f"{p}.key", "message": "缺少题目语义 key"})
        elif qkey in seen_keys:
            errors.append({"path": f"{p}.key", "message": f"题目 key 重复: {qkey}"})
        else:
            seen_keys.add(qkey)

        if not qlabel:
            errors.append({"path": f"{p}.label", "message": "缺少题干 label"})

        if qtype not in VALID_TYPES:
            errors.append(
                {
                    "path": f"{p}.type",
                    "message": f"不支持的题型 '{qtype}'，仅允许 single_select/multi_select/text/number",
                }
            )

        opts = q.get("options")
        if qtype in ("single_select", "multi_select"):
            if not isinstance(opts, list) or len(opts) == 0:
                errors.append({"path": f"{p}.options", "message": "单选/多选题必须提供非空 options 数组"})
            else:
                vals: set[str] = set()
                has_string_peripheral = False
                for o_idx, opt in enumerate(opts):
                    val = option_value(opt)
                    if not val:
                        errors.append({"path": f"{p}.options[{o_idx}]", "message": "选项 value 不能为空"})
                    elif val in vals:
                        errors.append({"path": f"{p}.options[{o_idx}]", "message": f"选项值重复: {val}"})
                    else:
                        vals.add(val)
                    if qkey == "peripherals" and isinstance(opt, str):
                        has_string_peripheral = True
                if has_string_peripheral:
                    warnings.append(f"题目 {qkey} 的选项为纯字符串，流程生成器将按关键词推断传感器/执行器与总线类型")

        if qtype == "number":
            min_v = q.get("min")
            max_v = q.get("max")
            default_v = q.get("default")
            if min_v is not None and not isinstance(min_v, (int, float)):
                errors.append({"path": f"{p}.min", "message": "min 必须为数字"})
            if max_v is not None and not isinstance(max_v, (int, float)):
                errors.append({"path": f"{p}.max", "message": "max 必须为数字"})
            if isinstance(min_v, (int, float)) and isinstance(max_v, (int, float)) and min_v > max_v:
                errors.append({"path": f"{p}.min", "message": "min 不能大于 max"})
            if default_v is not None:
                if not isinstance(default_v, (int, float)) or isinstance(default_v, bool):
                    errors.append({"path": f"{p}.default", "message": "number 题型 default 必须是数字"})
                else:
                    if isinstance(min_v, (int, float)) and default_v < min_v:
                        errors.append({"path": f"{p}.default", "message": f"default ({default_v}) 小于 min ({min_v})"})
                    if isinstance(max_v, (int, float)) and default_v > max_v:
                        errors.append({"path": f"{p}.default", "message": f"default ({default_v}) 大于 max ({max_v})"})

        vw = q.get("visible_when")
        if vw is not None:
            if not isinstance(vw, dict):
                errors.append({"path": f"{p}.visible_when", "message": "visible_when 必须是对象"})
            else:
                ref_key = str(vw.get("key") or "").strip()
                op = str(vw.get("op") or "").strip()
                if not ref_key:
                    errors.append({"path": f"{p}.visible_when.key", "message": "visible_when 缺少引用 key"})
                elif ref_key == qkey:
                    errors.append({"path": f"{p}.visible_when.key", "message": f"visible_when 不能自引用 '{qkey}'"})
                elif ref_key not in all_keys:
                    errors.append({"path": f"{p}.visible_when.key", "message": f"visible_when 引用了不存在的 key: '{ref_key}'"})
                if op not in VALID_OPS:
                    errors.append({"path": f"{p}.visible_when.op", "message": f"visible_when.op 非法 '{op}'，仅允许 equals/not_equals/contains"})

    missing_core = [k for k in CORE_KEYS if k not in seen_keys]
    if missing_core:
        warnings.append(f"缺少核心语义 key：{', '.join(missing_core)}，流程图生成将使用默认值并提示补充")

    return errors, warnings


def eval_visible_when(vw: Optional[Dict[str, Any]], answers: Dict[str, Any]) -> bool:
    if not vw:
        return True
    ref_key = str(vw.get("key") or "")
    op = str(vw.get("op") or "")
    target = vw.get("value")
    actual = answers.get(ref_key)
    if op == "equals":
        return str(actual) == str(target) if actual is not None else False
    if op == "not_equals":
        return str(actual) != str(target)
    if op == "contains":
        if isinstance(actual, list):
            return any(str(x) == str(target) for x in actual)
        if isinstance(actual, str):
            return str(target) in actual
        return False
    return True


def validate_and_clean_answers(
    schema: Dict[str, Any],
    raw_answers: Dict[str, Any],
) -> Tuple[Dict[str, Any], List[Dict[str, str]]]:
    """Evaluate visible_when, drop hidden answers (falling back to default), validate visible fields."""
    errors: List[Dict[str, str]] = []
    cleaned: Dict[str, Any] = {}
    questions: List[Dict[str, Any]] = list(schema.get("questions") or [])

    # Pass 1: copy raw answers for condition evaluation
    eval_ctx = dict(raw_answers or {})

    for q in questions:
        qkey = str(q.get("key") or "")
        qlabel = str(q.get("label") or qkey)
        qtype = str(q.get("type") or "")
        required = bool(q.get("required", False))
        visible = eval_visible_when(q.get("visible_when"), eval_ctx)

        if not visible:
            # Drop hidden answers; keep default if provided so downstream flow params stay consistent
            if "default" in q and q["default"] is not None:
                cleaned[qkey] = q["default"]
            continue

        val = raw_answers.get(qkey)
        if val is None or val == "" or (isinstance(val, list) and len(val) == 0):
            if "default" in q and q["default"] is not None and not required:
                val = q["default"]
            elif required:
                errors.append({"path": qkey, "message": f"「{qlabel}」为必填项"})
                continue
            else:
                continue

        if qtype == "single_select":
            allowed = {option_value(o) for o in (q.get("options") or [])}
            sv = str(val).strip()
            if allowed and sv not in allowed:
                errors.append({"path": qkey, "message": f"「{qlabel}」选项无效: {sv}"})
                continue
            cleaned[qkey] = sv
        elif qtype == "multi_select":
            if not isinstance(val, list):
                errors.append({"path": qkey, "message": f"「{qlabel}」必须为数组"})
                continue
            allowed = {option_value(o) for o in (q.get("options") or [])}
            arr = [str(x).strip() for x in val if str(x).strip()]
            bad = [x for x in arr if allowed and x not in allowed]
            if bad:
                errors.append({"path": qkey, "message": f"「{qlabel}」包含无效选项: {', '.join(bad)}"})
                continue
            cleaned[qkey] = arr
        elif qtype == "number":
            try:
                num = float(val)
                if num.is_integer():
                    num = int(num)
            except (TypeError, ValueError):
                errors.append({"path": qkey, "message": f"「{qlabel}」必须为数字"})
                continue
            if q.get("min") is not None and num < q["min"]:
                errors.append({"path": qkey, "message": f"「{qlabel}」不能小于 {q['min']}"})
                continue
            if q.get("max") is not None and num > q["max"]:
                errors.append({"path": qkey, "message": f"「{qlabel}」不能大于 {q['max']}"})
                continue
            cleaned[qkey] = num
        else:
            sv = str(val).strip()
            if qkey in ("sensor_pin", "actuator_pin"):
                p = parse_pin(sv)
                if p is None:
                    errors.append({"path": qkey, "message": f"「{qlabel}」引脚格式非法: {sv}（示例: GPIO4 / 4）"})
                    continue
                cleaned[qkey] = f"GPIO{p}"
            else:
                cleaned[qkey] = sv

    return cleaned, errors


def diff_questionnaires(
    from_rev: int,
    to_rev: int,
    schema_from: Dict[str, Any],
    schema_to: Dict[str, Any],
) -> Dict[str, Any]:
    q_from = {str(q.get("key")): q for q in (schema_from.get("questions") or [])}
    q_to = {str(q.get("key")): q for q in (schema_to.get("questions") or [])}
    added = [q for k, q in q_to.items() if k not in q_from]
    removed = [q for k, q in q_from.items() if k not in q_to]
    modified: List[Dict[str, Any]] = []
    order_from = list(q_from.keys())
    order_to = list(q_to.keys())
    for k, after in q_to.items():
        if k not in q_from:
            continue
        before = q_from[k]
        changes: List[str] = []
        for field in ("label", "type", "required", "default", "min", "max"):
            if before.get(field) != after.get(field):
                changes.append(f"{field}: {before.get(field)} -> {after.get(field)}")
        if before.get("options") != after.get("options"):
            changes.append("options 已变更")
        if before.get("visible_when") != after.get("visible_when"):
            changes.append("visible_when 条件已变更")
        if order_from.index(k) != order_to.index(k):
            changes.append(f"顺序: #{order_from.index(k) + 1} -> #{order_to.index(k) + 1}")
        if changes:
            modified.append({"key": k, "changes": changes, "before": before, "after": after})
    return {
        "from_rev": from_rev,
        "to_rev": to_rev,
        "added": added,
        "removed": removed,
        "modified": modified,
    }
