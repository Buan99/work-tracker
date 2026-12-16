// 每张源图只生成一次缩略图，参数变化时只重画标注，不重复读原图像素。
const thumbnails = new WeakMap();

export function renderOverview($, src, cfg, { plan, effectiveHeight }) {
  const overviewBox = $("sl-overview-scroll");
  const meta = $("sl-crop-preview-meta");
  $("sl-crop-preview-wrap").classList.remove("hidden");
  // 缩略缓存与标注 Canvas 合计控制在约 64 MiB 内。
  const previewW = Math.max(1, Math.min(src.width, 460, Math.floor(Math.sqrt(8000000 * src.width / src.height))));
  const scale = previewW / src.width;
  const srcStepY = Math.floor(2000 / scale);
  const bottomY = Math.round(effectiveHeight * scale);
  const tiles = thumbnails.get(src) || [];
  thumbnails.set(src, tiles);
  const scrollTop = overviewBox.scrollTop;
  overviewBox.replaceChildren();
  const tmpCanvas = document.createElement("canvas");
  const tmpCtx = tmpCanvas.getContext("2d");
  for (let sy = 0; sy < src.height; sy += srcStepY) {
    const sh = Math.min(srcStepY, src.height - sy);
    const tileTop = Math.round(sy * scale);
    const tileH = Math.max(1, Math.round((sy + sh) * scale) - tileTop);
    const index = sy / srcStepY;
    if (!tiles[index]) {
      const base = document.createElement("canvas");
      base.width = previewW;
      base.height = tileH;
      const ctx = base.getContext("2d");
      // 用小条带分步把当前块画到缩略 Canvas，避免超长图一次性分配大缓冲
      const stripStep = Math.max(1, Math.min(1024, Math.floor(2000000 / src.width)));
      for (let subY = 0; subY < sh; subY += stripStep) {
        const subH = Math.min(stripStep, sh - subY);
        const band = src.getBandImageData(0, sy + subY, src.width, subH);
        tmpCanvas.width = src.width;
        tmpCanvas.height = subH;
        tmpCtx.putImageData(band, 0, 0);
        const dy = Math.round((sy + subY) * scale) - tileTop;
        const dh = Math.max(1, Math.round((sy + subY + subH) * scale) - tileTop - dy);
        ctx.drawImage(tmpCanvas, 0, 0, src.width, subH, 0, dy, previewW, dh);
      }
      tiles.push(base);
    }
    const tile = document.createElement("canvas");
    tile.width = previewW;
    tile.height = tileH;
    tile.className = "slicer-overview-tile";
    const ctx = tile.getContext("2d");
    ctx.drawImage(tiles[index], 0, 0);
    // 1. 收集垂直方向所有边界点，按小区间计算“完全未被任何切片覆盖”的红色丢弃区域（支持重叠且绝不双倍叠色）
    const tileEnd = Math.min(src.height, sy + sh);
    const yBreaks = new Set([sy, Math.min(tileEnd, effectiveHeight)]);
    for (const seg of plan) {
      if (seg.y1 > sy && seg.y0 < tileEnd) {
        yBreaks.add(Math.max(sy, seg.y0));
        yBreaks.add(Math.min(tileEnd, seg.y1));
      }
    }
    const sortedY = [...yBreaks].sort((a, b) => a - b);
    ctx.fillStyle = "rgba(239, 68, 68, 0.28)";
    for (let k = 0; k < sortedY.length - 1; k++) {
      const yA = sortedY[k];
      const yB = sortedY[k + 1];
      if (yB <= yA || yA >= effectiveHeight) continue;
      const yMid = (yA + yB) * 0.5;
      const ranges = plan.filter(seg => yMid >= seg.y0 && yMid < seg.y1)
        .map(seg => [Math.round(seg.cropLeft * scale), Math.round(seg.cropRight * scale)])
        .sort((a, b) => a[0] - b[0]);
      const top = Math.round(yA * scale) - tileTop;
      const height = Math.round(yB * scale) - tileTop - top;
      let edge = 0;
      for (const [left, right] of ranges) {
        if (left > edge) ctx.fillRect(edge, top, left - edge, height);
        edge = Math.max(edge, right);
      }
      if (previewW > edge) ctx.fillRect(edge, top, previewW - edge, height);
    }

    // 2. 黄色底部裁空遮罩与黄线
    if (effectiveHeight < src.height) {
      const localBottom = bottomY - tileTop;
      if (localBottom < tileH) {
        const fillTop = Math.max(0, localBottom);
        ctx.fillStyle = "rgba(245, 158, 11, 0.28)";
        ctx.fillRect(0, fillTop, previewW, tileH - fillTop);
      }
      if (localBottom >= 0 && localBottom <= tileH) {
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, localBottom + 0.5);
        ctx.lineTo(previewW, localBottom + 0.5);
        ctx.stroke();
      }
    }

    // 3. 为每个切片绘制完整的独立矩形框（奇数蓝 #38bdf8 / 偶数绿 #22c55e），重叠区与各自宽度一目了然
    plan.forEach((seg, idx) => {
      if (seg.y1 <= sy || seg.y0 >= tileEnd) return;
      const py0 = Math.round(seg.y0 * scale) - tileTop;
      const py1 = Math.round(seg.y1 * scale) - tileTop;
      const drawTop = Math.max(-2, py0);
      const drawBot = Math.min(tileH + 2, py1);
      if (drawBot <= drawTop) return;

      const isOdd = idx % 2 === 0;
      const color = isOdd ? "#38bdf8" : "#22c55e";
      // 偶数片左右各微缩 1.5px 避免边界完全重合看不清
      const inset = isOdd ? 0 : 2;
      const slx = Math.round(seg.cropLeft * scale) + inset;
      const srx = Math.max(slx + 4, Math.round(seg.cropRight * scale) - inset);

      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      // 左边线 & 右边线
      ctx.beginPath();
      ctx.moveTo(slx + 0.5, drawTop);
      ctx.lineTo(slx + 0.5, drawBot);
      ctx.moveTo(srx - 0.5, drawTop);
      ctx.lineTo(srx - 0.5, drawBot);
      ctx.stroke();

      // 顶边线（完整覆盖该切片 y0）
      if (py0 >= 0 && py0 <= tileH) {
        ctx.beginPath();
        ctx.moveTo(slx, py0 + 0.5);
        ctx.lineTo(srx, py0 + 0.5);
        ctx.stroke();
      }
      // 底边线（完整覆盖该切片 y1）
      if (py1 >= 0 && py1 <= tileH) {
        ctx.beginPath();
        ctx.moveTo(slx, py1 - 0.5);
        ctx.lineTo(srx, py1 - 0.5);
        ctx.stroke();
      }

      // 切片编号徽章放在该切片左上角（偶数片略微右移避免与上一片重叠）
      if (py0 >= 0 && py0 <= tileH - 16) {
        const tag = `#${idx + 1}`;
        const bx = slx + 4;
        const by = py0 + 4;
        ctx.fillStyle = "rgba(15, 23, 42, 0.9)";
        ctx.fillRect(bx, by, 30, 16);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.strokeRect(bx + 0.5, by + 0.5, 29, 15);
        ctx.fillStyle = color;
        ctx.font = "600 11px ui-monospace, Consolas, monospace";
        ctx.textBaseline = "middle";
        ctx.fillText(tag, bx + 5, by + 8);
      }
    });
    overviewBox.appendChild(tile);
  }
  overviewBox.scrollTop = scrollTop;
  const widths = plan.map((s) => s.cropWidth);
  const minW = Math.min(...widths);
  const maxW = Math.max(...widths);
  const avgW = Math.round(widths.reduce((a, b) => a + b, 0) / Math.max(1, widths.length));
  const widthDesc =
    cfg.cropMode === "auto-per-slice" && minW !== maxW
      ? `逐块宽 ${minW}–${maxW} px（均 ${avgW}）`
      : `有效宽 ${minW} px`;
  const savedW = Math.round((1 - avgW / src.width) * 100);
  const savedH = Math.round((1 - effectiveHeight / src.height) * 100);
  meta.textContent = `原图 ${src.width}×${src.height} → ${widthDesc} × 高 ${effectiveHeight}（均横裁 ${savedW}%，底裁 ${savedH}%，预计 ${plan.length} 片）· ${src.engine}`;
}

export function scrollToSlice($, y, width) {
  const box = $("sl-overview-scroll");
  const first = box.firstElementChild;
  if (!first) return;
  const top = Math.max(0, Math.round(y * first.clientWidth / width) - 24);
  if (Math.abs(box.scrollTop - top) > 40) box.scrollTo({ top, behavior: "smooth" });
}
