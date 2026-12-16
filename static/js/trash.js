import { $, api, escapeHtml, icon, openModal, closeModal, showToast } from "./ui.js";
import { formatShortDate } from "./dates.js";
import { state } from "./state.js";

export async function restoreEntry(id, refresh) {
  const result = await api(`/api/trash/${encodeURIComponent(id)}/restore`, { method: "POST" });
  state.tasks = result.tasks;
  refresh();
  showToast(`已恢复 ${result.count} 条任务`, "success");
}

export function openTrash(refresh) {
  openModal(`
    <div class="modal-heading">
      <h3 class="modal-title" id="modal-title">回收站</h3>
      <button id="trash-close" class="btn btn-icon btn-ghost" aria-label="关闭">${icon("close")}</button>
    </div>
    <p class="muted trash-description">移入后保留 30 天。一起移入的任务和截图会一起恢复。</p>
    <div id="trash-list" aria-live="polite">正在读取…</div>`);
  $("trash-close").onclick = closeModal;
  const list = $("trash-list");
  let entries = [];

  function render() {
    list.innerHTML = entries.map((entry, i) => `
      <article class="trash-entry" data-index="${i}">
        <strong>${escapeHtml(entry.title)}</strong>
        <div class="muted small-note">${entry.count} 条任务 · ${entry.images} 张截图</div>
        <div class="muted small-note">${escapeHtml(formatShortDate(entry.deleted_at))} 移入 · ${escapeHtml(formatShortDate(entry.expires_at))} 到期</div>
        <div class="trash-actions">
          <button class="btn btn-secondary btn-sm" data-command="restore">恢复</button>
          <button class="btn btn-ghost btn-sm" data-command="ask">永久删除…</button>
        </div>
      </article>`).join("") || '<p class="muted">回收站为空</p>';
  }

  list.onclick = async (event) => {
    const button = event.target.closest("[data-command]");
    if (!button) return;
    const row = button.closest(".trash-entry");
    const entry = entries[Number(row.dataset.index)];
    const command = button.dataset.command;
    if (command === "ask") {
      render();
      const actions = list.querySelector(`[data-index="${row.dataset.index}"] .trash-actions`);
      actions.innerHTML = `
        <span>永久删除这 ${entry.count} 条任务及不再引用的截图？此操作无法撤销。</span>
        <button class="btn btn-secondary btn-sm" data-command="cancel">取消</button>
        <button class="btn btn-danger btn-sm" data-command="purge">确认永久删除</button>`;
      actions.querySelector("button").focus();
      return;
    }
    if (command === "cancel") return render();
    list.querySelectorAll("button").forEach((el) => { el.disabled = true; });
    try {
      if (command === "restore") {
        await restoreEntry(entry.id, refresh);
      } else if (command === "purge") {
        await api(`/api/trash/${encodeURIComponent(entry.id)}`, { method: "DELETE", json: { confirm: true } });
        showToast("已永久删除", "info");
      }
      entries = entries.filter((item) => item.id !== entry.id);
    } catch (error) {
      showToast(error.message, "error");
    } finally {
      render();
    }
  };
  api("/api/trash").then((data) => {
    entries = data.entries;
    render();
  }).catch((error) => { list.textContent = error.message; });
}
