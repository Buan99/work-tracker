"""可信内置插件。只注册随仓库发布的模块，清单不是可执行代码或权限沙箱。"""

import json
import logging
import re
from http import HTTPStatus
from importlib import import_module

from .config import BASE_DIR
from .services import ServiceError

ROOT = BASE_DIR / 'plugins'
# 静态资源在 plugins/<id>/static/，后端使用注册的完整模块名（纯前端可填 None）。
BUILTINS = {'slicer': 'plugins.slicer.plugin'}


def manifest(plugin_id):
    info = json.loads((ROOT / plugin_id / 'manifest.json').read_text(encoding='utf-8'))
    if info['id'] != plugin_id or info['api_version'] != 1 or not info['name']:
        raise ValueError('插件 ID、名称或 API 版本不正确')
    for key, ext in [('entry', 'js'), ('template', 'html'), ('style', 'css')]:
        name = info['frontend'][key]
        if not re.fullmatch(r'[\w-]+\.' + ext, name):
            raise ValueError('插件入口文件名不正确')
    return info


def catalog():
    plugins = []
    for plugin_id in BUILTINS:
        try:
            plugins.append(manifest(plugin_id))
        except (OSError, KeyError, TypeError, ValueError):
            logging.exception('跳过不可用的内置插件 %s', plugin_id)
    return plugins


def dispatch(handler, path, query):
    """仅接管注册插件自己的 API 和静态目录。出错时不进入核心路由。"""
    method = handler.command
    if method == 'GET' and path == '/api/plugins':
        handler.send_json(HTTPStatus.OK, {'plugins': catalog()})
        return True
    match = re.fullmatch(r'/(api|plugins)/([\w-]+)/(.*)', path)
    if not match or match[2] not in BUILTINS:
        return False
    kind, plugin_id, relative = match.groups()
    try:
        if kind == 'plugins':
            if method != 'GET' or not re.fullmatch(r'static/[\w-]+\.(?:html|css|js|svg|png)', relative):
                raise ServiceError(HTTPStatus.NOT_FOUND, '未知插件资源')
            target = ROOT / plugin_id / relative
            if target.resolve().parent != (ROOT / plugin_id / 'static').resolve():
                raise ServiceError(HTTPStatus.NOT_FOUND, '未知插件资源')
            handler.serve_file(target)
        elif BUILTINS[plugin_id]:
            plugin = import_module(BUILTINS[plugin_id])
            plugin.handle(handler, relative, query)
        else:
            raise ServiceError(HTTPStatus.NOT_FOUND, '未知插件操作')
    except ServiceError as exc:
        handler.send_error_json(exc.status, exc.message)
    except Exception:
        logging.exception('内置插件 %s 请求失败', plugin_id)
        handler.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, '插件操作失败，请检查本地服务日志')
    return True


def maintain(stop):
    """服务启动和每小时执行各插件可选的临时文件回收，不阻塞备份和启动。"""
    while not stop.is_set():
        for module in BUILTINS.values():
            if module:
                try:
                    cleanup = getattr(import_module(module), 'cleanup', None)
                    if cleanup:
                        cleanup()
                except Exception:
                    logging.exception('插件 %s 临时文件清理失败', module)
        stop.wait(3600)
