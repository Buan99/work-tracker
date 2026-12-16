import { analyze, bounds } from './analysis.js';
import { buildSlicePlan, readNumber } from './planner.js';
import { renderOverview, scrollToSlice } from './preview.js';
import { createImageSource } from './source.js';
import { formatBytes, writeSlices } from './delivery.js';

export function createPlugin(ctx) {
  const { root, ui } = ctx;
  const $ = id => root.querySelector(`#${id}`);
  const status = text => { $('sl-status').textContent = text; };
  const events = new AbortController();
  let source, rows, file, loading, slicing, result, timer;
  let active = false;
  const on = (target, name, fn) => target.addEventListener(name, fn, { signal: events.signal });

  function getConfig() {
    const value = id => $(`sl-${id}`).value;
    const number = (id, fallback, min, max) => readNumber(value(id), fallback, min, max);
    const nameStrategy = value('name-strategy');
    const name = file?.name.replace(/\.[^.]+$/, '');
    return {
      deliveryMode: value('delivery-mode'), nameStrategy,
      headerHeight: nameStrategy === 'topbar' ? number('header-height', 44, 0, 200) : 0,
      bannerText: nameStrategy === 'banner'
        ? value('file-label').trim() || ($('sl-auto-filename').checked ? name : '') : '',
      cropMode: value('crop-mode'),
      manualLeft: number('crop-left', 0, 0, source.width),
      manualRight: number('crop-right', 0, 0, source.width),
      targetHeight: number('target-height', 1000, 300, 2400),
      overlap: number('overlap', 60, 0, 200),
      batchSize: number('batch-size', 10, 1, 10),
      smartSeam: $('sl-smart-seam').checked,
    };
  }

  function invalidate() {
    clearTimeout(timer);
    slicing?.abort();
    slicing = null;
    result = null;
    $('sl-results').classList.add('hidden');
    $('sl-btn-export-pdf').disabled = $('sl-btn-copy-next').disabled = true;
    $('sl-batch-list').replaceChildren();
    $('sl-summary').replaceChildren();
    $('sl-summary-dir').textContent = $('sl-batch-feedback').textContent = '';
    $('sl-after-title').textContent = '切分结果预览';
    $('sl-grid').textContent = '点击「开始切分」生成当前配置的切片。';
  }

  function preview() {
    if (!rows) return;
    const cfg = getConfig();
    try {
      renderOverview($, source, cfg, buildSlicePlan(rows, cfg));
      $('sl-btn-run').disabled = Boolean(slicing);
      status('核对裁切范围后，点击「开始切分」。');
    } catch (error) {
      $('sl-overview-scroll').replaceChildren();
      $('sl-crop-preview-wrap').classList.add('hidden');
      $('sl-btn-run').disabled = true;
      status(error.message);
    }
  }

  function updateOptions() {
    const strategy = $('sl-name-strategy').value;
    $('sl-topbar-opts').classList.toggle('hidden', strategy !== 'topbar');
    $('sl-banner-opts').classList.toggle('hidden', strategy !== 'banner');
    $('sl-manual-crop-opts').classList.toggle('hidden', $('sl-crop-mode').value !== 'manual');
  }

  async function load(input) {
    if (!input) return;
    invalidate();
    loading?.abort();
    const job = loading = new AbortController();
    source?.dispose();
    source = rows = file = null;
    $('sl-btn-run').disabled = true;
    $('sl-crop-preview-wrap').classList.add('hidden');
    $('sl-overview-scroll').replaceChildren();
    $('sl-source-info').textContent = '未导入图片';
    $('sl-file-label').placeholder = '例如：src/elab/static_eval.cpp';
    status(`正在读取 ${input.name || '剪贴板图片'}…`);
    let src;
    try {
      if (!input.type.startsWith('image/')) throw new Error('请选择图片文件（推荐 PNG）');
      src = await createImageSource(input, job.signal);
      job.signal.throwIfAborted();
      rows = analyze(src);
      source = src;
      file = input;
      const { left, right } = bounds(rows);
      $('sl-crop-left').value = left;
      $('sl-crop-right').value = src.width - right;
      $('sl-source-info').textContent = `${input.name} · ${src.width} × ${src.height} px · ${formatBytes(input.size)}`;
      preview();
    } catch (error) {
      src?.dispose();
      if (!job.signal.aborted) status(`加载失败：${error.message}`);
    } finally {
      if (loading === job) loading = null;
    }
  }

  async function run() {
    if (!rows || slicing) return;
    invalidate();
    const job = slicing = new AbortController();
    const cfg = getConfig();
    const src = source;
    $('sl-btn-run').disabled = true;
    try {
      const plan = buildSlicePlan(rows, cfg);
      const output = await writeSlices(ctx, src, rows, plan.plan, cfg, job.signal, status);
      if (job.signal.aborted) return;
      renderOverview($, src, cfg, plan);
      result = output;
      renderResults(cfg, plan.effectiveHeight);
      status(`切分完成：${output.slices.length} 张 PNG，分为 ${output.batches.length} 批。`);
    } catch (error) {
      if (!job.signal.aborted) {
        result = null;
        $('sl-results').classList.add('hidden');
        status(`切分失败：${error.message}`);
      }
    } finally {
      if (slicing === job) {
        slicing = null;
        $('sl-btn-run').disabled = false;
      }
    }
  }

  function renderBatches() {
    const { session, batches, next, copied, copying } = result;
    $('sl-batch-list').innerHTML = session.clipboard_supported ? batches.map((files, i) => `
      <button type="button" class="btn ${i === next ? 'btn-primary' : 'btn-secondary'} btn-sm"
              data-batch="${i}" ${copying ? 'disabled' : ''}>
        ${copied.has(i) ? '✓ ' : ''}第 ${i + 1}/${batches.length} 批（${ui.escapeHtml(files.join('、'))}）
      </button>`).join('') : '';
    const button = $('sl-btn-copy-next');
    button.classList.toggle('hidden', !session.clipboard_supported);
    button.disabled = copying || !session.clipboard_supported || next >= batches.length;
    button.textContent = next >= batches.length ? '全部批次已复制' : `复制第 ${next + 1}/${batches.length} 批 (Enter)`;
  }

  function renderResults(cfg, height) {
    const { session, slices, batches } = result;
    const widths = slices.map(s => s.width);
    const wide = Math.max(...widths), narrow = Math.min(...widths);
    const items = [['原图分辨率', `${source.width} × ${source.height} px`],
      ['裁剪后尺寸', `${wide === narrow ? wide : `${narrow}–${wide}`} × ${height} px`],
      ['切片 / 批次', `${slices.length} 张 / ${batches.length} 批`],
      ['文件名策略', cfg.bannerText ? `File: ${cfg.bannerText}` : cfg.nameStrategy === 'topbar' ? '首片保留原图顶栏' : '不附加文件名']];
    $('sl-summary').innerHTML = items.map(([label, value]) => `<div class="stat-card"><div class="stat-label">${label}</div><div class="stat-value slicer-stat-sm">${ui.escapeHtml(value)}</div></div>`).join('');
    $('sl-summary-dir').textContent = `临时目录：${session.dir}（闲置约 24 小时后清理）`;
    $('sl-batch-feedback').textContent = session.clipboard_supported
      ? '复制后请到目标应用粘贴；也可下载 PNG 或 PDF。' : '文件剪贴板仅支持 Windows，可下载 PNG 或 PDF。';
    $('sl-after-title').textContent = `切分结果 · ${slices.length} 张 PNG`;
    $('sl-grid').innerHTML = slices.map((s, i) => `
      <div class="slicer-after-card" data-slice-idx="${i}">
        <div class="slicer-after-head"><strong>${ui.escapeHtml(s.filename)}</strong>
          <span class="muted">${s.width}×${s.height} px · Y:${s.y0}–${s.y1} · ${formatBytes(s.size)}</span>
          <a class="btn btn-secondary btn-sm" href="${ui.escapeHtml(s.url)}" download="${ui.escapeHtml(s.filename)}">下载 PNG</a>
        </div>
        <img src="${ui.escapeHtml(s.url)}" alt="${ui.escapeHtml(s.filename)}" width="${s.width}" height="${s.height}" loading="lazy" />
      </div>`).join('');
    $('sl-btn-export-pdf').disabled = false;
    renderBatches();
    $('sl-results').classList.remove('hidden');
  }

  async function copy(index) {
    const output = result;
    if (!output?.session.clipboard_supported || output.copying || !output.batches[index]) return;
    output.copying = true;
    renderBatches();
    try {
      await ctx.api(`session/${output.session.session_id}/copy-batch`, {
        method: 'POST', json: { filenames: output.batches[index] },
      });
      if (output !== result) return;
      output.copied.add(index);
      while (output.copied.has(output.next)) output.next++;
      $('sl-batch-feedback').textContent = `已复制第 ${index + 1} 批，请到目标应用粘贴。`;
    } catch (error) {
      if (output === result) ui.toast(error.message, 'error');
    } finally {
      output.copying = false;
      if (output === result) renderBatches();
    }
  }

  async function exportPDF() {
    const output = result;
    if (!output || output.exporting) return;
    output.exporting = true;
    $('sl-btn-export-pdf').disabled = true;
    try {
      const id = output.session.session_id;
      const response = await fetch(ctx.url(`session/${id}/pdf`), { signal: events.signal });
      if (!response.ok) throw new Error((await response.json()).error || '导出 PDF 失败');
      const blob = await response.blob();
      if (output !== result) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `code-slices-${id}.pdf`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (error) {
      if (output === result) ui.toast(error.message, 'error');
    } finally {
      output.exporting = false;
      if (output === result) $('sl-btn-export-pdf').disabled = false;
    }
  }

  return {
    mount() {
      const drop = $('sl-dropzone'), choose = $('sl-file-input');
      on(drop, 'click', () => choose.click());
      on(drop, 'keydown', e => {
        if (e.target === drop && ['Enter', ' '].includes(e.key)) { e.preventDefault(); choose.click(); }
      });
      on($('sl-btn-choose'), 'click', e => { e.stopPropagation(); choose.click(); });
      on(choose, 'click', e => e.stopPropagation());
      on(choose, 'change', () => { load(choose.files[0]); choose.value = ''; });
      on(drop, 'dragover', e => { e.preventDefault(); drop.classList.add('is-dragover'); });
      on(drop, 'dragleave', () => drop.classList.remove('is-dragover'));
      on(drop, 'drop', e => { e.preventDefault(); drop.classList.remove('is-dragover'); load(e.dataTransfer.files[0]); });
      on(root.querySelector('.slicer-config-grid'), 'input', e => {
        if (e.target.id === 'sl-delivery-mode') $('sl-target-height').value = e.target.value === 'pdf' ? 760 : 1000;
        updateOptions();
        if (!rows) return;
        invalidate();
        $('sl-btn-run').disabled = true;
        status('正在更新裁切预览…');
        timer = setTimeout(preview, 180);
      });
      on($('sl-btn-run'), 'click', run);
      on($('sl-btn-export-pdf'), 'click', exportPDF);
      on($('sl-btn-copy-next'), 'click', () => copy(result?.next));
      on($('sl-batch-list'), 'click', e => {
        const btn = e.target.closest('[data-batch]');
        if (btn) copy(Number(btn.dataset.batch));
      });
      on($('sl-grid'), 'click', e => {
        const i = e.target.closest('[data-slice-idx]')?.dataset.sliceIdx;
        const slice = result?.slices[i];
        if (slice && !e.target.closest('a')) ui.openImage(slice.url, `${slice.filename} (${slice.width} × ${slice.height} px)`);
      });
      on($('sl-grid'), 'mouseover', e => {
        const i = e.target.closest('[data-slice-idx]')?.dataset.sliceIdx;
        const slice = result?.slices[i];
        if (slice) scrollToSlice($, slice.y0, source.width);
      });
      updateOptions();
    },
    activate() { active = true; },
    deactivate() { active = false; },
    destroy() {
      active = false;
      events.abort();
      loading?.abort();
      invalidate();
      source?.dispose();
      file = source = rows = null;
    },
    paste(input) { if (!active) return false; load(input); return true; },
    key(e) {
      if (!active || e.key !== 'Enter' || e.target.closest?.('button, a, [tabindex]') ||
          !result?.session.clipboard_supported || result.next >= result.batches.length) return false;
      copy(result.next);
      return true;
    },
  };
}
