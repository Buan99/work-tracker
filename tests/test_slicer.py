import json
import os
import time
import struct
import threading
import urllib.error
import urllib.request
import zlib
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from backend import config, http_handler, plugin_manager
from plugins.slicer import clipboard, pdf, sessions
from backend.services import ServiceError


def _make_png(width: int, height: int, color_type: int, rows: list[bytes], filter_type: int = 0) -> bytes:
    """用纯标准库构造标准 8-bit PNG 测试图。"""
    def chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I4s", len(data), ctype) + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    raw = b"".join(bytes([filter_type]) + row for row in rows)
    idat = zlib.compress(raw)
    return sessions.PNG_SIGNATURE + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


class SlicerTest(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.slicer_root = Path(tmp.name) / "tmp" / "slicer"
        p = patch.object(config, "TMP_DIR", self.slicer_root.parent)
        p.start()
        self.addCleanup(p.stop)

    def test_session_isolation_and_validation(self):
        s1 = sessions.create_session()
        png = _make_png(4, 2, 2, [bytes([10, 20, 30] * 4)] * 2)
        saved = sessions.save_slice(s1["session_id"], "001.png", png)
        self.assertEqual(saved["filename"], "001.png")
        self.assertTrue(Path(saved["path"]).is_file())

        # 非法文件名与非 PNG 头必须拒绝
        with self.assertRaises(ServiceError):
            sessions.save_slice(s1["session_id"], "../evil.png", png)
        with self.assertRaises(ServiceError):
            sessions.save_slice(s1["session_id"], "002.png", b"NOT_A_PNG")

        # 新建会话不影响其他窗口的结果
        s2 = sessions.create_session()
        self.assertNotEqual(s1["session_id"], s2["session_id"])
        self.assertTrue((self.slicer_root / s1["session_id"]).exists())
        self.assertTrue((self.slicer_root / s2["session_id"]).is_dir())

    def test_expires_only_idle_sessions(self):
        idle, active = [Path(sessions.create_session()['dir']) for _ in range(2)]
        unknown = self.slicer_root / 'do-not-delete'
        unknown.mkdir()
        old = time.time() - 25 * 3600
        for path in (idle, active, unknown):
            os.utime(path, (old, old))
        sessions.save_slice(active.name, '001.png', _make_png(1, 1, 2, [b'abc']))
        sessions.expire_sessions()
        self.assertFalse(idle.exists())
        self.assertTrue(active.exists())
        self.assertTrue(unknown.exists())

    def test_png_decode_and_lossless_pdf(self):
        # 构造 RGB (None filter) + RGBA (Sub filter) 两张不同尺寸切片
        rgb_png = _make_png(4, 3, 2, [bytes([12, 34, 56] * 4)] * 3, filter_type=0)
        # Sub filter: 第一像素 [100, 150, 200, 255]，后续差值为 0 保持相同颜色
        sub_row = bytes([100, 150, 200, 255] + [0, 0, 0, 0] * 5)
        rgba_png = _make_png(6, 4, 6, [sub_row] * 4, filter_type=1)

        w1, h1, rgb1 = pdf.decode_png_to_rgb(rgb_png)
        self.assertEqual((w1, h1), (4, 3))
        self.assertEqual(rgb1[:3], bytes([12, 34, 56]))

        w2, h2, rgb2 = pdf.decode_png_to_rgb(rgba_png)
        self.assertEqual((w2, h2), (6, 4))
        self.assertEqual(rgb2[:6], bytes([100, 150, 200, 100, 150, 200]))

        s = sessions.create_session()
        sessions.save_slice(s["session_id"], "001.png", rgb_png)
        sessions.save_slice(s["session_id"], "002.png", rgba_png)

        pdf_name, pdf_bytes = pdf.export_session_pdf(s["session_id"])
        self.assertTrue(pdf_name.endswith(".pdf"))
        self.assertTrue(pdf_bytes.startswith(b"%PDF-1.4\n"))
        self.assertIn(b"/Count 2", pdf_bytes)
        self.assertIn(b"/MediaBox [0 0 3.0 2.25]", pdf_bytes)
        self.assertIn(b"/MediaBox [0 0 4.5 3.0]", pdf_bytes)
        self.assertIn(b"/Filter /FlateDecode", pdf_bytes)
        self.assertTrue(pdf_bytes.endswith(b"%%EOF\n"))

    def test_cf_hdrop_payload_unicode_paths(self):
        paths = [
            r"C:\Users\DemoUser\同步盘 - 测试目录\work-tracker\data\tmp\slicer\001.png",
            r"C:\Users\DemoUser\同步盘 - 测试目录\work-tracker\data\tmp\slicer\002.png",
        ]
        payload = clipboard.build_cf_hdrop_payload(paths)
        p_files, x, y, f_nc, f_wide = struct.unpack("<IiiiI", payload[:20])
        self.assertEqual((p_files, x, y, f_nc, f_wide), (20, 0, 0, 0, 1))
        decoded = payload[20:].decode("utf-16le")
        self.assertEqual(decoded, "\0".join(paths) + "\0\0")

    def test_http_slicer_endpoints(self):
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), http_handler.WorkTrackerHandler)
        port = httpd.server_address[1]
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        self.addCleanup(httpd.shutdown)
        self.addCleanup(httpd.server_close)

        base = f"http://127.0.0.1:{port}"
        with urllib.request.urlopen(f"{base}/api/plugins") as resp:
            self.assertEqual(json.load(resp)['plugins'][0]['id'], 'slicer')
        with urllib.request.urlopen(f"{base}/plugins/slicer/static/main.js") as resp:
            self.assertIn('text/javascript', resp.headers['Content-Type'])
        for path in ('/plugins/slicer/plugin.py', '/plugins/slicer/static/%2e%2e/plugin.py', '/plugins/other/static/main.js'):
            with self.assertRaises(urllib.error.HTTPError) as err:
                urllib.request.urlopen(base + path)
            self.assertEqual(err.exception.code, 404)
            err.exception.close()
        req = urllib.request.Request(
            f"{base}/api/slicer/session",
            data=json.dumps({"clear_previous": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 201)
            sid = json.loads(resp.read().decode("utf-8"))["session_id"]

        png = _make_png(8, 4, 2, [bytes([25, 35, 45] * 8)] * 4)
        up_req = urllib.request.Request(
            f"{base}/api/slicer/session/{sid}/slice?filename=001.png",
            data=png,
            headers={"Content-Type": "image/png", "X-Slice-Name": "001.png"},
            method="POST",
        )
        with urllib.request.urlopen(up_req) as resp:
            self.assertEqual(resp.status, 201)
            up_data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(up_data["filename"], "001.png")

        with urllib.request.urlopen(f"{base}/api/slicer/session/{sid}/slice/001.png") as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.read(), png)

        with urllib.request.urlopen(f"{base}/api/slicer/session/{sid}/pdf") as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("Content-Type"), "application/pdf")
            self.assertTrue(resp.read().startswith(b"%PDF-1.4\n"))

        with urllib.request.urlopen(req) as resp:
            self.assertNotEqual(json.load(resp)['session_id'], sid)
        # 旧客户端传 clear_previous=true，也不会删除另一实例的切片。
        with urllib.request.urlopen(f"{base}/api/slicer/session/{sid}/pdf") as resp:
            self.assertEqual(resp.status, 200)

        with patch.object(plugin_manager, 'import_module', side_effect=ImportError('missing plugin')):
            with self.assertLogs(level='ERROR'), self.assertRaises(urllib.error.HTTPError) as err:
                urllib.request.urlopen(req)
            self.assertEqual(err.exception.code, 500)
            err.exception.close()
            with urllib.request.urlopen(f"{base}/") as resp:
                self.assertEqual(resp.status, 200)

        del_req = urllib.request.Request(f"{base}/api/slicer/session/{sid}", method="DELETE")
        with urllib.request.urlopen(del_req) as resp:
            self.assertEqual(resp.status, 200)
