import { decodePngForSlicing, isPngBytes } from "./png-stream.js";

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("PNG 编码失败"));
    }, "image/png");
  });
}

function loadHtmlImage(url, signal) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    const cancel = () => { img.removeAttribute('src'); finish(signal.reason); };
    function finish(error) {
      signal.removeEventListener('abort', cancel);
      img.onload = img.onerror = null;
      if (error) reject(error);
      else resolve(img);
    }
    signal.addEventListener('abort', cancel, { once: true });
    img.onload = () => finish();
    img.onerror = () => finish(new Error("浏览器无法解码该图片"));
    img.src = url;
  });
}

/**
 * 探测超长图在当前浏览器 GPU/Canvas 下是否发生底部截断（全透明）。
 */
function probeImageBottomRenderable(img) {
  if (img.naturalHeight <= 16384) return true;
  try {
    const c = document.createElement("canvas");
    const pw = Math.min(32, img.naturalWidth);
    const ph = Math.min(32, img.naturalHeight);
    c.width = pw;
    c.height = ph;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.clearRect(0, 0, pw, ph);
    ctx.drawImage(img, 0, img.naturalHeight - ph, pw, ph, 0, 0, pw, ph);
    const data = ctx.getImageData(0, 0, pw, ph).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 0) return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

/**
 * 统一图片源抽象：
 * - 普通图 / 32k 内长图：<img> + 分块条带 drawImage（不创建整图大 Canvas）
 * - 超长图触发浏览器高度限制时：自动回退至纯 JS PNG 流式解码
 */
export async function createImageSource(file, signal) {
  signal.throwIfAborted();
  if (file.size > 128 * 1024 * 1024) throw new Error("图片文件超过 128 MiB，请分段导入");
  const objectUrl = URL.createObjectURL(file);
  let img = null;
  let usePngStream = false;

  try {
    img = await loadHtmlImage(objectUrl, signal);
    if (!probeImageBottomRenderable(img)) {
      usePngStream = true;
    }
  } catch (_) {
    usePngStream = true;
  }

  if (usePngStream || signal.aborted) {
    URL.revokeObjectURL(objectUrl);
    signal.throwIfAborted();
    const buf = await file.arrayBuffer();
    signal.throwIfAborted();
    if (!isPngBytes(new Uint8Array(buf))) {
      throw new Error("该超长图超出了浏览器 Canvas 高度上限，且非 PNG 格式，请先转为无损 PNG 后再导入");
    }
    const png = await decodePngForSlicing(buf, signal);
    return {
      width: png.width,
      height: png.height,
      engine: "超长图 PNG 流式解码（绕过 Canvas 高度上限）",
      getBandImageData(x, y, w, h) {
        return png.getBandRGBA(y, h, x, w);
      },
      drawRegionTo(ctx, sx, sy, sw, sh, dx, dy) {
        const band = png.getBandRGBA(sy, sh, sx, sw);
        ctx.putImageData(band, dx, dy);
      },
      dispose() {},
    };
  }

  if (img.naturalWidth > 16384 || img.naturalWidth * img.naturalHeight > 128 * 1024 * 1024) {
    URL.revokeObjectURL(objectUrl);
    throw new Error("图片尺寸过大，请分段导入");
  }
  // 普通/中长图路径：只按需创建小条带临时 Canvas
  const scratch = document.createElement("canvas");
  const sctx = scratch.getContext("2d", { willReadFrequently: true });

  return {
    width: img.naturalWidth,
    height: img.naturalHeight,
    engine: "Canvas 条带直绘",
    getBandImageData(x, y, w, h) {
      const x0 = Math.max(0, Math.floor(x));
      const y0 = Math.max(0, Math.floor(y));
      const bw = Math.max(1, Math.min(img.naturalWidth - x0, Math.floor(w)));
      const bh = Math.max(1, Math.min(img.naturalHeight - y0, Math.floor(h)));
      scratch.width = bw;
      scratch.height = bh;
      sctx.clearRect(0, 0, bw, bh);
      sctx.drawImage(img, x0, y0, bw, bh, 0, 0, bw, bh);
      return sctx.getImageData(0, 0, bw, bh);
    },
    drawRegionTo(ctx, sx, sy, sw, sh, dx, dy) {
      ctx.drawImage(img, sx, sy, sw, sh, dx, dy, sw, sh);
    },
    dispose() {
      URL.revokeObjectURL(objectUrl);
    },
  };
}
