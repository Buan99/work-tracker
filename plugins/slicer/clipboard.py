from __future__ import annotations

import ctypes
import struct
import subprocess
import sys
from http import HTTPStatus
from typing import Any

from backend.services import ServiceError
from .sessions import SLICER_LOCK, _resolve_session_dir, _resolve_slice_file

# ---------- Windows CF_HDROP 文件列表剪贴板 ----------


def build_cf_hdrop_payload(paths: list[str]) -> bytes:
    """构造 Win32 DROPFILES (fWide=1, UTF-16LE) 二进制载荷。"""
    if not paths:
        raise ValueError("文件路径列表不能为空")
    # typedef struct _DROPFILES { DWORD pFiles; POINT pt; BOOL fNC; BOOL fWide; } DROPFILES; (20 bytes)
    header = struct.pack("<IiiiI", 20, 0, 0, 0, 1)
    body = ("\0".join(paths) + "\0\0").encode("utf-16le")
    return header + body


def _set_windows_clipboard_files_ctypes(paths: list[str]) -> None:
    payload = build_cf_hdrop_payload(paths)
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32

    GMEM_MOVEABLE = 0x0002
    GMEM_ZEROINIT = 0x0040
    CF_HDROP = 15

    kernel32.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
    kernel32.GlobalAlloc.restype = ctypes.c_void_p
    kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
    kernel32.GlobalUnlock.restype = ctypes.c_int
    kernel32.GlobalFree.argtypes = [ctypes.c_void_p]
    kernel32.GlobalFree.restype = ctypes.c_void_p

    user32.OpenClipboard.argtypes = [ctypes.c_void_p]
    user32.OpenClipboard.restype = ctypes.c_int
    user32.EmptyClipboard.argtypes = []
    user32.EmptyClipboard.restype = ctypes.c_int
    user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
    user32.SetClipboardData.restype = ctypes.c_void_p
    user32.CloseClipboard.argtypes = []
    user32.CloseClipboard.restype = ctypes.c_int

    h_mem = kernel32.GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, len(payload))
    if not h_mem:
        raise OSError("GlobalAlloc 失败")

    ptr = kernel32.GlobalLock(h_mem)
    if not ptr:
        kernel32.GlobalFree(h_mem)
        raise OSError("GlobalLock 失败")
    try:
        ctypes.memmove(ptr, payload, len(payload))
    finally:
        kernel32.GlobalUnlock(h_mem)

    opened = False
    for _ in range(5):
        if user32.OpenClipboard(None):
            opened = True
            break
    if not opened:
        kernel32.GlobalFree(h_mem)
        raise OSError("无法打开 Windows 剪贴板（可能正被其他程序占用）")

    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_HDROP, h_mem):
            kernel32.GlobalFree(h_mem)
            raise OSError("SetClipboardData(CF_HDROP) 失败")
    finally:
        user32.CloseClipboard()


def _set_windows_clipboard_files_powershell(paths: list[str]) -> None:
    escaped = ",".join("'" + p.replace("'", "''") + "'" for p in paths)
    cmd = [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Sta",
        "-Command",
        f"Set-Clipboard -LiteralPath @({escaped})",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
    if res.returncode != 0:
        raise OSError((res.stderr or res.stdout or "PowerShell Set-Clipboard 失败").strip())


def copy_batch_to_clipboard(session_id: str, filenames: list[str]) -> dict[str, Any]:
    """将当前批次切片的本机绝对路径作为文件列表（CF_HDROP）写入系统剪贴板。"""
    if not isinstance(filenames, list) or not filenames:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "请提供至少一个切片文件名")
    if len(filenames) > 50:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "单批复制文件数量过多")

    with SLICER_LOCK:
        session_dir = _resolve_session_dir(session_id)
        resolved_paths: list[str] = []
        valid_names: list[str] = []
        for name in filenames:
            target = _resolve_slice_file(session_dir, str(name))
            if not target.is_file():
                raise ServiceError(HTTPStatus.NOT_FOUND, f"切片不存在: {name}")
            resolved_paths.append(str(target))
            valid_names.append(target.name)

    if sys.platform != "win32":
        raise ServiceError(
            HTTPStatus.NOT_IMPLEMENTED,
            f"当前系统 ({sys.platform}) 暂不支持 Windows CF_HDROP 文件列表剪贴板，请直接从临时目录拖拽或使用无损 PDF 导出",
        )

    method = "win32-cf_hdrop"
    try:
        _set_windows_clipboard_files_ctypes(resolved_paths)
    except Exception:
        try:
            _set_windows_clipboard_files_powershell(resolved_paths)
            method = "powershell-set-clipboard"
        except Exception as exc:
            raise ServiceError(HTTPStatus.INTERNAL_SERVER_ERROR, f"写入系统剪贴板失败: {exc}") from exc

    return {
        "ok": True,
        "count": len(valid_names),
        "filenames": valid_names,
        "dir": str(session_dir),
        "method": method,
    }
