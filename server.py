#!/usr/bin/env python3
"""
Work Tracker - 本地工作进度管理工具启动入口
仅使用 Python 3 标准库，零第三方依赖。
绑定 127.0.0.1，支持端口自动顺延、首次启动自动初始化 data/。
"""

from __future__ import annotations

import argparse
import errno
import sys
import threading
import webbrowser
from http.server import ThreadingHTTPServer

from backend import plugin_manager, scheduled_backup
from backend.config import DATA_DIR
from backend.http_handler import WorkTrackerHandler
from backend.storage import ensure_storage


def create_server(host: str, start_port: int, max_attempts: int = 100) -> tuple[ThreadingHTTPServer, int]:
    """在 127.0.0.1 上寻找空闲端口并绑定，被占用时自动顺延。"""
    last_err: OSError | None = None
    for port in range(start_port, start_port + max_attempts):
        try:
            httpd = ThreadingHTTPServer((host, port), WorkTrackerHandler)
            return httpd, port
        except OSError as exc:
            last_err = exc
            # Linux EADDRINUSE=98, macOS=48, Windows WSAEADDRINUSE=10048
            if exc.errno in {errno.EADDRINUSE, 48, 98, 10048}:
                continue
            raise
    raise RuntimeError(f"无法在 {start_port}-{start_port + max_attempts - 1} 找到可用端口: {last_err}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Work Tracker 本地工作进度管理服务")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1，避免防火墙弹窗）")
    parser.add_argument("--port", type=int, default=8765, help="起始监听端口（默认 8765，冲突自动顺延）")
    parser.add_argument("--open-browser", action="store_true", help="启动后自动打开系统默认浏览器")
    args = parser.parse_args()

    ensure_storage()
    httpd, port = create_server(args.host, args.port)
    url = f"http://{args.host}:{port}/"
    print(f"Work Tracker is running at {url}")
    print(f"Data directory: {DATA_DIR}")
    print("Press Ctrl+C to stop.")
    sys.stdout.flush()

    if args.open_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    stop_backup = scheduled_backup.start()
    threading.Thread(target=plugin_manager.maintain, args=(stop_backup,), name="plugin-cleanup", daemon=True).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Work Tracker...")
    finally:
        stop_backup.set()
        httpd.server_close()


if __name__ == "__main__":
    main()
