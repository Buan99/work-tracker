from __future__ import annotations

import struct
import zlib
from http import HTTPStatus
from typing import Iterable

from backend.services import ServiceError
from .sessions import PNG_SIGNATURE, SLICE_NAME_RE, SLICER_LOCK, _resolve_session_dir

# ---------- 纯 Python 标准库无损 PNG -> 单 PDF（一页一图、贴合像素尺寸） ----------


def _paeth_predictor(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png_to_rgb(raw_png: bytes) -> tuple[int, int, bytes]:
    """纯标准库无损解码 8-bit RGB / RGBA / Grayscale PNG 为原始 RGB 字节流。"""
    if not raw_png.startswith(PNG_SIGNATURE):
        raise ServiceError(HTTPStatus.BAD_REQUEST, "无效 PNG 文件头")

    pos = 8
    width = height = bit_depth = color_type = interlace = 0
    idat_parts: list[bytes] = []

    while pos + 8 <= len(raw_png):
        chunk_len, chunk_type = struct.unpack(">I4s", raw_png[pos : pos + 8])
        pos += 8
        chunk_data = raw_png[pos : pos + chunk_len]
        pos += chunk_len + 4  # skip data + CRC
        if chunk_type == b"IHDR":
            if len(chunk_data) != 13:
                raise ServiceError(HTTPStatus.BAD_REQUEST, "PNG 图像头不完整")
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", chunk_data)
            if comp != 0 or filt != 0 or interlace != 0:
                raise ServiceError(HTTPStatus.BAD_REQUEST, "暂不支持交错或非标准压缩 PNG")
            if bit_depth != 8 or color_type not in {0, 2, 6}:
                raise ServiceError(HTTPStatus.BAD_REQUEST, f"暂不支持的 PNG 像素格式 (depth={bit_depth}, type={color_type})")
        elif chunk_type == b"IDAT":
            idat_parts.append(chunk_data)
        elif chunk_type == b"IEND":
            break

    if width <= 0 or height <= 0 or not idat_parts:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "PNG 数据不完整")

    bpp = {0: 1, 2: 3, 6: 4}[color_type]
    stride = width * bpp
    expected_len = height * (stride + 1)
    if expected_len > 128 * 1024 * 1024:
        raise ServiceError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "单张 PNG 解压后超过 128 MiB")
    decoder = zlib.decompressobj()
    try:
        decompressed = decoder.decompress(b"".join(idat_parts), expected_len + 1)
    except zlib.error as exc:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "无效的 PNG 压缩数据") from exc
    if len(decompressed) != expected_len or not decoder.eof:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "PNG 像素流长度异常")

    prev_row = bytearray(stride)
    rgb_out = bytearray(width * height * 3)
    out_offset = 0
    src_offset = 0

    for _ in range(height):
        ftype = decompressed[src_offset]
        src_offset += 1
        raw_row = decompressed[src_offset : src_offset + stride]
        src_offset += stride
        cur = bytearray(stride)

        if ftype == 0:  # None
            cur[:] = raw_row
        elif ftype == 1:  # Sub
            for i in range(stride):
                left = cur[i - bpp] if i >= bpp else 0
                cur[i] = (raw_row[i] + left) & 0xFF
        elif ftype == 2:  # Up
            for i in range(stride):
                cur[i] = (raw_row[i] + prev_row[i]) & 0xFF
        elif ftype == 3:  # Average
            for i in range(stride):
                left = cur[i - bpp] if i >= bpp else 0
                cur[i] = (raw_row[i] + ((left + prev_row[i]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(stride):
                left = cur[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                up_left = prev_row[i - bpp] if i >= bpp else 0
                cur[i] = (raw_row[i] + _paeth_predictor(left, up, up_left)) & 0xFF
        else:
            raise ServiceError(HTTPStatus.BAD_REQUEST, f"未知 PNG 滤镜类型: {ftype}")

        prev_row = cur

        if color_type == 2:
            rgb_out[out_offset : out_offset + stride] = cur
            out_offset += stride
        elif color_type == 6:
            # RGBA -> RGB（无损直取不透明像素，半透明按白色底混合）
            for x in range(0, stride, 4):
                a = cur[x + 3]
                if a == 255:
                    rgb_out[out_offset] = cur[x]
                    rgb_out[out_offset + 1] = cur[x + 1]
                    rgb_out[out_offset + 2] = cur[x + 2]
                else:
                    inv = 255 - a
                    rgb_out[out_offset] = (cur[x] * a + 255 * inv) // 255
                    rgb_out[out_offset + 1] = (cur[x + 1] * a + 255 * inv) // 255
                    rgb_out[out_offset + 2] = (cur[x + 2] * a + 255 * inv) // 255
                out_offset += 3
        else:  # color_type == 0 (Grayscale)
            for g in cur:
                rgb_out[out_offset] = g
                rgb_out[out_offset + 1] = g
                rgb_out[out_offset + 2] = g
                out_offset += 3

    return width, height, bytes(rgb_out)


def build_lossless_pdf(png_list: Iterable[bytes]) -> bytes:
    """将一组无损 PNG 封装为严格一页一图、页面贴合像素尺寸、零边距的无损 PDF（FlateDecode）。"""
    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    # 1: Catalog, 2: Pages（先占位，最后回填）
    add_obj(b"")
    add_obj(b"")

    page_ids: list[int] = []
    # 96 DPI -> 1 px = 0.75 pt，保证页面宽高比与像素严格一致且无白边
    px_to_pt = 0.75

    total = 0
    for raw_png in png_list:
        w, h, rgb_bytes = decode_png_to_rgb(raw_png)
        compressed_rgb = zlib.compress(rgb_bytes, level=6)
        total += len(compressed_rgb)
        if total > 256 * 1024 * 1024:
            raise ServiceError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "PDF 图像数据超过 256 MiB，请减少切片或分段导出")
        w_pt = round(w * px_to_pt, 3)
        h_pt = round(h * px_to_pt, 3)

        img_id = add_obj(
            (
                f"<< /Type /XObject /Subtype /Image /Width {w} /Height {h} "
                f"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode "
                f"/Length {len(compressed_rgb)} >>\nstream\n"
            ).encode("ascii")
            + compressed_rgb
            + b"\nendstream"
        )

        content_stream = f"q\n{w_pt} 0 0 {h_pt} 0 0 cm\n/Im0 Do\nQ\n".encode("ascii")
        content_id = add_obj(
            f"<< /Length {len(content_stream)} >>\nstream\n".encode("ascii")
            + content_stream
            + b"\nendstream"
        )

        page_id = add_obj(
            (
                f"<< /Type /Page /Parent 2 0 R "
                f"/MediaBox [0 0 {w_pt} {h_pt}] "
                f"/Resources << /XObject << /Im0 {img_id} 0 R >> >> "
                f"/Contents {content_id} 0 R >>"
            ).encode("ascii")
        )
        page_ids.append(page_id)

    if not page_ids:
        raise ServiceError(HTTPStatus.BAD_REQUEST, "当前会话没有任何切片可导出")
    kids_str = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[1] = f"<< /Type /Pages /Kids [{kids_str}] /Count {len(page_ids)} >>".encode("ascii")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for idx, obj in enumerate(objects, start=1):
        offsets.append(len(out))
        out.extend(f"{idx} 0 obj\n".encode("ascii"))
        out.extend(obj)
        out.extend(b"\nendobj\n")

    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))

    out.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(out)


def export_session_pdf(session_id: str) -> tuple[str, bytes]:
    """按补零文件名顺序读取会话中的全部切片并无损打包为 PDF。"""
    with SLICER_LOCK:
        session_dir = _resolve_session_dir(session_id)
        slice_files = sorted(
            [p for p in session_dir.iterdir() if not p.is_symlink() and p.is_file() and SLICE_NAME_RE.fullmatch(p.name)],
            key=lambda p: p.name,
        )
        if not slice_files:
            raise ServiceError(HTTPStatus.BAD_REQUEST, "当前会话没有切片文件")

    def read_slices():
        for path in slice_files:
            with SLICER_LOCK:
                raw = path.read_bytes()
            yield raw

    pdf_bytes = build_lossless_pdf(read_slices())
    filename = f"code-slices-{session_id}.pdf"
    return filename, pdf_bytes
