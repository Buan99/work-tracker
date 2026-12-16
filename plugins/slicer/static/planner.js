import { bounds } from './analysis.js';

export function readNumber(value, fallback, min, max) {
  const n = value === '' ? fallback : Number(value);
  return Math.max(min, Math.min(max, Number.isFinite(n) ? Math.round(n) : fallback));
}

function horizontal(rows, cfg) {
  const { width } = rows;
  if (cfg.cropMode === 'none') return { left: 0, right: width, width };
  if (cfg.cropMode !== 'manual') return bounds(rows);
  const min = Math.min(width, 64);
  const left = Math.min(width - min, cfg.manualLeft);
  const right = Math.max(left + min, width - cfg.manualRight);
  return { left, right, width: right - left };
}

function seam(rows, target, min, max, radius) {
  let best = target;
  let score = Infinity;
  for (let y = Math.max(min, target - radius); y <= Math.min(max, target + radius); y++) {
    const dirty = rows.ink[y] + (rows.ink[y - 1] || 0) + (rows.ink[y + 1] || 0);
    const value = dirty / rows.width + Math.abs(y - target) / radius * 0.015;
    if (value < score) {
      best = y;
      score = value;
    }
  }
  return best;
}

export function buildSlicePlan(rows, cfg) {
  const plan = [];
  const crop = horizontal(rows, cfg);
  const effectiveHeight = cfg.cropMode === 'none' || !rows.bottom
    ? rows.height : Math.min(rows.height, rows.bottom + 24);
  const aspect = cfg.deliveryMode === 'pdf' ? 1.15 : 1.35;
  const targetH = Math.min(cfg.targetHeight, Math.max(360, Math.round(crop.width * aspect)));
  const overlap = Math.min(cfg.overlap, Math.floor(targetH * 0.15));
  let y = 0;
  while (y < effectiveHeight) {
    if (plan.length >= 500) throw new Error('超过 500 张切片，未导出。请增大目标高度、减少重叠或分段导入。');
    const header = plan.length ? 0 : cfg.headerHeight;
    const target = y + targetH + header;
    let end = target;
    if (target >= effectiveHeight - Math.max(80, Math.floor(targetH * 0.18))) {
      end = effectiveHeight;
    } else if (cfg.smartSeam) {
      end = seam(rows, target, y + header + 200, effectiveHeight - 1, 80);
    }
    const area = cfg.cropMode === 'auto-per-slice' ? bounds(rows, y, end, 20, 360) : crop;
    plan.push({ y0: y, y1: end, cropLeft: area.left, cropRight: area.right, cropWidth: area.width,
      addBanner: !plan.length && Boolean(cfg.bannerText) });
    if (end === effectiveHeight) break;
    // 零重叠时相邻两片共享同一条缝，禁止上边缘二次寻缝造成重叠或缺口。
    const next = cfg.smartSeam && overlap ? seam(rows, end - overlap, y + header + 1, end - 1, 18) : end - overlap;
    if (next <= y || next > end) throw new Error('无法完整覆盖原图，请检查切片参数');
    y = next;
  }
  if (plan.at(-1)?.y1 !== effectiveHeight) throw new Error('切片未覆盖全部内容，已取消导出');
  return { plan, effectiveHeight, crop };
}
