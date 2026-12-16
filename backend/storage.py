"""本地持久化存储层：线程锁、UTF-8 LF 原子写入与图片资源管理。"""

from __future__ import annotations

import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Any

from .config import (
    ASSETS_DIR,
    DATA_DIR,
    DEFAULT_SETTINGS,
    SAFE_FILENAME_RE,
    SETTINGS_FILE,
    TASKS_FILE,
)
from .models import deep_merge_settings

DATA_LOCK = threading.RLock()


def atomic_write_bytes(target: Path, data: bytes) -> None:
    """原子写入二进制文件：同目录临时文件 + fsync + os.replace。"""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def atomic_write_json(target: Path, payload: Any) -> None:
    """原子写入 UTF-8 + 统一 LF 换行符的 JSON 文件。"""
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    atomic_write_bytes(target, text.encode("utf-8"))


def ensure_storage() -> None:
    """确保 data/ 目录与初始 JSON 文件存在（首次启动自动生成）。"""
    with DATA_LOCK:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        ASSETS_DIR.mkdir(parents=True, exist_ok=True)
        # 恢复过程中若服务中断，首次读取前先回到完整的旧版本。
        journal = DATA_DIR / '.restore-pending.json'
        if journal.exists():
            _rollback_records(journal)
        if not SETTINGS_FILE.exists():
            atomic_write_json(SETTINGS_FILE, DEFAULT_SETTINGS)
        if not TASKS_FILE.exists():
            atomic_write_json(TASKS_FILE, [])


def _rollback_records(journal: Path) -> None:
    previous = json.loads(journal.read_text(encoding="utf-8"))
    if "emergency_folder" in previous:
        name = previous["emergency_folder"]
        if not name.startswith("emergency-") or not SAFE_FILENAME_RE.fullmatch(name):
            raise ValueError("异常恢复日志格式错误")
        folder = DATA_DIR / "backups" / name
        atomic_write_bytes(SETTINGS_FILE, (folder / "settings.json.raw").read_bytes())
        atomic_write_bytes(TASKS_FILE, (folder / "tasks.json.raw").read_bytes())
        journal.unlink()
        return
    if "settings" in previous:
        atomic_write_json(SETTINGS_FILE, previous["settings"])
    if "trash" in previous:
        atomic_write_json(DATA_DIR / "trash.json", previous["trash"])
    atomic_write_json(TASKS_FILE, previous["tasks"])
    journal.unlink()


def replace_records(settings: dict, tasks: list, *, emergency_folder: str | None = None) -> None:
    """使用同目录原子写和恢复日志将两份 JSON 作为一组替换。"""
    with DATA_LOCK:
        journal = DATA_DIR / '.restore-pending.json'
        previous = ({"emergency_folder": emergency_folder} if emergency_folder else
                    {"settings": load_settings(), "tasks": load_tasks()})
        atomic_write_json(journal, previous)
        try:
            atomic_write_json(SETTINGS_FILE, settings)
            atomic_write_json(TASKS_FILE, tasks)
            journal.unlink()
        except OSError:
            _rollback_records(journal)
            raise


def load_settings() -> dict[str, Any]:
    with DATA_LOCK:
        ensure_storage()
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            raw = json.load(f)
        return deep_merge_settings(raw)


def save_settings(settings: dict[str, Any]) -> dict[str, Any]:
    with DATA_LOCK:
        normalized = deep_merge_settings(settings)
        atomic_write_json(SETTINGS_FILE, normalized)
        return normalized


def load_tasks() -> list[dict[str, Any]]:
    with DATA_LOCK:
        ensure_storage()
        with open(TASKS_FILE, "r", encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict) and isinstance(raw.get("tasks"), list):
            return raw["tasks"]
        return raw if isinstance(raw, list) else []


def save_tasks(tasks: list[dict[str, Any]]) -> None:
    with DATA_LOCK:
        atomic_write_json(TASKS_FILE, tasks)


def load_trash() -> list[dict[str, Any]]:
    with DATA_LOCK:
        ensure_storage()
        path = DATA_DIR / "trash.json"
        if not path.exists():
            return []
        entries = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(entries, list):
            raise ValueError("回收站文件格式异常")
        return entries


def save_trash(entries: list[dict], tasks: list[dict] | None = None) -> None:
    """移入和恢复复用事务日志，避免任务在两个文件之间丢失。"""
    with DATA_LOCK:
        path = DATA_DIR / "trash.json"
        if tasks is None:
            atomic_write_json(path, entries)
            return
        journal = DATA_DIR / ".restore-pending.json"
        atomic_write_json(journal, {"tasks": load_tasks(), "trash": load_trash()})
        try:
            atomic_write_json(path, entries)
            atomic_write_json(TASKS_FILE, tasks)
            journal.unlink()
        except OSError:
            _rollback_records(journal)
            raise


def trash_assets() -> set[str]:
    return {att["filename"] for entry in load_trash() for task in entry["tasks"]
            for att in task.get("attachments", []) if att.get("filename")}


def remove_unreferenced_asset_files(filenames: set[str], remaining_tasks: list[dict[str, Any]]) -> list[str]:
    """删除不再被任何剩余任务引用的图片文件。"""
    still_used = trash_assets()
    for t in remaining_tasks:
        for att in t.get("attachments", []):
            fn = att.get("filename")
            if fn:
                still_used.add(fn)
    removed: list[str] = []
    for fn in filenames:
        if fn in still_used or not SAFE_FILENAME_RE.match(fn):
            continue
        target = (ASSETS_DIR / fn).resolve()
        if target.parent == ASSETS_DIR.resolve() and target.is_file():
            try:
                target.unlink()
                removed.append(fn)
            except OSError:
                pass
    return removed


def cleanup_orphan_assets() -> dict[str, Any]:
    """扫描并清理 data/assets/ 中不再被任何任务引用的孤儿图片。"""
    with DATA_LOCK:
        tasks = load_tasks()
        referenced = trash_assets()
        for t in tasks:
            for att in t.get("attachments", []):
                fn = att.get("filename")
                if fn:
                    referenced.add(fn)

        ASSETS_DIR.mkdir(parents=True, exist_ok=True)
        removed: list[str] = []
        kept = 0
        for entry in ASSETS_DIR.iterdir():
            if not entry.is_file() or entry.name.startswith("."):
                continue
            if entry.name not in referenced:
                try:
                    entry.unlink()
                    removed.append(entry.name)
                except OSError:
                    pass
            else:
                kept += 1

    return {
        "removed": sorted(removed),
        "removed_count": len(removed),
        "kept_count": kept,
    }
