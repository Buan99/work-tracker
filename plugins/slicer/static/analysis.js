/**
 * 估算代码区主背景色（按 8 量化桶统计高频颜色，抗轻微抗锯齿与滚动条干扰）。
 */
function estimateBackgroundColor(imageData) {
  const { data, width, height } = imageData;
  const buckets = new Map();
  const stepX = Math.max(1, Math.floor(width / 240));
  const stepY = Math.max(1, Math.floor(height / 80));

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * 4;
      const r = data[idx] >> 3;
      const g = data[idx + 1] >> 3;
      const b = data[idx + 2] >> 3;
      const key = (r << 10) | (g << 5) | b;
      const entry = buckets.get(key);
      if (entry) {
        entry.count++;
        entry.sr += data[idx];
        entry.sg += data[idx + 1];
        entry.sb += data[idx + 2];
      } else {
        buckets.set(key, { count: 1, sr: data[idx], sg: data[idx + 1], sb: data[idx + 2] });
      }
    }
  }

  let best = { count: 0, sr: 30, sg: 30, sb: 30 };
  for (const e of buckets.values()) {
    if (e.count > best.count) best = e;
  }
  const n = Math.max(1, best.count);
  return [Math.round(best.sr / n), Math.round(best.sg / n), Math.round(best.sb / n)];
}

// 原图只扫描一次。逐行保留左右边界和内容密度；单像素标点也参与裁边与底部检测。
export function analyze(src) {
  const { width, height } = src;
  const mid = Math.floor(height * 0.4);
  const bg = estimateBackgroundColor(src.getBandImageData(0, mid, width, Math.min(200, height - mid)));
  const left = new Uint32Array(height).fill(width);
  const right = new Uint32Array(height);
  const ink = new Uint32Array(height);
  let bottom = 0;
  const step = Math.max(1, Math.min(1024, Math.floor(2000000 / width)));
  for (let sy = 0; sy < height; sy += step) {
    const h = Math.min(step, height - sy);
    const { data } = src.getBandImageData(0, sy, width, h);
    let i = 0;
    for (let y = sy; y < sy + h; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        const diff = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
        if (diff <= 6 && data[i + 3] === 255) continue;
        if (!ink[y]++) left[y] = x;
        right[y] = x + 1;
      }
      if (ink[y]) bottom = y + 1;
    }
  }
  return { width, height, bg, left, right, ink, bottom };
}

export function bounds(rows, start = 0, end = rows.height, padding = 16, minWidth = 0) {
  let left = rows.width;
  let right = 0;
  for (let y = start; y < end; y++) {
    left = Math.min(left, rows.left[y]);
    right = Math.max(right, rows.right[y]);
  }
  if (right <= left) return { left: 0, right: rows.width, width: rows.width };
  left = Math.max(0, left - padding);
  right = Math.min(rows.width, Math.max(right + padding, left + minWidth));
  left = Math.max(0, Math.min(left, right - minWidth));
  return { left, right, width: right - left };
}
