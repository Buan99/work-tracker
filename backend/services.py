"""核心业务逻辑层（与 HTTP 传输解耦）。"""

from __future__ import annotations

import base64
import json
import re
import secrets
from datetime import datetime, timedelta
from http import HTTPStatus
from typing import Any

from .config import (
    ALLOWED_IMAGE_EXTS,
    ASSETS_DIR,
    VALID_BUCKETS,
    VALID_STATUSES,
)
from .models import (
    completed_todos,
    make_id,
    normalize_attachments,
    normalize_branches,
    normalize_iso_timestamp,
    normalize_issues,
    normalize_todos,
    now_iso,
)
from .storage import (
    DATA_LOCK,
    atomic_write_bytes,
    load_settings,
    load_tasks,
    load_trash,
    save_trash,
    remove_unreferenced_asset_files,
    save_settings,
    save_tasks,
)


class ServiceError(Exception):
    """带 HTTP 状态码的业务异常。"""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = int(status)
        self.message = message


def get_bootstrap_data() -> dict[str, Any]:
    with DATA_LOCK:
        settings = load_settings()
        tasks = load_tasks()
    return {
        "settings": settings,
        "tasks": tasks,
        "server_time": now_iso(),
    }


def create_task(payload: dict[str, Any]) -> dict[str, Any]:
    title = str(payload.get("title") or "").strip()
    if not title:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "任务标题不能为空")

    with DATA_LOCK:
        settings = load_settings()
        tasks = load_tasks()
        default_proj = settings["issue_config"]["default_project"]
        valid_domain_ids = {d["id"] for d in settings["domains"]}
        valid_task_ids = {t["id"] for t in tasks}

        ts = now_iso()
        parent_id = payload.get("parent_id")
        if parent_id is not None:
            parent_id = str(parent_id).strip() or None
            if parent_id and parent_id not in valid_task_ids:
                raise ServiceError(HTTPStatus.BAD_REQUEST, f"父任务不存在: {parent_id}")

        is_project = bool(payload.get("is_project", False))
        if parent_id:
            is_project = False

        domain_id = payload.get("domain_id")
        if domain_id is not None:
            domain_id = str(domain_id).strip() or None
            if domain_id and domain_id not in valid_domain_ids:
                domain_id = None

        bucket = str(payload.get("bucket") or "active").strip()
        if bucket not in VALID_BUCKETS:
            bucket = "active"

        status = str(payload.get("status") or "todo").strip()
        if status not in VALID_STATUSES:
            status = "todo"

        issues = normalize_issues(payload.get("issues", []), default_proj)
        inherit_parent_issues = payload.get("inherit_parent_issues", True)
        if parent_id and inherit_parent_issues:
            parent_task = next((t for t in tasks if t.get("id") == parent_id), None)
            if parent_task and parent_task.get("issues"):
                merged_issues: list[str] = []
                seen_iss: set[str] = set()
                for iss in list(parent_task.get("issues", [])) + issues:
                    if iss and iss not in seen_iss:
                        seen_iss.add(iss)
                        merged_issues.append(iss)
                issues = merged_issues

        branches = normalize_branches(payload.get("branches", []), None, ts)

        completed_at = payload.get("completed_at")
        if status == "done":
            completed_at = normalize_iso_timestamp(completed_at) if completed_at else ts
        else:
            completed_at = None

        followup_date = payload.get("followup_date")
        if followup_date is not None:
            followup_date = str(followup_date).strip() or None

        created_at = normalize_iso_timestamp(payload.get("created_at")) or ts

        todos = normalize_todos(payload.get("todos", payload.get("todo", [])))
        new_task: dict[str, Any] = {
            "id": make_id("t"),
            "parent_id": parent_id,
            "is_project": is_project,
            "title": title,
            "domain_id": domain_id,
            "issues": issues,
            "bucket": bucket,
            "status": status,
            "blocked_reason": str(payload.get("blocked_reason") or "").strip(),
            "followup_date": followup_date,
            "branches": branches,
            "todos": todos,
            "completed_todos": completed_todos(todos, payload.get("completed_todos")),
            "pinned": payload.get("pinned") is True,
            "notes": str(payload.get("notes") or ""),
            "attachments": normalize_attachments(payload.get("attachments", [])),
            "created_at": created_at,
            "updated_at": ts,
            "completed_at": completed_at,
        }

        tasks.append(new_task)
        save_tasks(tasks)

    return {"task": new_task, "tasks": tasks}


def update_task(task_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    with DATA_LOCK:
        settings = load_settings()
        tasks = load_tasks()
        task = next((t for t in tasks if t.get("id") == task_id), None)
        if not task:
            raise ServiceError(HTTPStatus.NOT_FOUND, f"任务不存在: {task_id}")

        default_proj = settings["issue_config"]["default_project"]
        valid_domain_ids = {d["id"] for d in settings["domains"]}
        valid_task_ids = {t["id"] for t in tasks}
        ts = now_iso()

        if "title" in payload:
            title = str(payload["title"] or "").strip()
            if not title:
                raise ServiceError(HTTPStatus.BAD_REQUEST, "任务标题不能为空")
            task["title"] = title

        if "parent_id" in payload:
            pid = payload["parent_id"]
            pid = str(pid).strip() if pid else None
            if pid == task_id:
                raise ServiceError(HTTPStatus.BAD_REQUEST, "任务不能将自己设为父任务")
            if pid and pid not in valid_task_ids:
                raise ServiceError(HTTPStatus.BAD_REQUEST, f"父任务不存在: {pid}")
            if pid:
                by_id = {t["id"]: t for t in tasks}
                cur = pid
                visited = {task_id}
                while cur:
                    if cur in visited:
                        raise ServiceError(HTTPStatus.BAD_REQUEST, "不能将子孙任务设为父任务（会形成循环引用）")
                    visited.add(cur)
                    cur = by_id.get(cur, {}).get("parent_id")
            task["parent_id"] = pid
            if pid:
                task["is_project"] = False

        if "is_project" in payload:
            is_proj = bool(payload["is_project"])
            if is_proj and task.get("parent_id"):
                task["parent_id"] = None
            task["is_project"] = is_proj

        if "domain_id" in payload:
            did = payload["domain_id"]
            did = str(did).strip() if did else None
            if did and did not in valid_domain_ids:
                did = None
            task["domain_id"] = did

        if "issues" in payload:
            task["issues"] = normalize_issues(payload["issues"], default_proj)

        if "bucket" in payload:
            bucket = str(payload["bucket"] or "").strip()
            if bucket in VALID_BUCKETS:
                task["bucket"] = bucket

        if "blocked_reason" in payload:
            task["blocked_reason"] = str(payload["blocked_reason"] or "").strip()

        if "followup_date" in payload:
            fd = payload["followup_date"]
            task["followup_date"] = str(fd).strip() if fd else None

        if "todos" in payload or "todo" in payload:
            raw_td = payload["todos"] if "todos" in payload else payload["todo"]
            task["todos"] = normalize_todos(raw_td)

        if "pinned" in payload:
            task["pinned"] = payload["pinned"] is True
        if any(k in payload for k in ("todos", "todo", "completed_todos")):
            task["completed_todos"] = completed_todos(
                task.get("todos", []), payload.get("completed_todos", task.get("completed_todos"))
            )

        if "notes" in payload:
            task["notes"] = str(payload["notes"] or "")

        branches_updated = False
        if "branches" in payload:
            task["branches"] = normalize_branches(payload["branches"], task.get("branches", []), ts)
            branches_updated = True

        if "created_at" in payload and payload["created_at"]:
            norm_created = normalize_iso_timestamp(payload["created_at"])
            if norm_created:
                task["created_at"] = norm_created

        explicit_status = "status" in payload
        if explicit_status:
            new_status = str(payload["status"] or "").strip()
            if new_status in VALID_STATUSES:
                prev_status = task.get("status")
                task["status"] = new_status
                if new_status == "done":
                    if "completed_at" in payload and payload["completed_at"]:
                        task["completed_at"] = normalize_iso_timestamp(payload["completed_at"])
                    elif prev_status != "done" or not task.get("completed_at"):
                        task["completed_at"] = ts
                else:
                    task["completed_at"] = None
        elif "completed_at" in payload:
            task["completed_at"] = normalize_iso_timestamp(payload["completed_at"]) if payload["completed_at"] else None

        all_branches_merged = (
            bool(task.get("branches"))
            and all(b.get("status") == "merged" for b in task["branches"])
        )
        auto_completed = False
        if (
            branches_updated
            and not explicit_status
            and all_branches_merged
            and task.get("status") != "done"
            and settings.get("ui", {}).get("auto_done_on_all_branches_merged", False)
        ):
            task["status"] = "done"
            task["completed_at"] = ts
            auto_completed = True

        task["updated_at"] = ts
        save_tasks(tasks)

    return {
        "task": task,
        "tasks": tasks,
        "all_branches_merged": all_branches_merged,
        "auto_completed": auto_completed,
    }


def delete_task(task_id: str, children_action: str = "detach") -> dict[str, Any]:
    action = children_action if children_action in {"delete", "detach"} else "detach"

    with DATA_LOCK:
        tasks = load_tasks()
        target = next((t for t in tasks if t.get("id") == task_id), None)
        if not target:
            raise ServiceError(HTTPStatus.NOT_FOUND, f"任务不存在: {task_id}")

        ids_to_delete = {task_id}
        if action == "delete":
            children: dict[str, list[str]] = {}
            for task in tasks:
                children.setdefault(task.get("parent_id"), []).append(task["id"])
            pending = [task_id]
            while pending:
                for child in children.get(pending.pop(), []):
                    if child not in ids_to_delete:
                        ids_to_delete.add(child)
                        pending.append(child)

        deleted_at = now_iso()
        entry = {
            "id": make_id("trash"), "root_id": task_id, "deleted_at": deleted_at,
            "expires_at": (datetime.fromisoformat(deleted_at) + timedelta(days=30)).isoformat(),
            "tasks": [], "positions": [], "detached": [],
        }
        remaining = []
        for index, task in enumerate(tasks):
            if task["id"] in ids_to_delete:
                entry["tasks"].append(task)
                entry["positions"].append(index)
                continue
            if task.get("parent_id") == task_id:
                entry["detached"].append(task["id"])
                task["parent_id"] = target.get("parent_id")
                task["updated_at"] = deleted_at
            remaining.append(task)
        save_trash([entry, *load_trash()], remaining)
        return {"deleted_ids": sorted(ids_to_delete), "children_action": action,
                "trash_id": entry["id"], "tasks": remaining}


def _purge_entries(entries: list[dict], removed: list[dict]) -> None:
    removed_ids = {entry["id"] for entry in removed}
    files = {att["filename"] for entry in removed for task in entry["tasks"]
             for att in task.get("attachments", []) if att.get("filename")}
    tasks = load_tasks()
    save_trash([entry for entry in entries if entry["id"] not in removed_ids])
    remove_unreferenced_asset_files(files, tasks)


def expire_trash() -> list[dict]:
    with DATA_LOCK:
        entries = load_trash()
        now = datetime.fromisoformat(now_iso())
        expired = [entry for entry in entries if datetime.fromisoformat(entry["expires_at"]) <= now]
        if expired:
            _purge_entries(entries, expired)
            return load_trash()
        return entries


def list_trash() -> list[dict]:
    result = []
    for entry in expire_trash():
        tasks = entry["tasks"]
        root = next(task for task in tasks if task["id"] == entry["root_id"])
        result.append({
            "id": entry["id"], "title": root["title"], "deleted_at": entry["deleted_at"],
            "expires_at": entry["expires_at"], "count": len(tasks),
            "images": sum(len(task.get("attachments", [])) for task in tasks),
        })
    return result


def change_trash(entry_id: str, *, purge: bool = False) -> dict:
    with DATA_LOCK:
        entries = expire_trash()
        entry = next((item for item in entries if item["id"] == entry_id), None)
        if not entry:
            raise ServiceError(HTTPStatus.NOT_FOUND, "记录已过期或已处理，请刷新回收站")
        if purge:
            _purge_entries(entries, [entry])
            return {"purged": True}

        tasks = load_tasks()
        active = {task["id"]: task for task in tasks}
        if any(task["id"] in active for task in entry["tasks"]):
            raise ServiceError(HTTPStatus.CONFLICT, "已有相同编号的任务，未覆盖现有数据")
        domains = {d["id"] for d in load_settings()["domains"]}
        root = next(t for t in entry["tasks"] if t["id"] == entry["root_id"])
        parent_id = root.get("parent_id")
        if parent_id not in active:
            root["parent_id"] = None
        # 仅重新挂接仍处在原上移位置的直接子任务，保留后续编辑和手动改挂。
        for child_id in entry["detached"]:
            child = active.get(child_id)
            if child and child.get("parent_id") == parent_id and not child.get("is_project"):
                child["parent_id"] = root["id"]
        for position, task in zip(entry["positions"], entry["tasks"]):
            if task.get("domain_id") not in domains:
                task["domain_id"] = None
            tasks.insert(position, task)
        save_trash([item for item in entries if item["id"] != entry_id], tasks)
        return {"tasks": tasks, "count": len(entry["tasks"])}


def update_settings(payload: dict[str, Any]) -> dict[str, Any]:
    domain_migrations = payload.get("domain_migrations")
    if not isinstance(domain_migrations, dict):
        domain_migrations = {}

    with DATA_LOCK:
        old_settings = load_settings()
        merged_input = {
            "issue_config": payload.get("issue_config", old_settings["issue_config"]),
            "domains": payload.get("domains", old_settings["domains"]),
            "preset_branches": payload.get("preset_branches", old_settings["preset_branches"]),
            "ui": payload.get("ui", old_settings["ui"]),
        }
        new_settings = save_settings(merged_input)

        valid_domain_ids = {d["id"] for d in new_settings["domains"]}
        tasks = load_tasks()
        tasks_modified = False
        ts = now_iso()

        for t in tasks:
            cur_dom = t.get("domain_id")
            if cur_dom and cur_dom not in valid_domain_ids:
                target_dom = domain_migrations.get(cur_dom)
                t["domain_id"] = target_dom if (target_dom and target_dom in valid_domain_ids) else None
                t["updated_at"] = ts
                tasks_modified = True

        if tasks_modified:
            save_tasks(tasks)

    return {"settings": new_settings, "tasks": tasks}


def upload_attachment(task_id: str, content_type: str, raw_body: bytes) -> dict[str, Any]:
    img_bytes: bytes = b""
    ext: str = "png"

    if content_type == "application/json":
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception as exc:
            raise ServiceError(HTTPStatus.BAD_REQUEST, f"Invalid JSON: {exc}") from exc

        data_url = payload.get("data_url") or ""
        b64_data = payload.get("base64") or ""
        mime_type = str(payload.get("mime_type") or "image/png").lower()

        if data_url:
            m = re.match(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", data_url, re.DOTALL)
            if not m:
                raise ServiceError(HTTPStatus.BAD_REQUEST, "无效的图片 data_url 格式")
            mime_type = m.group(1).lower()
            b64_data = m.group(2)

        if not b64_data:
            raise ServiceError(HTTPStatus.BAD_REQUEST, "缺少图片数据")

        try:
            img_bytes = base64.b64decode(b64_data, validate=True)
        except Exception as exc:
            raise ServiceError(HTTPStatus.BAD_REQUEST, "Base64 解码失败") from exc

        ext = ALLOWED_IMAGE_EXTS.get(mime_type, "png")
    elif content_type in ALLOWED_IMAGE_EXTS:
        img_bytes = raw_body
        ext = ALLOWED_IMAGE_EXTS[content_type]
    else:
        raise ServiceError(HTTPStatus.BAD_REQUEST, f"不支持的图片 Content-Type: {content_type}")

    if not img_bytes:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "图片内容为空")

    with DATA_LOCK:
        tasks = load_tasks()
        task = next((t for t in tasks if t.get("id") == task_id), None)
        if not task:
            raise ServiceError(HTTPStatus.NOT_FOUND, f"任务不存在: {task_id}")

        ts_name = datetime.now().strftime("%Y%m%d_%H%M%S")
        rand = secrets.token_hex(3)
        filename = f"{ts_name}_{rand}.{ext}"
        atomic_write_bytes(ASSETS_DIR / filename, img_bytes)

        ts = now_iso()
        attachment = {
            "id": make_id("att"),
            "filename": filename,
            "path": f"data/assets/{filename}",
            "created_at": ts,
        }
        task.setdefault("attachments", []).append(attachment)
        task["updated_at"] = ts
        save_tasks(tasks)

    return {"attachment": attachment, "task": task, "tasks": tasks}


def delete_attachment(task_id: str, att_id: str) -> dict[str, Any]:
    with DATA_LOCK:
        tasks = load_tasks()
        task = next((t for t in tasks if t.get("id") == task_id), None)
        if not task:
            raise ServiceError(HTTPStatus.NOT_FOUND, f"任务不存在: {task_id}")

        attachments = task.get("attachments", [])
        removed = [a for a in attachments if a.get("id") == att_id]
        if not removed:
            raise ServiceError(HTTPStatus.NOT_FOUND, f"附件不存在: {att_id}")

        task["attachments"] = [a for a in attachments if a.get("id") != att_id]
        task["updated_at"] = now_iso()
        save_tasks(tasks)

        filenames = {a["filename"] for a in removed if a.get("filename")}
        remove_unreferenced_asset_files(filenames, tasks)

    return {"task": task, "tasks": tasks}
