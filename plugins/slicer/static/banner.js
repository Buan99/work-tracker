export const BANNER_HEIGHT = 44;

/**
 * 在切片 1 顶部绘制高对比度纯文本文件名横幅（策略 2）。
 */
export function drawFilenameBanner(ctx, width, bannerText, bgRgb) {
  const luma = 0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2];
  const isDarkBg = luma < 128;
  // 与代码底色拉开高对比度
  ctx.fillStyle = isDarkBg ? "#0b1220" : "#111827";
  ctx.fillRect(0, 0, width, BANNER_HEIGHT);

  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(0, BANNER_HEIGHT - 2, width, 2);

  ctx.fillStyle = "#f8fafc";
  ctx.font = '600 18px "JetBrains Mono", Consolas, "Cascadia Code", "Microsoft YaHei", monospace';
  ctx.textBaseline = "middle";
  const label = `File: ${bannerText}`;
  ctx.fillText(label, 16, Math.floor((BANNER_HEIGHT - 2) / 2), Math.max(40, width - 32));
}
