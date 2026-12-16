"""长图切分插件 HTTP 入口，保留 /api/slicer/session 契约。"""

import re
from http import HTTPStatus
from urllib.parse import parse_qs

from backend.services import ServiceError
from . import sessions


def cleanup():
    sessions.expire_sessions()


def handle(request, path, query):
    method = request.command
    if method == 'POST' and path == 'session':
        request.read_json_body()  # 兼容旧客户端的 clear_previous，但不再清理其他会话
        request.send_json(HTTPStatus.CREATED, sessions.create_session())
        return

    match = re.fullmatch(r'session/([^/]+)(?:/(.+))?', path)
    if not match:
        raise ServiceError(HTTPStatus.NOT_FOUND, '未知切分操作')
    sid, action = match.groups()
    if method == 'POST' and action == 'slice':
        name = request.headers.get('X-Slice-Name') or (parse_qs(query).get('filename') or [''])[0]
        raw = request.read_body_bytes(sessions.MAX_SLICE_BYTES)
        result = sessions.save_slice_from_request(sid, name, request.headers.get_content_type(), raw)
        request.send_json(HTTPStatus.CREATED, result)
    elif method == 'POST' and action == 'copy-batch':
        from .clipboard import copy_batch_to_clipboard
        request.send_json(HTTPStatus.OK, copy_batch_to_clipboard(sid, request.read_json_body().get('filenames')))
    elif method == 'GET' and action and action.startswith('slice/'):
        request.serve_file(sessions.get_slice_path(sid, action[6:]), cache_control='no-store')
    elif method == 'GET' and action == 'pdf':
        from .pdf import export_session_pdf
        name, body = export_session_pdf(sid)
        request.send_response(HTTPStatus.OK)
        request.send_header('Content-Type', 'application/pdf')
        request.send_header('Content-Length', str(len(body)))
        request.send_header('Content-Disposition', f'attachment; filename={name}')
        request.send_header('Cache-Control', 'no-store')
        request.end_headers()
        request.wfile.write(body)
    elif method == 'DELETE' and action is None:
        request.send_json(HTTPStatus.OK, sessions.delete_session(sid))
    else:
        raise ServiceError(HTTPStatus.NOT_FOUND, '未知切分操作')
