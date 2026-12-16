"""数据规范化与纯函数模型转换（无文件 I/O）。"""

from __future__ import annotations

import re
import secrets
from datetime import datetime
from typing import Any

from .config import (
    DEFAULT_SETTINGS,
    VALID_BRANCH_STATUSES,
    VALID_REGR_CASE_STATUSES,
)


def now_iso() -> str:
    """返回本地时区的 ISO-8601 时间戳（精确到秒）。"""
    return datetime.now().astimezone().isoformat(timespec="seconds")


def make_id(prefix: str) -> str:
    ts = datetime.now().strftime("%Y%m%d%H%M%S")
    return f"{prefix}_{ts}_{secrets.token_hex(3)}"


def normalize_iso_timestamp(val: Any) -> str | None:
    """规范化用户手动修改的时间（支持 datetime-local 格式 YYYY-MM-DDTHH:MM 及 ISO-8601）。"""
    if val is None:
        return None
    s = str(val).strip()
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.astimezone()
        return dt.isoformat(timespec="seconds")
    except ValueError:
        return s


def deep_merge_settings(raw: dict[str, Any] | None) -> dict[str, Any]:
    """合并默认配置与已有配置，确保字段完整。"""
    raw = raw if isinstance(raw, dict) else {}
    issue_cfg = raw.get("issue_config") if isinstance(raw.get("issue_config"), dict) else {}
    ui_cfg = raw.get("ui") if isinstance(raw.get("ui"), dict) else {}

    domains_raw = raw.get("domains")
    if isinstance(domains_raw, list):
        domains = []
        for idx, d in enumerate(domains_raw, start=1):
            if not isinstance(d, dict):
                continue
            did = str(d.get("id") or make_id("dom")).strip()
            name = str(d.get("name") or "").strip()
            if not name:
                continue
            color = str(d.get("color") or "#3b82f6").strip()
            try:
                order_val = int(d.get("order"))
            except (TypeError, ValueError):
                order_val = idx
            domains.append({"id": did, "name": name, "color": color, "order": order_val})
        domains.sort(key=lambda x: (x["order"], x["name"]))
        for idx, d in enumerate(domains, start=1):
            d["order"] = idx
    else:
        domains = [dict(d) for d in DEFAULT_SETTINGS["domains"]]

    preset_raw = raw.get("preset_branches")
    if isinstance(preset_raw, list):
        seen_br: set[str] = set()
        preset_branches = []
        for b in preset_raw:
            bn = str(b).strip()
            if bn and bn not in seen_br:
                seen_br.add(bn)
                preset_branches.append(bn)
    else:
        preset_branches = list(DEFAULT_SETTINGS["preset_branches"])

    theme = str(ui_cfg.get("theme") or DEFAULT_SETTINGS["ui"]["theme"])
    if theme not in {"dark-soft", "light"}:
        theme = "dark-soft"

    group_by = str(ui_cfg.get("default_group_by") or DEFAULT_SETTINGS["ui"]["default_group_by"])
    if group_by not in {"domain", "status", "project"}:
        group_by = "domain"

    return {
        "issue_config": {
            "url_template": str(
                issue_cfg.get("url_template") or DEFAULT_SETTINGS["issue_config"]["url_template"]
            ).strip(),
            "default_project": str(
                issue_cfg.get("default_project") or DEFAULT_SETTINGS["issue_config"]["default_project"]
            ).strip().upper()
            or "DEMO",
        },
        "domains": domains,
        "preset_branches": preset_branches,
        "ui": {
            "theme": theme,
            "compact": ui_cfg.get("compact") is True,
            "default_group_by": group_by,
            "auto_done_on_all_branches_merged": bool(ui_cfg.get("auto_done_on_all_branches_merged", False)),
        },
    }


def normalize_issue_token(token: str, default_project: str) -> str | None:
    """将用户输入规范化为标准 Issue 单号（如 DEMO-123 / EXAMPLE-456）。"""
    s = token.strip()
    if not s:
        return None

    if "://" in s or "/issues/" in s:
        m = re.search(r"/issues/([A-Za-z][A-Za-z0-9_]*-\d+)", s)
        if m:
            proj, num = m.group(1).rsplit("-", 1)
            return f"{proj.upper()}-{num}"
        m = re.search(r"/project/([A-Za-z][A-Za-z0-9_]*)/issues/(\d+)", s)
        if m:
            return f"{m.group(1).upper()}-{m.group(2)}"
        m = re.search(r"([A-Za-z][A-Za-z0-9_]*-\d+)", s)
        if m:
            proj, num = m.group(1).rsplit("-", 1)
            return f"{proj.upper()}-{num}"
        m = re.search(r"/(\d+)(?:[/?#].*)?$", s)
        if m:
            return f"{default_project.upper()}-{m.group(1)}"

    if re.fullmatch(r"\d+", s):
        return f"{default_project.upper()}-{s}"

    m = re.fullmatch(r"([A-Za-z][A-Za-z0-9_]*)-(\d+)", s)
    if m:
        return f"{m.group(1).upper()}-{m.group(2)}"

    return s


def normalize_issues(raw_issues: Any, default_project: str) -> list[str]:
    tokens: list[str] = []
    if isinstance(raw_issues, str):
        tokens = [t for t in re.split(r"[\s,，;；]+", raw_issues) if t.strip()]
    elif isinstance(raw_issues, list):
        for item in raw_issues:
            if isinstance(item, str):
                tokens.extend([t for t in re.split(r"[\s,，;；]+", item) if t.strip()])
            elif item is not None:
                tokens.append(str(item))

    result: list[str] = []
    seen: set[str] = set()
    for tok in tokens:
        norm = normalize_issue_token(tok, default_project)
        if norm and norm not in seen:
            seen.add(norm)
            result.append(norm)
    return result


def normalize_branches(
    raw_branches: Any,
    existing_branches: list[dict[str, Any]] | None = None,
    ts: str | None = None,
) -> list[dict[str, Any]]:
    """规范化分支列表，自动维护 merged_at 时间戳与 regr_case 状态。"""
    now = ts or now_iso()
    existing_by_id = {b.get("id"): b for b in (existing_branches or []) if isinstance(b, dict)}
    existing_by_name = {b.get("name"): b for b in (existing_branches or []) if isinstance(b, dict)}

    if not isinstance(raw_branches, list):
        return []

    result: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in raw_branches:
        if isinstance(item, str):
            name = item.strip()
            if not name:
                continue
            item = {"name": name, "status": "pending"}
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue

        bid = str(item.get("id") or "").strip()
        prev = existing_by_id.get(bid) if bid else existing_by_name.get(name)
        if not bid or bid in seen_ids:
            bid = prev.get("id") if (prev and prev.get("id") not in seen_ids) else f"br_{secrets.token_hex(4)}"
        seen_ids.add(bid)

        status = str(item.get("status") or "pending").strip()
        if status not in VALID_BRANCH_STATUSES:
            status = "pending"

        prev_status = prev.get("status") if prev else None
        prev_merged_at = prev.get("merged_at") if prev else None

        if status == "merged":
            if "merged_at" in item and item["merged_at"]:
                merged_at = normalize_iso_timestamp(item["merged_at"])
            elif prev_status == "merged" and prev_merged_at:
                merged_at = prev_merged_at
            else:
                merged_at = now
        else:
            merged_at = None

        raw_rc = item.get("regr_case") if "regr_case" in item else (prev.get("regr_case") if prev else "na")
        regr_case = str(raw_rc or "na").strip()
        if regr_case not in VALID_REGR_CASE_STATUSES:
            regr_case = "na"

        result.append(
            {
                "id": bid,
                "name": name,
                "status": status,
                "merged_at": merged_at,
                "regr_case": regr_case,
            }
        )
    return result


def normalize_todos(raw_todos: Any) -> list[str]:
    """规范化任务快捷 todo 标签列表，去重保序。"""
    items: list[str] = []
    if isinstance(raw_todos, str):
        items = [t.strip() for t in re.split(r"[,，;；\n]+", raw_todos) if t.strip()]
    elif isinstance(raw_todos, list):
        for item in raw_todos:
            s = str(item or "").strip()
            if s:
                items.append(s)
    result: list[str] = []
    seen: set[str] = set()
    for s in items:
        if s not in seen:
            seen.add(s)
            result.append(s)
    return result


def completed_todos(todos: list[str], raw: Any) -> list[str]:
    """完成集合始终是现有待办的有序子集；删除后重新添加默认未完成。"""
    checked = set(normalize_todos(raw))
    return [item for item in todos if item in checked]


def normalize_attachments(raw_atts: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_atts, list):
        return []
    result = []
    for att in raw_atts:
        if not isinstance(att, dict):
            continue
        filename = str(att.get("filename") or "").strip()
        if not filename:
            continue
        path_val = str(att.get("path") or f"data/assets/{filename}").replace("\\", "/")
        result.append(
            {
                "id": str(att.get("id") or make_id("att")),
                "filename": filename,
                "path": path_val,
                "created_at": str(att.get("created_at") or now_iso()),
            }
        )
    return result
