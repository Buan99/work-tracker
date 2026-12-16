// 纯原生 JS PNG 解码器（基于浏览器内置 DecompressionStream），用于超长图超过 GPU/Canvas 高度上限时的兜底读取。

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export function isPngBytes(u8) {
  if (!u8 || u8.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (u8[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

// 从解压流逐行读取并原位反滤波。只保留可供切片随机访问的像素，不合并整份解压流。
async function readPixels(chunks, height, stride, bpp, signal) {
  if (typeof DecompressionStream === "undefined") throw new Error("浏览器不支持 PNG 流式解码");
  if (height * stride > 512 * 1024 * 1024) throw new Error("PNG 像素数据超过 512 MiB，请分段导入");
  const rawPixels = new Uint8Array(height * stride);
  const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream("deflate"), { signal }).getReader();
  const prev = new Uint8Array(stride);
  let row = 0, offset = 0, ftype = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let i = 0;
      while (i < value.length) {
        if (row === height) throw new Error("PNG 额外像素数据");
        if (!offset) {
          ftype = value[i++];
          offset = 1;
        }
        const count = Math.min(value.length - i, stride + 1 - offset);
        const pixels = rawPixels.subarray(row * stride, (row + 1) * stride);
        pixels.set(value.subarray(i, i + count), offset - 1);
        offset += count;
        i += count;
        if (offset === stride + 1) {
          unfilter(pixels, prev, bpp, ftype);
          prev.set(pixels);
          row++;
          offset = 0;
        }
      }
    }
    if (row !== height) throw new Error("PNG 像素流长度异常");
    return rawPixels;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function unfilter(rowOut, prev, bpp, ftype) {
  const stride = rowOut.length;
  if (ftype === 0) return;
  if (ftype === 1) {
    for (let i = 0; i < stride; i++) {
      rowOut[i] = (rowOut[i] + (i >= bpp ? rowOut[i - bpp] : 0)) & 0xff;
    }
  } else if (ftype === 2) {
    for (let i = 0; i < stride; i++) {
      rowOut[i] = (rowOut[i] + prev[i]) & 0xff;
    }
  } else if (ftype === 3) {
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? rowOut[i - bpp] : 0;
      rowOut[i] = (rowOut[i] + ((left + prev[i]) >> 1)) & 0xff;
    }
  } else if (ftype === 4) {
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? rowOut[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      rowOut[i] = (rowOut[i] + paeth(left, up, upLeft)) & 0xff;
    }
  } else {
    throw new Error(`未知 PNG 滤镜类型: ${ftype}`);
  }
}

/**
 * 解码非交错 8-bit PNG（支持 Grayscale / RGB / Palette / Gray+Alpha / RGBA），
 * 返回轻量对象：{ width, height, getBandRGBA(yStart, bandHeight) }。
 */
export async function decodePngForSlicing(arrayBuffer, signal) {
  const u8 = new Uint8Array(arrayBuffer);
  if (!isPngBytes(u8)) {
    throw new Error("非 PNG 格式，无法启用超长图流式解码兜底");
  }
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let ended = false;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  while (pos + 8 <= u8.length) {
    const len = view.getUint32(pos, false);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    pos += 8;
    if (pos + len + 4 > u8.length) throw new Error("PNG 数据块不完整");
    const data = u8.subarray(pos, pos + len);
    pos += len + 4; // data + CRC

    if (type === "IHDR") {
      if (len !== 13 || pos !== 33 || data[10] !== 0 || data[11] !== 0) throw new Error("PNG 图像头无效");
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0, false);
      height = dv.getUint32(4, false);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      if (interlace !== 0) {
        throw new Error("暂不支持交错 PNG 的流式兜底解码");
      }
      if (bitDepth !== 8 || ![0, 2, 3, 4, 6].includes(colorType)) {
        throw new Error(`暂不支持该 PNG 色彩格式 (depth=${bitDepth}, type=${colorType})`);
      }
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      ended = true;
      break;
    }
  }

  if (!width || !height || !idatChunks.length || !ended || (colorType === 3 && !palette?.length)) {
    throw new Error("PNG 文件结构不完整");
  }

  const bppMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  const stride = width * bpp;
  const rawPixels = await readPixels(idatChunks, height, stride, bpp, signal);

  const transparent = trns && new DataView(trns.buffer, trns.byteOffset, trns.byteLength);
  const grayKey = colorType === 0 && transparent?.byteLength === 2 ? transparent.getUint16(0) : -1;
  const rgbKey = colorType === 2 && transparent?.byteLength === 6
    ? [0, 2, 4].map(i => transparent.getUint16(i)) : [];

  function getBandRGBA(yStart, bandHeight, xStart = 0, bandWidth = width) {
    const y0 = Math.max(0, Math.min(height, Math.floor(yStart)));
    const h = Math.max(0, Math.min(height - y0, Math.floor(bandHeight)));
    const x0 = Math.max(0, Math.min(width, Math.floor(xStart)));
    const w = Math.max(0, Math.min(width - x0, Math.floor(bandWidth)));
    const rgba = new Uint8ClampedArray(w * h * 4);

    let dst = 0;
    for (let dy = 0; dy < h; dy++) {
      const rowBase = (y0 + dy) * stride;
      if (colorType === 6) {
        const slice = rawPixels.subarray(rowBase + x0 * 4, rowBase + (x0 + w) * 4);
        rgba.set(slice, dst);
        dst += w * 4;
      } else if (colorType === 2) {
        let s = rowBase + x0 * 3;
        for (let dx = 0; dx < w; dx++) {
          const r = rawPixels[s++], g = rawPixels[s++], b = rawPixels[s++];
          rgba[dst++] = r;
          rgba[dst++] = g;
          rgba[dst++] = b;
          rgba[dst++] = r === rgbKey[0] && g === rgbKey[1] && b === rgbKey[2] ? 0 : 255;
        }
      } else if (colorType === 0) {
        let s = rowBase + x0;
        for (let dx = 0; dx < w; dx++) {
          const g = rawPixels[s++];
          rgba[dst++] = g;
          rgba[dst++] = g;
          rgba[dst++] = g;
          rgba[dst++] = g === grayKey ? 0 : 255;
        }
      } else if (colorType === 4) {
        let s = rowBase + x0 * 2;
        for (let dx = 0; dx < w; dx++) {
          const g = rawPixels[s++];
          const a = rawPixels[s++];
          rgba[dst++] = g;
          rgba[dst++] = g;
          rgba[dst++] = g;
          rgba[dst++] = a;
        }
      } else if (colorType === 3 && palette) {
        let s = rowBase + x0;
        for (let dx = 0; dx < w; dx++) {
          const idx = rawPixels[s++];
          rgba[dst++] = palette[idx * 3] ?? 0;
          rgba[dst++] = palette[idx * 3 + 1] ?? 0;
          rgba[dst++] = palette[idx * 3 + 2] ?? 0;
          rgba[dst++] = trns && idx < trns.length ? trns[idx] : 255;
        }
      }
    }
    return new ImageData(rgba, w, h);
  }

  return { width, height, getBandRGBA };
}
