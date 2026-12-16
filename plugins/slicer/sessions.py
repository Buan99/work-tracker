"""代码长图切分临时会话、切片读写与闲置清理。"""

from __future__ import annotations

import base64
import os
import re
import secrets
import shutil
import sys
import threading
import time
from datetime import datetime
from http import HTTPStatus
from pathlib import Path
from typing import Any

from backend import config, storage
from backend.services import ServiceError

SLICER_LOCK = threading.RLock()
SESSION_ID_RE = re.compile(r"^[0-9]{8}_[0-9]{6}_[a-f0-9]{6}$")
SLICE_NAME_RE = re.compile(r"^[0-9]{3,5}\.png$")
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MAX_SLICE_BYTES = 50 * 1024 * 1024  # 单张无损 PNG 上限 50 MiB


def _ensure_slicer_root() -> Path:
    root = config.TMP_DIR / "slicer"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _resolve_session_dir(session_id: str) -> Path:
    sid = str(session_id or "").strip()
    if not SESSION_ID_RE.fullmatch(sid):
        raise ServiceError(HTTPStatus.BAD_REQUEST, "无效的切分会话 ID")
    root = _ensure_slicer_root().resolve()
    target = (root / sid).resolve()
    if target.parent != root or not target.is_dir():
        raise ServiceError(HTTPStatus.NOT_FOUND, "切分会话不存在或已清理，请重新执行切分")
    os.utime(target, None)  # 实际访问续期，避免其他窗口的活跃会话被回收
    return target


def _resolve_slice_file(session_dir: Path, filename: str) -> Path:
    name = str(filename or "").strip()
    if not SLICE_NAME_RE.fullmatch(name):
        raise ServiceError(HTTPStatus.BAD_REQUEST, f"非法切片文件名: {name}")
    target = (session_dir / name).resolve()
    if target.parent != session_dir.resolve():
        raise ServiceError(HTTPStatus.FORBIDDEN, "禁止越权访问路径")
    return target


def expire_sessions() -> None:
    """只回收已闲置 24 小时的切片目录，忽略其他文件和目录。"""
    root = config.TMP_DIR / "slicer"
    with SLICER_LOCK:
        if not root.is_dir():
            return
        cutoff = time.time() - 86400
        for child in root.iterdir():
            if (SESSION_ID_RE.fullmatch(child.name) and not child.is_symlink()
                    and child.is_dir() and child.stat().st_mtime < cutoff):
                shutil.rmtree(child, ignore_errors=True)


def create_session() -> dict[str, Any]:
    with SLICER_LOCK:
        root = _ensure_slicer_root()
        sid = f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(3)}"
        session_dir = root / sid
        session_dir.mkdir()
    return {
        "session_id": sid,
        "dir": str(session_dir.resolve()),
        "platform": sys.platform,
        "clipboard_supported": sys.platform == "win32",
    }


def save_slice(session_id: str, filename: str, raw_png: bytes) -> dict[str, Any]:
    """校验并原子落盘一张无损 PNG 切片。"""
    if not raw_png or len(raw_png) > MAX_SLICE_BYTES:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "切片大小为空或超出限制")
    if not raw_png.startswith(PNG_SIGNATURE):
        raise ServiceError(HTTPStatus.BAD_REQUEST, "仅支持无损 PNG 切片数据")
    with SLICER_LOCK:
        session_dir = _resolve_session_dir(session_id)
        target = _resolve_slice_file(session_dir, filename)
        storage.atomic_write_bytes(target, raw_png)
    return {
        "filename": target.name,
        "size": len(raw_png),
        "path": str(target),
        "url": f"/api/slicer/session/{session_id}/slice/{target.name}",
    }


def save_slice_from_request(
    session_id: str,
    filename: str,
    content_type: str,
    raw_body: bytes,
) -> dict[str, Any]:
    """支持 image/png 二进制直传或 JSON base64 上传。"""
    ctype = (content_type or "").split(";")[0].strip().lower()
    if ctype == "application/json":
        import json

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ServiceError(HTTPStatus.BAD_REQUEST, f"JSON 解析失败: {exc}") from exc
        if not isinstance(payload, dict):
            raise ServiceError(HTTPStatus.BAD_REQUEST, "切片请求格式错误")
        b64 = str(payload.get("data_url") or payload.get("base64") or "")
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        try:
            raw_png = base64.b64decode(b64)
        except Exception as exc:
            raise ServiceError(HTTPStatus.BAD_REQUEST, "Base64 解码失败") from exc
        name = str(payload.get("filename") or filename or "").strip()
        return save_slice(session_id, name, raw_png)
    return save_slice(session_id, filename, raw_body)


def get_slice_path(session_id: str, filename: str) -> Path:
    with SLICER_LOCK:
        session_dir = _resolve_session_dir(session_id)
        target = _resolve_slice_file(session_dir, filename)
        if not target.is_file():
            raise ServiceError(HTTPStatus.NOT_FOUND, "切片文件不存在")
        return target


def delete_session(session_id: str) -> dict[str, Any]:
    with SLICER_LOCK:
        session_dir = _resolve_session_dir(session_id)
        shutil.rmtree(session_dir, ignore_errors=True)
    return {"ok": True, "session_id": session_id}
