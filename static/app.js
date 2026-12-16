import { openTrash } from "./js/trash.js";
import { bindBackupControls, refreshScheduledBackup } from "./js/backup.js";
import { getTodayYMD } from "./js/dates.js";
import { state, getTaskById, getSortedDomains } from "./js/state.js";
import { $, api, showToast, copyTextToClipboard, downloadTextFile, openModal, closeModal } from "./js/ui.js";
import { renderTodoView } from "./js/workspace.js";
import { computeDoneReport, buildDoneMarkdown, renderWeeklyView } from "./js/reports.js";
import { createTasksController } from "./js/tasks.js";
import { createSettingsController } from "./js/settings.js";
import { createPluginHost } from "./js/plugin-host.js";

const {
  closeBranchPopover, closeTodoPopover, openTodoPopover, openBranchPopover, updateBranchFields,
  editTodo, patchTaskField, openDrawer, closeDrawer, renderDrawer,
  saveDrawerForm, uploadImageFile, openCreateTaskModal, openDeleteTaskModal, closeLightbox,
  focusTask,
} = createTasksController(renderCurrentView);
const {
  applyTheme, renderSettingsView, updateIssuePreviewBox, saveSettingsPatch, buildFullArchiveMarkdown,
} = createSettingsController(renderCurrentView, renderDrawer);
const plugins = createPluginHost({
  navigate: switchView,
  openImage(src, caption) {
    $("lightbox-img").src = src;
    $("lightbox-caption").textContent = caption || "";
    $("lightbox").classList.remove("hidden");
  },
});

// ---------- 主题与视图切换 ----------

function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
    btn.setAttribute("aria-pressed", btn.dataset.view === viewName);
  });
  document.querySelectorAll(".view-section").forEach((sec) => {
    sec.classList.toggle("active", sec.id === `view-${viewName}`);
  });
  plugins.select(viewName);
  closeBranchPopover();
  if (viewName === "todo") renderTodoView();
  if (viewName === "weekly") renderWeeklyView();
  if (viewName === "settings") {
    renderSettingsView();
    refreshScheduledBackup();
  }
}

function renderCurrentView() {
  if (state.view === "todo") renderTodoView();
  else if (state.view === "weekly") renderWeeklyView();
  else if (state.view === "settings") renderSettingsView();
}

// ---------- 全局事件绑定 ----------

function showShortcuts() {
  openModal(`
    <h3 id="modal-title" class="modal-title">键盘快捷键</h3>
    <dl class="shortcut-list">
      <dt>N</dt><dd>新建任务</dd>
      <dt>Ctrl / ⌘ + K</dt><dd>搜索</dd>
      <dt>J / K</dt><dd>下一条 / 上一条任务</dd>
      <dt>Enter</dt><dd>打开聚焦的任务</dd>
      <dt>Ctrl / ⌘ + Enter</dt><dd>创建任务或保存详情</dd>
      <dt>Esc</dt><dd>关闭当前浮层</dd>
      <dt>?</dt><dd>查看快捷键</dd>
    </dl>
    <div class="modal-actions"><button class="btn btn-secondary" id="close-shortcuts">关闭</button></div>`);
  $("close-shortcuts").addEventListener("click", closeModal);
}

// 跨午夜或从休眠返回时更新日期提醒，不重新加载抽屉中的草稿。
function watchLocalDate() {
  let day = getTodayYMD();
  function refreshDay() {
    if (getTodayYMD() === day) return;
    day = getTodayYMD();
    if (state.view !== "settings") renderCurrentView();
  }
  window.setInterval(refreshDay, 60000);
  document.addEventListener("visibilitychange", refreshDay);
}

function bindEvents() {
  bindBackupControls();
  window.addEventListener("pagehide", e => { if (!e.persisted) plugins.destroy(); });
  $("btn-trash").onclick = () => openTrash(renderCurrentView);
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  const searchInput = $("global-search");
  const clearSearch = $("clear-search-btn");
  let searchTimer;
  function updateSearch(event) {
    clearTimeout(searchTimer);
    if (event.isComposing) return;
    state.search = searchInput.value;
    clearSearch.classList.toggle("hidden", !state.search);
    if (state.view === "settings" || plugins.has(state.view)) switchView("todo");
    else if (state.search && state.tasks.length >= 100) {
      const view = state.view;
      searchTimer = setTimeout(() => {
        if (state.view === view) renderCurrentView();
      }, 100);
    } else renderCurrentView();
  }
  searchInput.addEventListener("input", updateSearch);
  searchInput.addEventListener("compositionend", updateSearch);
  clearSearch.addEventListener("click", () => {
    clearTimeout(searchTimer);
    searchInput.value = "";
    state.search = "";
    clearSearch.classList.add("hidden");
    renderCurrentView();
  });

  $("btn-new-task").addEventListener("click", () => openCreateTaskModal());
  $("btn-density").addEventListener("click", () => {
    saveSettingsPatch({ ui: { ...state.settings.ui, compact: !state.settings.ui.compact } });
  });
  $("btn-shortcuts").addEventListener("click", showShortcuts);
  $("btn-theme-toggle").addEventListener("click", async () => {
    const nextTheme = state.settings?.ui?.theme === "light" ? "dark-soft" : "light";
    if (await saveSettingsPatch({ ui: { ...state.settings.ui, theme: nextTheme } })) {
      showToast(nextTheme === "light" ? "已切换为雾青浅色主题" : "已切换为护眼深色主题", "info");
    }
  });

  document.querySelectorAll(".bucket-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.bucket = btn.dataset.bucket;
      renderTodoView();
    });
  });

  document.querySelectorAll(".seg-btn[data-group]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.groupBy = btn.dataset.group;
      renderTodoView();
    });
  });

  $("filter-domain").addEventListener("change", (e) => {
    state.filterDomain = e.target.value;
    renderTodoView();
  });
  $("filter-branch").addEventListener("change", (e) => {
    state.filterBranch = e.target.value;
    renderTodoView();
  });
  $("filter-blocked").addEventListener("change", (e) => {
    state.filterBlocked = e.target.checked;
    renderTodoView();
  });
  $("btn-reset-filters").addEventListener("click", () => {
    clearTimeout(searchTimer);
    state.filterDomain = "";
    state.filterBranch = "";
    state.filterBlocked = false;
    state.search = "";
    $("global-search").value = "";
    $("clear-search-btn").classList.add("hidden");
    $("filter-blocked").checked = false;
    renderTodoView();
  });

  for (const container of [$("todo-list-container"), $("drawer-body")]) {
    container.addEventListener("change", (e) => {
      if (e.target.matches("[data-check-todo]")) editTodo(e.target);
    });
    container.addEventListener("click", (e) => {
      const del = e.target.closest('[data-action="inline-todo-del"]');
      if (del) editTodo(del, true);
    });
  }

  $("todo-list-container").addEventListener("click", (e) => {
    if (e.target.closest("[data-stop-row]")) return;
    const actionEl = e.target.closest("[data-action]");
    if (actionEl) {
      const action = actionEl.dataset.action;
      const id = actionEl.dataset.id;

      if (action === "open-drawer") {
        openDrawer(id);
      } else if (action === "toggle-project") {
        if (state.collapsedProjects.has(id)) state.collapsedProjects.delete(id);
        else state.collapsedProjects.add(id);
        renderTodoView();
      } else if (action === "quick-subtask") {
        openCreateTaskModal({ parent_id: id });
      } else if (action === "quick-milestone") {
        openCreateTaskModal({ parent_id: id, milestone: true });
      } else if (action === "branch-popover") {
        e.stopPropagation();
        openBranchPopover(actionEl, actionEl.dataset.taskId, actionEl.dataset.branchId);
      } else if (action === "inline-todo-add") {
        e.stopPropagation();
        openTodoPopover(actionEl, id);
      } else if (action === "pin") {
        const task = getTaskById(id);
        if (task) patchTaskField(id, { pinned: !task.pinned });
      }
      return;
    }

    // 点击整条任务格子任意空白/非交互区域即可打开或切换该任务详情
    if (e.target.closest("a, button, select, input, textarea, label")) return;
    const row = e.target.closest(".task-row[data-task-id]");
    if (row) openDrawer(row.dataset.taskId);
  });

  $("todo-list-container").addEventListener("change", (e) => {
    const actionEl = e.target.closest("[data-action]");
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    const id = actionEl.dataset.id;
    if (action === "inline-status") {
      patchTaskField(id, { status: actionEl.value });
    } else if (action === "inline-domain") {
      patchTaskField(id, { domain_id: actionEl.value || null });
    }
  });

  $("branch-popover").addEventListener("click", (e) => {
    if (!state.popoverContext) return;
    const { taskId, branchId } = state.popoverContext;
    const stBtn = e.target.closest("[data-branch-status]");
    if (stBtn) {
      const nextStatus = stBtn.dataset.branchStatus;
      closeBranchPopover();
      updateBranchFields(taskId, branchId, { status: nextStatus });
      return;
    }
    const rcBtn = e.target.closest("[data-branch-regr]");
    if (rcBtn) {
      const nextRc = rcBtn.dataset.branchRegr;
      closeBranchPopover();
      updateBranchFields(taskId, branchId, { regr_case: nextRc });
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#branch-popover") && !e.target.closest('[data-action="branch-popover"]')) {
      closeBranchPopover();
    }
    if (!e.target.closest("#todo-popover") && !e.target.closest('[data-action="inline-todo-add"]')) {
      closeTodoPopover();
    }
  });

  // Done 汇总：按周 / 按月 / 按年 / 自定义时间段
  document.querySelectorAll(".seg-btn[data-period-type]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.donePeriodType = btn.dataset.periodType;
      state.donePeriodOffset = 0;
      renderWeeklyView();
    });
  });

  $("btn-period-prev").addEventListener("click", () => {
    state.donePeriodOffset -= 1;
    renderWeeklyView();
  });
  $("btn-period-curr").addEventListener("click", () => {
    state.donePeriodOffset = 0;
    renderWeeklyView();
  });
  $("btn-period-next").addEventListener("click", () => {
    state.donePeriodOffset += 1;
    renderWeeklyView();
  });

  $("done-custom-start").addEventListener("change", (e) => {
    state.doneCustomStart = e.target.value;
    renderWeeklyView();
  });
  $("done-custom-end").addEventListener("change", (e) => {
    state.doneCustomEnd = e.target.value;
    renderWeeklyView();
  });

  document.querySelectorAll(".seg-btn[data-done-group]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.doneGroupBy = btn.dataset.doneGroup;
      renderWeeklyView();
    });
  });

  document.querySelectorAll(".seg-btn[data-weekly-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.weeklyMode = btn.dataset.weeklyMode;
      renderWeeklyView();
    });
  });

  $("btn-copy-markdown").addEventListener("click", async () => {
    const report = computeDoneReport();
    const md = buildDoneMarkdown(report, state.weeklyMode);
    const ok = await copyTextToClipboard(md);
    showToast(ok ? "已复制飞书兼容 Markdown 到剪贴板" : "复制失败，请使用导出 .md 功能", ok ? "success" : "error");
  });

  $("btn-export-week-md").addEventListener("click", () => {
    const report = computeDoneReport();
    const md = buildDoneMarkdown(report, state.weeklyMode);
    const filename = `done-${report.period.fileSlug}.md`;
    downloadTextFile(filename, md);
    showToast(`已导出 ${filename}`, "success");
  });

  $("weekly-content").addEventListener("click", (e) => {
    if (e.target.closest("a")) return;
    const btn = e.target.closest('[data-action="open-drawer"]');
    if (btn) {
      openDrawer(btn.dataset.id);
      return;
    }
    const itemEl = e.target.closest(".weekly-item[data-task-id]");
    if (itemEl) openDrawer(itemEl.dataset.taskId);
  });

  // 抽屉按钮
  $("btn-close-drawer").addEventListener("click", closeDrawer);
  $("btn-drawer-save").addEventListener("click", saveDrawerForm);
  $("btn-delete-task").addEventListener("click", () => {
    if (state.selectedTaskId) openDeleteTaskModal(state.selectedTaskId);
  });
  $("btn-drawer-done-toggle").addEventListener("click", () => {
    const task = getTaskById(state.selectedTaskId);
    if (!task) return;
    patchTaskField(task.id, { status: task.status === "done" ? "dev" : "done" });
  });

  // 设置页按钮
  $("btn-add-domain").addEventListener("click", async () => {
    const name = $("new-domain-name").value.trim();
    const color = $("new-domain-color").value || "#3b82f6";
    if (!name) {
      showToast("请输入领域名称", "error");
      return;
    }
    const domains = getSortedDomains();
    domains.push({ id: `dom_${Date.now()}`, name, color, order: domains.length + 1 });
    if (await saveSettingsPatch({ domains })) {
      $("new-domain-name").value = "";
      showToast(`已添加领域「${name}」`, "success");
    }
  });

  $("cfg-url-template").addEventListener("input", updateIssuePreviewBox);
  $("cfg-default-project").addEventListener("input", updateIssuePreviewBox);
  $("cfg-issue-test").addEventListener("input", updateIssuePreviewBox);

  $("btn-save-issue-cfg").addEventListener("click", async () => {
    const ok = await saveSettingsPatch({
      issue_config: {
        url_template: $("cfg-url-template").value.trim(),
        default_project: $("cfg-default-project").value.trim().toUpperCase() || "DEMO",
      },
    });
    if (ok) showToast("Issue 规则已保存", "success");
  });

  $("btn-add-preset-branch").addEventListener("click", async () => {
    const bn = $("new-preset-branch").value.trim();
    if (!bn) return;
    const cur = state.settings.preset_branches || [];
    if (cur.includes(bn)) {
      showToast("该分支已在常用列表中", "info");
      return;
    }
    if (await saveSettingsPatch({ preset_branches: [...cur, bn] })) {
      $("new-preset-branch").value = "";
      showToast(`已添加常用分支 ${bn}`, "success");
    }
  });

  $("btn-save-ui-cfg").addEventListener("click", async () => {
    const nextUi = {
      ...state.settings.ui,
      theme: $("cfg-theme").value,
      default_group_by: $("cfg-default-group").value,
      auto_done_on_all_branches_merged: $("cfg-auto-done").checked,
    };
    if (await saveSettingsPatch({ ui: nextUi })) {
      state.groupBy = nextUi.default_group_by;
      showToast("界面偏好已保存", "success");
    }
  });

  $("btn-export-all-md").addEventListener("click", () => {
    const md = buildFullArchiveMarkdown();
    downloadTextFile(`work-tracker-archive-${getTodayYMD()}.md`, md);
    showToast("已导出全量 Markdown 归档", "success");
  });

  $("btn-cleanup-assets").addEventListener("click", async () => {
    try {
      const res = await api("/api/maintenance/cleanup-assets", { method: "POST" });
      $("maintenance-result").textContent = `清理完成：移除 ${res.removed_count} 张孤儿图片，保留 ${res.kept_count} 张有效图片。`;
      showToast(`已清理 ${res.removed_count} 张孤儿图片`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });
  $("lightbox-close").addEventListener("click", closeLightbox);
  $("lightbox").addEventListener("click", (e) => {
    if (e.target === $("lightbox")) closeLightbox();
  });

  document.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const drawerOpen = Boolean(state.selectedTaskId) && !$("task-drawer").classList.contains("hidden");
    if (e.defaultPrevented || !$("modal-backdrop").classList.contains("hidden") ||
        !$("lightbox").classList.contains("hidden")) return;
    if (!drawerOpen && !plugins.has(state.view)) return;

    let handled = false;
    for (const item of items) {
      if (item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          if (drawerOpen) uploadImageFile(state.selectedTaskId, file);
          else if (!plugins.paste(file)) continue;
          handled = true;
          if (!drawerOpen) break;
        }
      }
    }
    if (handled) e.preventDefault();
  });

  document.addEventListener("keydown", (e) => {
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === "Escape") {
      if (!$("lightbox").classList.contains("hidden")) {
        closeLightbox();
      } else if (!$("modal-backdrop").classList.contains("hidden")) {
        closeModal();
      } else if (!$("todo-popover").classList.contains("hidden")) {
        closeTodoPopover();
      } else if (!$("branch-popover").classList.contains("hidden")) {
        closeBranchPopover();
      } else if (state.selectedTaskId) {
        closeDrawer();
      }
      return;
    }

    if (!$("lightbox").classList.contains("hidden")) return;
    const modalOpen = !$("modal-backdrop").classList.contains("hidden");
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !state.todoPopoverTaskId && !state.popoverContext) {
      e.preventDefault();
      if (e.repeat) return;
      if (modalOpen) $("m-submit")?.click();
      else if (state.selectedTaskId) $("btn-drawer-save").click();
      return;
    }
    if (modalOpen) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      $("global-search").focus();
      $("global-search").select();
      return;
    }

    const tag = (document.activeElement?.tagName || "").toLowerCase();
    const typing = tag === "input" || tag === "textarea" || tag === "select" || document.activeElement?.isContentEditable;
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (plugins.has(state.view) && !state.selectedTaskId && !state.popoverContext && !state.todoPopoverTaskId) {
      if (!e.repeat && plugins.key(e)) e.preventDefault();
      return;
    }
    if (e.key === "?") {
      e.preventDefault();
      showShortcuts();
    } else if (!state.selectedTaskId && !state.popoverContext && !state.todoPopoverTaskId && ["j", "k"].includes(e.key)) {
      e.preventDefault();
      focusTask(e.key === "j" ? 1 : -1);
    } else if (e.key.toLowerCase() === "n") {
      e.preventDefault();
      openCreateTaskModal();
    }
  });
}

// ---------- 初始化 ----------

async function bootstrap() {
  bindEvents();
  try {
    const data = await api("/api/bootstrap");
    state.settings = data.settings;
    state.tasks = data.tasks || [];
    state.groupBy = state.settings.ui?.default_group_by || "domain";
    applyTheme(state.settings.ui?.theme || "dark-soft");
    if (state.settings.ui.compact === undefined) {
      showToast("请重启 Python 服务以启用置顶、待办勾选与紧凑模式。", "info");
    }
    watchLocalDate();
    renderTodoView();
    plugins.register();
  } catch (err) {
    showToast(`初始化失败: ${err.message}`, "error");
    // 损坏的 JSON 可能阻止普通视图初始化，保留独立的恢复入口。
    document.querySelector(".topbar").classList.add("hidden");
    document.querySelector(".settings-grid").classList.add("hidden");
    $("view-todo").classList.remove("active");
    $("view-settings").classList.add("active");
    refreshScheduledBackup();
  }
}

document.addEventListener("DOMContentLoaded", bootstrap);
