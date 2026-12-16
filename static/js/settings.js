import { formatShortDate } from "./dates.js";
import {
  STATUS_META, BRANCH_STATUS_META, BUCKET_META, state, getTaskById,
  getDomainById, getSortedDomains,
} from "./state.js";
import { escapeHtml, $, api, showToast, icon, openModal, closeModal } from "./ui.js";
import { parseIssueInput, buildIssueUrl, formatIssueMarkdown, getDoneDisplayIssues } from "./fields.js";

export function createSettingsController(renderCurrentView, renderDrawer) {
  function applyTheme(theme) {
    const t = theme === "light" ? "light" : "dark-soft";
    document.documentElement.setAttribute("data-theme", t);
  }

  // ---------- 设置面板 ----------

  function renderSettingsView() {
    if (!state.settings) return;
    renderSettingsDomains();
    renderSettingsIssueConfig();
    renderSettingsPresetBranches();

    $("cfg-theme").value = state.settings.ui.theme || "dark-soft";
    $("cfg-default-group").value = state.settings.ui.default_group_by || "domain";
    $("cfg-auto-done").checked = Boolean(state.settings.ui.auto_done_on_all_branches_merged);
  }

  function renderSettingsDomains() {
    const domains = getSortedDomains();
    const list = $("settings-domain-list");
    list.innerHTML = domains
      .map((d, idx) => {
        const refCount = state.tasks.filter((t) => t.domain_id === d.id).length;
        return `
          <div class="domain-editor-row" draggable="true" data-dom-idx="${idx}" data-dom-id="${escapeHtml(d.id)}">
            <span class="drag-handle" title="拖拽排序">⋮⋮</span>
            <input type="color" class="color-input" value="${escapeHtml(d.color)}" data-dom-color="${escapeHtml(d.id)}" />
            <input type="text" class="input" value="${escapeHtml(d.name)}" data-dom-name="${escapeHtml(d.id)}" />
            <span class="badge" title="关联任务数">${refCount}</span>
            <button type="button" class="btn btn-ghost btn-xs" data-dom-up="${idx}" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
            <button type="button" class="btn btn-ghost btn-xs" data-dom-down="${idx}" ${idx === domains.length - 1 ? "disabled" : ""} title="下移">↓</button>
            <button type="button" class="btn btn-danger btn-xs" data-dom-del="${escapeHtml(d.id)}">删除</button>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll("[data-dom-color]").forEach((el) => {
      el.addEventListener("change", () => updateDomainInline(el.dataset.domColor, { color: el.value }));
    });
    list.querySelectorAll("[data-dom-name]").forEach((el) => {
      el.addEventListener("change", () => {
        const name = el.value.trim();
        if (!name) {
          renderSettingsDomains();
          return;
        }
        updateDomainInline(el.dataset.domName, { name });
      });
    });
    list.querySelectorAll("[data-dom-up]").forEach((btn) => {
      btn.addEventListener("click", () => moveDomain(Number(btn.dataset.domUp), -1));
    });
    list.querySelectorAll("[data-dom-down]").forEach((btn) => {
      btn.addEventListener("click", () => moveDomain(Number(btn.dataset.domDown), 1));
    });
    list.querySelectorAll("[data-dom-del]").forEach((btn) => {
      btn.addEventListener("click", () => handleDeleteDomain(btn.dataset.domDel));
    });

    list.querySelectorAll(".domain-editor-row").forEach((row) => {
      row.addEventListener("dragstart", () => {
        state.dragDomainIndex = Number(row.dataset.domIdx);
        row.classList.add("dragging");
      });
      row.addEventListener("dragend", () => {
        row.classList.remove("dragging");
        state.dragDomainIndex = null;
      });
      row.addEventListener("dragover", (e) => e.preventDefault());
      row.addEventListener("drop", (e) => {
        e.preventDefault();
        const targetIdx = Number(row.dataset.domIdx);
        if (state.dragDomainIndex === null || state.dragDomainIndex === targetIdx) return;
        const arr = getSortedDomains();
        const [moved] = arr.splice(state.dragDomainIndex, 1);
        arr.splice(targetIdx, 0, moved);
        arr.forEach((d, i) => (d.order = i + 1));
        saveSettingsPatch({ domains: arr });
      });
    });
  }

  async function updateDomainInline(domainId, patch) {
    const domains = getSortedDomains().map((d) => (d.id === domainId ? { ...d, ...patch } : d));
    await saveSettingsPatch({ domains });
  }

  async function moveDomain(index, delta) {
    const domains = getSortedDomains();
    const target = index + delta;
    if (target < 0 || target >= domains.length) return;
    const [item] = domains.splice(index, 1);
    domains.splice(target, 0, item);
    domains.forEach((d, i) => (d.order = i + 1));
    await saveSettingsPatch({ domains });
  }

  function handleDeleteDomain(domainId) {
    const domain = getDomainById(domainId);
    if (!domain) return;
    const affected = state.tasks.filter((t) => t.domain_id === domainId);
    const otherDomains = getSortedDomains().filter((d) => d.id !== domainId);

    if (affected.length === 0) {
      saveSettingsPatch({ domains: otherDomains });
      return;
    }

    const migrateOpts = otherDomains
      .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`)
      .join("");

    openModal(`
      <h3 class="modal-title" id="modal-title">删除领域保护：${escapeHtml(domain.name)}</h3>
      <p class="muted">当前有 <strong>${affected.length}</strong> 条任务归属于「${escapeHtml(domain.name)}」。为避免丢失历史汇总数据，请选择处理方式：</p>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${
          otherDomains.length > 0
            ? `
          <label class="checkbox-row">
            <input type="radio" name="dom-del-strategy" value="migrate" checked />
            <span>将受影响任务批量迁移到指定领域：</span>
          </label>
          <select id="dom-migrate-target" class="input" style="margin-left:22px;max-width:260px;">${migrateOpts}</select>
        `
            : ""
        }
        <label class="checkbox-row">
          <input type="radio" name="dom-del-strategy" value="uncategorized" ${otherDomains.length === 0 ? "checked" : ""} />
          <span>将受影响任务归入系统兜底的「未分类」分组</span>
        </label>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" id="m-cancel">取消</button>
        <button type="button" class="btn btn-danger" id="m-confirm-dom-del">确认删除领域</button>
      </div>
    `);

    $("m-cancel").addEventListener("click", closeModal);
    $("m-confirm-dom-del").addEventListener("click", async () => {
      const strategy = document.querySelector('input[name="dom-del-strategy"]:checked')?.value || "uncategorized";
      const targetId = strategy === "migrate" ? $("dom-migrate-target")?.value || null : null;
      await saveSettingsPatch({
        domains: otherDomains,
        domain_migrations: { [domainId]: targetId },
      });
      closeModal();
      showToast(`已删除领域「${domain.name}」并安全迁移关联任务`, "success");
    });
  }

  function renderSettingsIssueConfig() {
    $("cfg-url-template").value = state.settings.issue_config.url_template || "";
    $("cfg-default-project").value = state.settings.issue_config.default_project || "DEMO";
    updateIssuePreviewBox();
  }

  function updateIssuePreviewBox() {
    const tpl = $("cfg-url-template").value.trim();
    const defProj = $("cfg-default-project").value.trim() || "DEMO";
    const sample = $("cfg-issue-test").value.trim();
    const parsed = parseIssueInput(sample, defProj);
    const box = $("cfg-issue-preview");
    if (!parsed.length) {
      box.innerHTML = `<span class="muted">请输入测试单号（如 123、DEMO-123 或完整 URL）</span>`;
      return;
    }
    box.innerHTML = parsed
      .map((id) => {
        const url = buildIssueUrl(id, { url_template: tpl, default_project: defProj });
        const target = url
          ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`
          : `<span class="muted">${tpl ? "需要有效的 HTTP(S) 链接模板" : "未设置链接模板"}</span>`;
        return `<div><strong>${escapeHtml(id)}</strong> → ${target}</div>`;
      })
      .join("");
  }

  function renderSettingsPresetBranches() {
    const list = $("settings-branch-list");
    const branches = state.settings.preset_branches || [];
    list.innerHTML =
      branches
        .map(
          (bn) => `
        <span class="chip">
          <span>${escapeHtml(bn)}</span>
          <button type="button" class="chip-remove" data-rm-preset-br="${escapeHtml(bn)}" title="移除">${icon("close")}</button>
        </span>`
        )
        .join("") || `<span class="muted small-note">暂无常用分支</span>`;

    list.querySelectorAll("[data-rm-preset-br]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = branches.filter((b) => b !== btn.dataset.rmPresetBr);
        saveSettingsPatch({ preset_branches: next });
      });
    });
  }

  async function saveSettingsPatch(patch) {
    try {
      const res = await api("/api/settings", { method: "PUT", json: patch });
      state.settings = res.settings;
      state.tasks = res.tasks;
      applyTheme(state.settings.ui.theme);
      renderCurrentView();
      if (state.selectedTaskId && !patch.ui) renderDrawer();
      return true;
    } catch (err) {
      showToast(err.message, "error");
      return false;
    }
  }

  function buildFullArchiveMarkdown() {
    const lines = [`# Work Tracker 全量任务归档`, "", `导出时间：${formatShortDate(new Date().toISOString())}`, ""];
    const domains = [...getSortedDomains(), { id: "__none__", name: "未分类" }];

    for (const dom of domains) {
      const items = state.tasks.filter((t) =>
        dom.id === "__none__" ? !t.domain_id || !getDomainById(t.domain_id) : t.domain_id === dom.id
      );
      if (!items.length) continue;
      lines.push(`## ${dom.name}`);
      for (const t of items) {
        const check = t.status === "done" ? "x" : " ";
        const parent = t.parent_id ? getTaskById(t.parent_id) : null;
        const prefix = parent ? `[${parent.title}] ` : t.is_project ? "[长期项目] " : "";
        const { issues } = getDoneDisplayIssues(t);
        const issueMd = issues.length ? " (" + issues.map(formatIssueMarkdown).join(", ") + ")" : "";
        const brMd =
          (t.branches || []).length > 0
            ? " · 分支：" + t.branches.map((b) => `${b.name}(${BRANCH_STATUS_META[b.status]?.short || b.status})`).join(", ")
            : "";
        lines.push(`- [${check}] ${prefix}${t.title}${issueMd} [${BUCKET_META[t.bucket] || t.bucket}/${STATUS_META[t.status]?.label || t.status}]${brMd}`);
        for (const item of t.todos || []) {
          lines.push(`  - [${t.completed_todos?.includes(item) ? "x" : " "}] ${item}`);
        }
        if ((t.notes || "").trim()) {
          for (const nl of t.notes.trim().split(/\r?\n/)) {
            if (nl.trim()) lines.push(`  - ${nl.trim()}`);
          }
        }
      }
      lines.push("");
    }
    return lines.join("\n");
  }

  return { applyTheme, renderSettingsView, updateIssuePreviewBox, saveSettingsPatch, buildFullArchiveMarkdown };
}
