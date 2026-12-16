"""本机备份与恢复。仅读写约定的 JSON 和任务引用的图片，不解压整个目录。"""
from __future__ import annotations

import hashlib
import io
import json
import zipfile
import zlib
from datetime import datetime
from http import HTTPStatus
from pathlib import Path
from typing import Any

from . import config, models, storage
from .services import ServiceError

MAX_BACKUP_BYTES = 256 * 1024 * 1024
FORMAT = 'work-tracker/1'


def require(ok: Any, message: str) -> None:
    if not ok:
        raise ServiceError(HTTPStatus.BAD_REQUEST, message)


def validate(settings: dict, tasks: list) -> set[str]:
    require(isinstance(settings, dict) and isinstance(tasks, list), '配置或任务格式无效')
    require(models.deep_merge_settings(settings) == settings, '配置内容不完整或版本不兼容')
    domains = {d['id'] for d in settings['domains']}
    require(len(domains) == len(settings['domains']), '领域编号重复')
    parents = {}
    files = set()
    for task in tasks:
        require(isinstance(task, dict), '任务格式无效')
        tid = task.get('id')
        require(isinstance(tid, str) and tid and tid not in parents, '任务编号缺失或重复')
        parents[tid] = task.get('parent_id')
        require(isinstance(task.get('title'), str) and task['title'].strip(), '任务标题无效')
        require(task.get('status') in config.VALID_STATUSES and task.get('bucket') in config.VALID_BUCKETS,
                '任务状态或工作区无效')
        require(task.get('domain_id') is None or task['domain_id'] in domains, '任务引用了不存在的领域')
        for field in ('notes', 'blocked_reason', 'followup_date', 'created_at', 'updated_at', 'completed_at'):
            require(task.get(field) is None or isinstance(task[field], str), '任务文本或时间格式无效')
        for field in ('issues', 'todos', 'completed_todos'):
            values = task.get(field, [])
            require(isinstance(values, list) and all(isinstance(v, str) for v in values), '单号或待办格式无效')
        require(set(task.get('completed_todos', [])) <= set(task.get('todos', [])), '待办完成记录无效')
        for field in ('branches', 'attachments'):
            items = task.get(field, [])
            require(isinstance(items, list) and all(isinstance(v, dict) and isinstance(v.get('id'), str)
                                                    and v['id'] for v in items), '分支或附件格式无效')
            require(len({v['id'] for v in items}) == len(items), '分支或附件编号重复')
        for branch in task.get('branches', []):
            require(isinstance(branch.get('name'), str) and branch['name'].strip()
                    and branch.get('status') in config.VALID_BRANCH_STATUSES
                    and branch.get('regr_case', 'na') in config.VALID_REGR_CASE_STATUSES, '分支数据无效')
        for attachment in task.get('attachments', []):
            name = attachment.get('filename')
            require(isinstance(name, str) and config.SAFE_FILENAME_RE.fullmatch(name)
                    and '..' not in name and not name.startswith('.')
                    and Path(name).suffix[1:].lower() in config.ALLOWED_IMAGE_EXTS.values()
                    and attachment.get('path') == f'data/assets/{name}', '附件路径无效')
            files.add(name)
    checked = set()
    for tid in parents:
        chain = set()
        while tid is not None and tid not in checked:
            require(tid in parents and tid not in chain, '父任务缺失或任务层级存在循环')
            chain.add(tid)
            tid = parents[tid]
        checked.update(chain)
    return files


def encode(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, allow_nan=False) + '\n').encode('utf-8')


def export_zip() -> bytes:
    with storage.DATA_LOCK:
        settings, tasks = storage.load_settings(), storage.load_tasks()
        original = json.loads(storage.TASKS_FILE.read_bytes())
        require(isinstance(original, list) or (isinstance(original, dict) and isinstance(original.get('tasks'), list)),
                '本地任务格式异常，已暂停备份')
        require(isinstance(json.loads(storage.SETTINGS_FILE.read_bytes()), dict), '本地配置格式异常，已暂停备份')
        files = validate(settings, tasks)
        output = io.BytesIO()
        with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            archive.writestr('manifest.json', encode({'format': FORMAT, 'created_at': models.now_iso()}))
            archive.writestr('settings.json', encode(settings))
            archive.writestr('tasks.json', encode(tasks))
            unpacked = sum(e.file_size for e in archive.infolist())
            for name in sorted(files):
                path = storage.ASSETS_DIR / name
                require(path.is_file() and not path.is_symlink(), '存在缺失或异常的附件，无法完整备份')
                require(0 < path.stat().st_size <= config.MAX_UPLOAD_BYTES, '附件大小无效')
                unpacked += path.stat().st_size
                require(unpacked <= MAX_BACKUP_BYTES, '备份超过 256 MiB，请直接备份 data 目录')
                method = zipfile.ZIP_DEFLATED if path.suffix.lower() == '.bmp' else zipfile.ZIP_STORED
                archive.write(path, f'assets/{name}', compress_type=method)
            require(sum(e.file_size for e in archive.infolist()) <= MAX_BACKUP_BYTES, '备份解压后超过 256 MiB')
        require(output.tell() <= MAX_BACKUP_BYTES, '备份超过 256 MiB，请直接备份 data 目录')
        raw = output.getvalue()
        read_zip(raw)  # 新包也必须能通过恢复时的内容与 CRC 校验。
        return raw


def read_zip(raw: bytes) -> tuple[dict, list, dict, str]:
    try:
        require(len(raw) <= MAX_BACKUP_BYTES, '备份超过 256 MiB')
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            entries = archive.infolist()
            require(all(e.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                        for e in entries) and sum(e.file_size for e in entries) <= MAX_BACKUP_BYTES,
                    '请选择由本应用直接导出的备份')
            manifest = json.loads(archive.read('manifest.json'))
            require(manifest['format'] == FORMAT and isinstance(manifest['created_at'], str), '备份版本不兼容')
            settings = json.loads(archive.read('settings.json'))
            tasks = json.loads(archive.read('tasks.json'))
            names = validate(settings, tasks)
            expected = {'manifest.json', 'settings.json', 'tasks.json'} | {f'assets/{n}' for n in names}
            require(len(entries) == len(expected) and set(archive.namelist()) == expected, '备份文件有缺失、重复或多余内容')
            images = {}
            for name in names:
                entry = archive.getinfo('assets/' + name)
                require(0 < entry.file_size <= config.MAX_UPLOAD_BYTES, '附件大小无效')
                images[name] = archive.read(entry)
            encode([settings, tasks])
            return settings, tasks, images, manifest['created_at']
    except (ValueError, TypeError, KeyError, AttributeError, RuntimeError, OverflowError, EOFError, zlib.error, zipfile.BadZipFile) as exc:
        raise ServiceError(HTTPStatus.BAD_REQUEST, '备份损坏或格式不符合要求') from exc


def recovery_source() -> tuple[bytes, bytes, int | None, str | None]:
    """异常时保留原始字节，不能把损坏的 JSON 当作空任务集覆盖。"""
    settings_raw = storage.SETTINGS_FILE.read_bytes()
    tasks_raw = storage.TASKS_FILE.read_bytes()
    try:
        original = json.loads(tasks_raw)
        if isinstance(original, dict):
            original = original.get('tasks')
        require(isinstance(original, list) and isinstance(json.loads(settings_raw), dict), '当前数据格式异常')
        files = validate(storage.load_settings(), original)
        size = len(tasks_raw) + len(settings_raw)
        for name in files:
            path = storage.ASSETS_DIR / name
            require(path.is_file() and not path.is_symlink(), '现有关联截图缺失')
            require(0 < path.stat().st_size <= config.MAX_UPLOAD_BYTES, '附件大小异常')
            size += path.stat().st_size
        # 接近上限时用实际导出结果决定能否保留标准快照。
        if size >= MAX_BACKUP_BYTES - 1024 * 1024:
            export_zip()
        return settings_raw, tasks_raw, len(original), None
    except (ValueError, TypeError, KeyError, ServiceError, OverflowError, AttributeError):
        return settings_raw, tasks_raw, None, '当前任务、配置或附件异常，无法生成标准快照。'


def restore(raw: bytes, confirmation: str | None = None, *, emergency: bool = False) -> dict:
    settings, tasks, images, created = read_zip(raw)
    with storage.DATA_LOCK:
        old_settings, old_tasks, count, problem = recovery_source()
        digest = hashlib.sha256(raw)
        for part in (old_settings, old_tasks):
            digest.update(hashlib.sha256(part).digest())
        digest.update(bytes([bool(problem)]))
        revision = digest.hexdigest()
        if confirmation is None:
            return {'created_at': created, 'tasks': len(tasks), 'images': len(images),
                    'current_tasks': count, 'revision': revision, 'emergency': problem}
        if revision != confirmation:
            raise ServiceError(HTTPStatus.CONFLICT, '数据或备份已变化，请重新选择备份确认')
        require(not problem or emergency, '当前数据异常，请明确确认应急恢复')
        for name, data in images.items():
            path = storage.ASSETS_DIR / name
            require(not path.is_symlink() and (not path.exists() or path.read_bytes() == data),
                    '本地存在同名但内容不同的附件，已取消恢复')
        folder = storage.DATA_DIR / 'backups'
        require(not folder.is_symlink(), '备份目录不可用')
        folder.mkdir(exist_ok=True)
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
        if problem:
            # 仅备份原始文件供人工修复。旧附件仍原地保留，不覆盖同名文件。
            snapshot = folder / f'emergency-{stamp}'
            snapshot.mkdir()
            storage.atomic_write_bytes(snapshot / 'settings.json.raw', old_settings)
            storage.atomic_write_bytes(snapshot / 'tasks.json.raw', old_tasks)
        else:
            snapshot = folder / f'before-restore-{stamp}.zip'
            storage.atomic_write_bytes(snapshot, export_zip())
        for name, data in images.items():
            path = storage.ASSETS_DIR / name
            if not path.exists():
                storage.atomic_write_bytes(path, data)
        storage.replace_records(settings, tasks, emergency_folder=snapshot.name if problem else None)
        return {'snapshot': f'data/backups/{snapshot.name}'}
