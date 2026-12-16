"""HTTP 请求路由与静态/附件资源服务层。"""

from __future__ import annotations

import json
import mimetypes
import re
import sys
import urllib.parse
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

from . import backup, backup_center, plugin_manager, scheduled_backup, services, storage
from .config import ASSETS_DIR, MAX_UPLOAD_BYTES, SAFE_FILENAME_RE, STATIC_DIR
from .services import ServiceError


class WorkTrackerHandler(BaseHTTPRequestHandler):
    server_version = "WorkTrackerHTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        status_text = args[1] if len(args) > 1 else ""
        sys.stdout.write(f"[{datetime.now().strftime('%H:%M:%S')}] {self.command} {self.path} -> {status_text}\n")
        sys.stdout.flush()

    def send_json(self, status: int, data: Any) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status: int, message: str) -> None:
        self.send_json(status, {"error": message})

    def read_body_bytes(self, limit: int = MAX_UPLOAD_BYTES) -> bytes:
        length_str = self.headers.get("Content-Length", "0")
        try:
            length = int(length_str)
        except ValueError:
            length = 0
        if length < 0 or length > limit:
            raise ServiceError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, f"Request body too large (max {limit} bytes)")
        return self.rfile.read(length) if length > 0 else b""

    def read_json_body(self) -> dict[str, Any]:
        raw = self.read_body_bytes()
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ServiceError(HTTPStatus.BAD_REQUEST, f"Invalid JSON payload: {exc}") from exc
        if not isinstance(data, dict):
            raise ServiceError(HTTPStatus.BAD_REQUEST, "JSON body must be an object")
        return data

    def serve_file(self, file_path: Path, cache_control: str = "no-cache") -> None:
        if not file_path.is_file():
            self.send_error_json(HTTPStatus.NOT_FOUND, "File not found")
            return
        mime, _ = mimetypes.guess_type(str(file_path))
        content_type = "text/javascript" if file_path.suffix == ".js" else mime or "application/octet-stream"
        if content_type.startswith("text/") or content_type in {"application/javascript", "application/json"}:
            content_type += "; charset=utf-8"
        data = file_path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(data)

    # ---------- HTTP 方法路由 ----------

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if plugin_manager.dispatch(self, path, parsed.query):
            return

        if path == "/api/trash":
            self.send_json(HTTPStatus.OK, {"entries": services.list_trash()})
            return

        if path == "/api/backup/scheduled":
            self.send_json(HTTPStatus.OK, scheduled_backup.status())
            return

        record = re.fullmatch(r"/api/backup/history/([a-f0-9]{64})", path)
        if path in ("/api/backup", "/api/backup/history") or record:
            try:
                if path == "/api/backup/history":
                    self.send_json(HTTPStatus.OK, {**backup_center.history(), **scheduled_backup.status()})
                    return
                name, body = backup_center.read(record[1]) if record else ("work-tracker.zip", backup.export_zip())
            except ServiceError as exc:
                self.send_error_json(exc.status, exc.message)
                return
            except (OSError, ValueError, TypeError, KeyError):
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取备份数据失败，请检查文件和磁盘空间")
                return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Disposition", f"attachment; filename={name}")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return

        if path == "/api/bootstrap":
            try:
                self.send_json(HTTPStatus.OK, services.get_bootstrap_data())
            except (ValueError, TypeError, OSError, KeyError):
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取本地数据失败，请从备份管理中心恢复")
            return

        if path.startswith("/assets/"):
            filename = path[len("/assets/"):]
            if not filename or "/" in filename or "\\" in filename or ".." in filename or not SAFE_FILENAME_RE.match(filename):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "Invalid asset filename")
                return
            target = (ASSETS_DIR / filename).resolve()
            if target.parent != ASSETS_DIR.resolve():
                self.send_error_json(HTTPStatus.FORBIDDEN, "Access denied")
                return
            self.serve_file(target, cache_control="public, max-age=31536000")
            return

        if path == "/" or path == "/index.html":
            self.serve_file(STATIC_DIR / "index.html", cache_control="no-cache")
            return

        if path.startswith("/static/"):
            rel = path[len("/static/"):]
            if not rel or ".." in rel or "\\" in rel:
                self.send_error_json(HTTPStatus.BAD_REQUEST, "Invalid static path")
                return
            target = (STATIC_DIR / rel).resolve()
            try:
                target.relative_to(STATIC_DIR.resolve())
            except ValueError:
                self.send_error_json(HTTPStatus.FORBIDDEN, "Access denied")
                return
            self.serve_file(target, cache_control="no-cache")
            return

        self.send_error_json(HTTPStatus.NOT_FOUND, f"Not found: {path}")

    def handle_backup(self, path: str) -> None:
        try:
            if path in {"/api/backup/preview", "/api/backup/restore"}:
                if self.headers.get_content_type() != "application/zip":
                    raise ServiceError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "请选择 ZIP 备份")
                confirmation = None if path.endswith("/preview") else self.headers.get("X-Backup-Revision", "")
                result = backup.restore(self.read_body_bytes(backup.MAX_BACKUP_BYTES), confirmation,
                                        emergency=self.headers.get("X-Emergency-Restore") == "yes")
            elif path == "/api/backup/local":
                payload = self.read_json_body()
                _, raw = backup_center.read(payload.get("id"))
                result = backup.restore(raw, payload.get("revision"), emergency=payload.get("emergency") is True)
            elif path == "/api/backup/manual":
                backup_center.manual()
                result = {"ok": True}
            elif path == "/api/backup/verify":
                result = {**backup_center.history(force=True), **scheduled_backup.status()}
            elif path == "/api/backup/policy":
                result = backup_center.policy(self.read_json_body())
            elif path == "/api/backup/remove":
                payload = self.read_json_body()
                backup.require(payload.get("confirm") is True, "请确认删除备份")
                backup_center.delete(payload.get("id"))
                result = {"ok": True}
            else:
                raise ServiceError(HTTPStatus.NOT_FOUND, "未知备份操作")
            self.send_json(HTTPStatus.OK, result)
        except (OSError, ValueError, TypeError, KeyError, OverflowError) as exc:
            raise ServiceError(HTTPStatus.INTERNAL_SERVER_ERROR, "备份操作失败，请检查数据文件与磁盘空间") from exc

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if plugin_manager.dispatch(self, path, parsed.query):
            return
        try:
            if path.startswith("/api/backup/"):
                self.handle_backup(path)
                return

            task = re.fullmatch(r"/api/tasks/([^/]+)/trash", path)
            if task:
                mode = self.read_json_body().get("children_action", "detach")
                if mode not in ("detach", "delete"):
                    raise ServiceError(HTTPStatus.BAD_REQUEST, "无效的子任务处理方式")
                self.send_json(HTTPStatus.OK, services.delete_task(task[1], mode))
                return

            entry = re.fullmatch(r"/api/trash/([^/]+)/restore", path)
            if entry:
                self.send_json(HTTPStatus.OK, services.change_trash(entry[1]))
                return

            if path == "/api/tasks":
                result = services.create_task(self.read_json_body())
                self.send_json(HTTPStatus.CREATED, result)
                return

            m = re.fullmatch(r"/api/tasks/([^/]+)/attachments", path)
            if m:
                ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                result = services.upload_attachment(m.group(1), ctype, self.read_body_bytes())
                self.send_json(HTTPStatus.CREATED, result)
                return

            if path == "/api/maintenance/cleanup-assets":
                self.send_json(HTTPStatus.OK, storage.cleanup_orphan_assets())
                return

            self.send_error_json(HTTPStatus.NOT_FOUND, f"Not found: {path}")
        except ServiceError as exc:
            self.send_error_json(exc.status, exc.message)

    def do_PATCH(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if plugin_manager.dispatch(self, path, parsed.query):
            return
        try:
            m = re.fullmatch(r"/api/tasks/([^/]+)", path)
            if m:
                result = services.update_task(m.group(1), self.read_json_body())
                self.send_json(HTTPStatus.OK, result)
                return
            self.send_error_json(HTTPStatus.NOT_FOUND, f"Not found: {path}")
        except ServiceError as exc:
            self.send_error_json(exc.status, exc.message)

    def do_PUT(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if plugin_manager.dispatch(self, path, parsed.query):
            return
        try:
            if path == "/api/settings":
                result = services.update_settings(self.read_json_body())
                self.send_json(HTTPStatus.OK, result)
                return
            self.send_error_json(HTTPStatus.NOT_FOUND, f"Not found: {path}")
        except ServiceError as exc:
            self.send_error_json(exc.status, exc.message)

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if plugin_manager.dispatch(self, path, parsed.query):
            return
        query = urllib.parse.parse_qs(parsed.query)
        try:
            entry = re.fullmatch(r"/api/trash/([^/]+)", path)
            if entry:
                if self.read_json_body().get("confirm") is not True:
                    raise ServiceError(HTTPStatus.BAD_REQUEST, "请确认永久删除")
                self.send_json(HTTPStatus.OK, services.change_trash(entry[1], purge=True))
                return

            m_att = re.fullmatch(r"/api/tasks/([^/]+)/attachments/([^/]+)", path)
            if m_att:
                result = services.delete_attachment(m_att.group(1), m_att.group(2))
                self.send_json(HTTPStatus.OK, result)
                return

            m_task = re.fullmatch(r"/api/tasks/([^/]+)", path)
            if m_task:
                children_action = (query.get("children_action") or [""])[0].strip().lower()
                if not children_action:
                    try:
                        body = self.read_json_body()
                        children_action = str(body.get("children_action") or "").strip().lower()
                    except ServiceError:
                        children_action = ""
                result = services.delete_task(m_task.group(1), children_action or "detach")
                self.send_json(HTTPStatus.OK, result)
                return

            self.send_error_json(HTTPStatus.NOT_FOUND, f"Not found: {path}")
        except ServiceError as exc:
            self.send_error_json(exc.status, exc.message)
