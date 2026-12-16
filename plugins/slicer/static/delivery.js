import { canvasToPngBlob } from './source.js';
import { BANNER_HEIGHT, drawFilenameBanner } from './banner.js';

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

export async function writeSlices(ctx, src, rows, plan, cfg, signal, progress) {
  const canvas = document.createElement('canvas');
  const out = canvas.getContext('2d');
  let session;
  try {
    // 不取消创建请求本身：若状态在响应前改变，仍能拿到 ID 回收刚创建的目录。
    session = await ctx.api('session', { method: 'POST', json: {} });
    const slices = [];
    for (const [i, seg] of plan.entries()) {
      signal.throwIfAborted();
      const h = seg.y1 - seg.y0;
      const banner = seg.addBanner ? BANNER_HEIGHT : 0;
      canvas.width = seg.cropWidth;
      canvas.height = h + banner;
      if (seg.addBanner) drawFilenameBanner(out, canvas.width, cfg.bannerText, rows.bg);
      src.drawRegionTo(out, seg.cropLeft, seg.y0, seg.cropWidth, h, 0, banner);
      progress(`正在写入切片 ${i + 1} / ${plan.length}…`);
      const blob = await canvasToPngBlob(canvas);
      signal.throwIfAborted();
      const name = String(i + 1).padStart(3, '0') + '.png';
      const data = await ctx.api(`session/${session.session_id}/slice`, {
        method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Slice-Name': name }, body: blob, signal,
      });
      slices.push({ ...data, width: canvas.width, height: canvas.height, y0: seg.y0, y1: seg.y1 });
    }
    signal.throwIfAborted();
    const batches = [];
    for (let i = 0; i < slices.length; i += cfg.batchSize) {
      batches.push(slices.slice(i, i + cfg.batchSize).map(s => s.filename));
    }
    return { session, slices, batches, next: 0, copied: new Set(), copying: false, exporting: false };
  } catch (error) {
    if (session) ctx.api(`session/${session.session_id}`, { method: 'DELETE' }).catch(() => {});
    throw error;
  } finally {
    canvas.width = canvas.height = 0;
  }
}
