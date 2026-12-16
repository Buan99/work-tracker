"""按本机日历定期保存可恢复的 ZIP 备份。"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from datetime import date, datetime, timedelta
from pathlib import Path

from . import backup, backup_center as center, storage
from .services import ServiceError, expire_trash

CHECK_INTERVAL = 60
ARCHIVE_NAME = center.CALENDAR_NAME
_last_error: str | None = None
_next_check = None


def periods(today: date, policy: dict | None = None) -> dict[str, tuple[date, date]]:
    keep = policy or center.DEFAULTS
    monday = today - timedelta(days=today.weekday())
    year, month_index = divmod(today.year * 12 + today.month - keep['monthly'], 12)
    return {
        "daily": (today, today - timedelta(days=keep['daily'] - 1)),
        "weekly": (monday, monday - timedelta(weeks=keep['weekly'] - 1)),
        "monthly": (today.replace(day=1), date(year, month_index + 1, 1)),
    }


def archive_folders() -> dict[str, Path]:
    return {kind: center.folder(kind) for kind in ("daily", "weekly", "monthly")}


def archives(folder: Path):
    if not folder.exists():
        return
    for path in folder.iterdir():
        match = ARCHIVE_NAME.fullmatch(path.name)
        if match and path.is_file() and not path.is_symlink():
            try:
                start = date.fromisoformat(match[1])
            except ValueError:
                continue
            yield path, start


def _intraday(now: datetime, policy: dict, pending: list[Path]) -> tuple[Path, dict] | None:
    if not policy['intraday']:
        return None
    checkpoint = storage.DATA_DIR / 'backups' / '.intraday.json'
    previous = {}
    if checkpoint.is_file():
        try:
            previous = json.loads(checkpoint.read_text(encoding='utf-8'))
        except ValueError:
            pass
    if not isinstance(previous, dict) or not isinstance(previous.get('at'), int):
        previous = {}
    latest = center.paths('intraday')
    now_ts = int(now.timestamp())
    if latest and latest[0].name == previous.get('latest') and not center.inspect(latest[0])['error']:
        if 0 <= now_ts - previous.get('at', 0) < policy['minutes'] * 60:
            return None
    else:
        previous = {}
    # 截图文件由应用按唯一文件名写入；同时记录文件时间和长度以发现外部变动。
    tasks = storage.load_tasks()
    digest = hashlib.sha256(backup.encode([storage.load_settings(), tasks]))
    for name in sorted({a['filename'] for t in tasks for a in t.get('attachments', [])}):
        path = storage.ASSETS_DIR / name
        if path.parent != storage.ASSETS_DIR or path.is_symlink():
            raise ValueError('附件路径异常')
        stat = path.stat()
        digest.update(backup.encode([name, stat.st_size, stat.st_mtime_ns]))
    if digest.hexdigest() != previous.get('digest'):
        target = center.folder('intraday') / f'work-tracker-intraday-{now:%Y%m%d-%H%M%S-%f}.zip'
        pending.append(target)
    else:
        target = latest[0]
    return checkpoint, {'at': now_ts, 'digest': digest.hexdigest(), 'latest': target.name}


def run_once(today: date | None = None, *, now: datetime | None = None) -> None:
    global _last_error, _next_check
    with storage.DATA_LOCK:
        try:
            now = now or datetime.now()
            policy = center.policy()
            ranges = periods(today or now.date(), policy)
            folders = archive_folders()
            missing = []
            for kind, (start, _) in ranges.items():
                if not policy[kind]:
                    continue
                target = folders[kind] / f"work-tracker-auto-{start.isoformat()}.zip"
                if target.is_symlink() or (target.exists() and not target.is_file()):
                    raise OSError("自动备份文件路径不可用")
                if not target.exists() or center.inspect(target)['error']:
                    missing.append(target)
            checkpoint = _intraday(now, policy, missing)
            if missing:
                snapshot = backup.export_zip()
                for i, target in enumerate(missing):
                    center.write_checked(target, snapshot, missing[0] if i else None)
            if checkpoint:
                storage.atomic_write_json(*checkpoint)
            for kind, (_, oldest) in ranges.items():
                if policy[kind]:
                    for path, start in archives(folders[kind]):
                        if start < oldest:
                            path.unlink(missing_ok=True)
            if policy['intraday']:
                for path in center.paths('intraday')[policy['intraday']:]:
                    path.unlink(missing_ok=True)
            _last_error = None
        except (ServiceError, OSError, ValueError, TypeError, OverflowError, KeyError, AttributeError) as exc:
            _last_error = str(exc)
        _next_check = time.time() + CHECK_INTERVAL


def status() -> dict:
    with storage.DATA_LOCK:
        try:
            latest = {
                kind: max((path.stat().st_mtime for path, _ in archives(folder)), default=None)
                for kind, folder in archive_folders().items()
            }
            return {
                "latest": {
                    kind: datetime.fromtimestamp(stamp).astimezone().isoformat(timespec="seconds")
                    if stamp is not None else None
                    for kind, stamp in latest.items()
                },
                "error": _last_error,
                "next_check": _next_check,
            }
        except OSError as exc:
            return {"latest": {}, "error": str(exc)}


def start() -> threading.Event:
    stop = threading.Event()

    def run() -> None:
        last_scrub = None
        while not stop.is_set():
            try:
                expire_trash()
            except (OSError, ValueError, TypeError, KeyError) as exc:
                print(f"回收站清理失败：{exc}", flush=True)
            run_once()
            if last_scrub != date.today():
                try:
                    center.history()
                    last_scrub = date.today()
                except (OSError, ValueError, ServiceError) as exc:
                    print(f"历史备份检查失败：{exc}", flush=True)
            stop.wait(CHECK_INTERVAL)

    threading.Thread(target=run, name="scheduled-backup", daemon=False).start()
    return stop
