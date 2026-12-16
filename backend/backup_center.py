"""管理应用生成的本地归档。历史记录以文件为准，不依赖独立数据库。"""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
from datetime import datetime
from http import HTTPStatus
from pathlib import Path

from . import backup, storage
from .services import ServiceError

DEFAULTS = {'intraday': 12, 'daily': 7, 'weekly': 4, 'monthly': 12, 'minutes': 30}
LIMITS = {'intraday': 96, 'daily': 90, 'weekly': 52, 'monthly': 60}
CALENDAR_NAME = re.compile(r'work-tracker-auto-(\d{4}-\d{2}-\d{2})\.zip')
STAMP = r'\d{8}-\d{6}-\d{6}'
PATTERNS = {
    'daily': CALENDAR_NAME, 'weekly': CALENDAR_NAME, 'monthly': CALENDAR_NAME,
    'intraday': re.compile(rf'work-tracker-intraday-{STAMP}\.zip'),
    'manual': re.compile(rf'work-tracker-manual-{STAMP}\.zip'),
    'before': re.compile(rf'before-restore-{STAMP}\.zip'),
}
_checks: dict[Path, tuple[tuple, dict]] = {}


def policy(values: dict | None = None) -> dict:
    with storage.DATA_LOCK:
        path = storage.DATA_DIR / 'backup-policy.json'
        if values is None:
            if not path.exists():
                return DEFAULTS.copy()
            values = json.loads(path.read_text(encoding='utf-8'))
            save = False
        else:
            save = True
        backup.require(isinstance(values, dict) and set(values) == set(DEFAULTS), '备份策略字段不完整')
        for key, maximum in LIMITS.items():
            backup.require(type(values[key]) is int and 0 <= values[key] <= maximum, '保留范围无效')
        backup.require(values['minutes'] in (15, 30, 60, 120), '日内备份间隔无效')
        if save:
            storage.atomic_write_json(path, values)
        return values


def folder(kind: str) -> Path:
    root = storage.DATA_DIR / 'backups'
    path = root if kind == 'before' else root / kind
    for parent in (root, path):
        if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
            raise OSError('备份目录不可用')
    return path


def paths(kind: str) -> list[Path]:
    directory = folder(kind)
    if not directory.exists():
        return []
    return sorted((p for p in directory.iterdir() if PATTERNS[kind].fullmatch(p.name)
                   and not p.is_symlink() and p.is_file()), reverse=True)


def signature(path: Path) -> tuple:
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def inspect(path: Path, force: bool = False) -> dict:
    key = signature(path)
    cached = _checks.get(path)
    if not force and cached and cached[0] == key and time.time() - cached[1]['checked'] < 86400:
        return cached[1]
    try:
        backup.require(key[2] <= backup.MAX_BACKUP_BYTES, '文件超过限制')
        _, tasks, images, created = backup.read_zip(path.read_bytes())
        result = {'tasks': len(tasks), 'images': len(images), 'created': created, 'error': None}
    except (ServiceError, OSError) as exc:
        result = {'tasks': None, 'images': None, 'created': None, 'error': str(exc)}
    result['checked'] = time.time()
    _checks[path] = (key, result)
    return result


def write_checked(path: Path, raw: bytes, source: Path | None = None) -> None:
    """同一批归档优先共享磁盘内容，所有修改均用替换写，避免改变其他路径。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    if source is not None and not path.exists():
        try:
            os.link(source, path)
        except OSError:
            storage.atomic_write_bytes(path, raw)
    else:
        storage.atomic_write_bytes(path, raw)
    info = inspect(path, force=True)
    backup.require(not info['error'], '备份写入后校验失败')


def manual() -> None:
    with storage.DATA_LOCK:
        dest = folder('manual') / f'work-tracker-manual-{datetime.now():%Y%m%d-%H%M%S-%f}.zip'
        write_checked(dest, backup.export_zip())


def identifier(path: Path) -> str:
    return hashlib.sha256(str((path.name, path.parent.name, signature(path))).encode()).hexdigest()


def history(force: bool = False) -> dict:
    # 按文件加锁，完整检查时允许正常请求在两个归档之间执行。
    entries = []
    physical = {}
    with storage.DATA_LOCK:
        files = [(kind, path) for kind in PATTERNS for path in paths(kind)]
        active = {path for _, path in files}
        for path in set(_checks) - active:
            _checks.pop(path, None)
    for kind, path in files:
        with storage.DATA_LOCK:
            if not path.is_file() or path.is_symlink():
                continue
            dev, inode, size, stamp = signature(path)
            key = (dev, inode) if inode else path
            shared = key in physical
            physical[key] = size
            entries.append({**inspect(path, force), 'kind': kind, 'id': identifier(path), 'name': path.name,
                            'bytes': size, 'modified': stamp // 1_000_000, 'shared': shared})
    entries.sort(key=lambda row: row['modified'], reverse=True)
    return {'items': entries, 'bytes': sum(physical.values()), 'policy': policy()}


def find(record_id: str) -> tuple[str, Path]:
    for kind in PATTERNS:
        for path in paths(kind):
            if identifier(path) == record_id:
                return kind, path
    raise ServiceError(HTTPStatus.NOT_FOUND, '备份已变化或不存在，请刷新列表')


def read(record_id: str) -> tuple[str, bytes]:
    with storage.DATA_LOCK:
        _, path = find(record_id)
        backup.require(path.stat().st_size <= backup.MAX_BACKUP_BYTES, '备份超过大小限制')
        return path.name, path.read_bytes()


def delete(record_id: str) -> None:
    with storage.DATA_LOCK:
        kind, path = find(record_id)
        backup.require(kind in ('manual', 'before'), '自动备份按保留策略清理')
        path.unlink()
        _checks.pop(path, None)
