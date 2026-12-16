import { restoreEntry } from "./trash.js";
import { formatYMD, formatShortDate, toDatetimeLocalValue, fromDatetimeLocalValue } from "./dates.js";
import {
  STATUS_META, BRANCH_STATUS_META, REGR_CASE_META, BUCKET_META, state,
  getTaskById, getSortedDomains, getChildren, getDescendantIds,
} from "./state.js";
import { escapeHtml, $, api, showToast, icon, openModal, closeModal } from "./ui.js";
import {
  parseIssueInput, parseTodoInput, renderTodoTags, todoProgress, renderRemovableIssueTags,
  buildParentSelectOptions,
} from "./fields.js";
import { renderTodoView } from "./workspace.js";
import { renderWeeklyView } from "./reports.js";

export function createTasksController(renderCurrentView) {
  // ---------- 分支行内状态弹出菜单 ----------

  function closeBranchPopover() {
    $("branch-popover").classList.add("hidden");
    state.popoverContext = null;
  }

  function closeTodoPopover() {
    const pop = $("todo-popover");
    if (pop) pop.classList.add("hidden");
    state.todoPopoverTaskId = null;
  }

  function positionPopover(pop, anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    pop.classList.remove("hidden");
    pop.style.left = "8px";
    const left = Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8);
    const top = Math.min(rect.bottom + 4, window.innerHeight - pop.offsetHeight - 8);
    pop.style.left = `${Math.max(8, left)}px`;
    pop.style.top = `${Math.max(8, top)}px`;
  }

  function openTodoPopover(anchorEl, taskId) {
    closeBranchPopover();
    const task = getTaskById(taskId);
    if (!task) return;
    state.todoPopoverTaskId = taskId;
    const pop = $("todo-popover");
    pop.innerHTML = `
      <div class="popover-section-label">快速添加待办（逗号分隔可加多个）</div>
      <div class="inline-form">
        <input id="inline-todo-input" class="input" type="text" placeholder="输入待办，回车添加" />
        <button type="button" id="inline-todo-submit" class="btn btn-primary btn-sm">添加</button>
      </div>
    `;
    positionPopover(pop, anchorEl);

    const inp = $("inline-todo-input");
    const submit = async () => {
      const added = parseTodoInput(inp.value);
      if (!added.length) {
        closeTodoPopover();
        return;
      }
      const cur = getTaskById(taskId);
      if (!cur) return;
      const nextTodos = [...new Set([...(cur.todos || []), ...added])];
      closeTodoPopover();
      await patchTaskField(taskId, { todos: nextTodos });
    };
    $("inline-todo-submit").addEventListener("click", submit);
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeTodoPopover();
      }
    });
    setTimeout(() => inp.focus(), 20);
  }

  function openBranchPopover(anchorEl, taskId, branchId) {
    const task = getTaskById(taskId);
    if (!task) return;
    const branch = (task.branches || []).find((b) => b.id === branchId);
    if (!branch) return;

    state.popoverContext = { taskId, branchId };
    const curRc = branch.regr_case || "na";
    const pop = $("branch-popover");
    const statusItems = Object.entries(BRANCH_STATUS_META)
      .map(
        ([st, meta]) => `
        <button class="popover-item ${branch.status === st ? "active" : ""}" data-branch-status="${st}">
          <span>${meta.label}</span>
          <span class="muted">${st}</span>
        </button>`
      )
      .join("");
    const caseItems = Object.entries(REGR_CASE_META)
      .map(
        ([rc, meta]) => `
        <button class="popover-item ${curRc === rc ? "active" : ""}" data-branch-regr="${rc}">
          <span>${meta.label}</span>
          <span class="muted">${rc}</span>
        </button>`
      )
      .join("");
    pop.innerHTML = `
      <div class="popover-section-label">分支合入状态</div>
      ${statusItems}
      <div class="popover-divider"></div>
      <div class="popover-section-label">Regr Case 状态</div>
      ${caseItems}
    `;

    positionPopover(pop, anchorEl);
  }

  async function updateBranchFields(taskId, branchId, patchFields) {
    const task = getTaskById(taskId);
    if (!task) return;
    const nextBranches = (task.branches || []).map((b) =>
      b.id === branchId ? { ...b, ...patchFields } : { ...b }
    );
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: "PATCH",
        json: { branches: nextBranches },
      });
      state.tasks = res.tasks;
      renderCurrentView();
      if (state.selectedTaskId === taskId) renderDrawer();

      if (patchFields.status !== undefined) {
        const pendingCaseBranches = (res.task.branches || []).filter(
          (b) => b.regr_case && b.regr_case !== "na" && b.regr_case !== "done"
        );
        const caseHint = pendingCaseBranches.length > 0 ? `（提示：仍有 ${pendingCaseBranches.length} 个分支待补 Regr Case）` : "";
        if (res.auto_completed) {
          showToast(`所有分支均已合入，已自动将主任务标为已完成${caseHint}`, "success");
        } else if (res.all_branches_merged && res.task.status !== "done") {
          showToast(`所有绑定分支均已合入${caseHint}，是否将主任务标为已完成？`, "info", {
            label: "标记完成",
            onClick: () => patchTaskField(taskId, { status: "done" }),
          });
        }
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  // 按操作顺序合并连续勾选，避免后一请求基于旧完成集合覆盖前一次。
  let todoQueue = Promise.resolve();
  function editTodo(control, remove = false) {
    const id = control.closest("[data-owner]").dataset.owner;
    const item = remove ? control.dataset.todo : control.dataset.checkTodo;
    const checked = control.checked;
    todoQueue = todoQueue.then(async () => {
      const task = getTaskById(id);
      if (!task?.todos?.includes(item)) return;
      if (remove) {
        await patchTaskField(id, { todos: task.todos.filter((t) => t !== item) });
      } else {
        const done = new Set(task.completed_todos || []);
        if (checked) done.add(item);
        else done.delete(item);
        await patchTaskField(id, { completed_todos: [...done] });
      }
    }).catch((err) => showToast(err.message, "error"));
  }

  function syncTodoTags(taskId) {
    const current = getTaskById(taskId);
    if (state.selectedTaskId !== taskId || !current) return;
    $("dr-todo-tags").innerHTML = renderTodoTags(current.todos || [], current);
    $("dr-progress").innerHTML = todoProgress(current);
  }

  async function patchTaskField(taskId, patchObj, clearInput = null) {
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: "PATCH",
        json: patchObj,
      });
      state.tasks = res.tasks;
      if (clearInput && state.selectedTaskId === taskId) {
        const field = $(clearInput.id);
        if (field.value === clearInput.value) field.value = "";
      }
      renderCurrentView();
      if ("todos" in patchObj || "completed_todos" in patchObj) syncTodoTags(taskId);
      else if (state.selectedTaskId === taskId && !("pinned" in patchObj)) renderDrawer();
      updateDraftStatus();
      if (patchObj.status === "done") {
        showToast("任务已完成并计入完成汇总", "success");
      }
    } catch (err) {
      renderCurrentView();
      syncTodoTags(taskId);
      showToast(err.message, "error");
    }
  }

  // ---------- 右侧任务详情抽屉 ----------

  const draftFields = [
    "dr-title", "dr-bucket", "dr-status", "dr-domain", "dr-parent", "dr-is-project",
    "dr-blocked", "dr-followup", "dr-created-at", "dr-completed-at", "dr-notes",
    "dr-issue-add-input", "dr-todo-add-input", "dr-new-branch",
  ];
  let draftBaseline = null;
  let savingDrawer = false;

  function readDraft() {
    return Object.fromEntries(draftFields.map((id) => {
      const field = $(id);
      return [id, field.type === "checkbox" ? field.checked : field.value];
    }));
  }

  function draftChanges() {
    if (!state.selectedTaskId || !draftBaseline) return {};
    return Object.fromEntries(Object.entries(readDraft()).filter(([id, value]) => value !== draftBaseline[id]));
  }

  function updateDraftStatus() {
    const task = getTaskById(state.selectedTaskId);
    if (!task) return;
    const dirty = Object.keys(draftChanges()).length > 0;
    const indicator = $("drawer-save-status");
    indicator.classList.toggle("is-dirty", dirty);
    const label = savingDrawer ? "正在保存…" : dirty ? "有未保存修改" : `更新于 ${formatShortDate(task.updated_at)}`;
    if (indicator.textContent !== label) indicator.textContent = label;
  }

  function guardDrawerExit(proceed) {
    if (savingDrawer) return;
    if (!Object.keys(draftChanges()).length) {
      proceed();
      return;
    }
    openModal(`
      <h3 id="modal-title" class="modal-title">有未保存修改</h3>
      <p class="muted">离开这项任务前，要保存详情里的修改吗？</p>
      <div class="modal-actions draft-actions">
        <button class="btn btn-ghost" id="draft-continue">继续编辑</button>
        <button class="btn btn-secondary" id="draft-discard">放弃修改</button>
        <button class="btn btn-primary" id="draft-save">保存并离开</button>
      </div>`);
    $("draft-continue").onclick = closeModal;
    $("draft-discard").onclick = () => {
      draftBaseline = null;
      closeModal();
      proceed();
    };
    $("draft-save").onclick = async () => {
      const dialog = $("modal-dialog");
      dialog.setAttribute("aria-busy", "true");
      dialog.querySelectorAll("button").forEach((button) => { button.disabled = true; });
      const saved = await saveDrawerForm();
      dialog.removeAttribute("aria-busy");
      closeModal();
      if (saved) proceed();
    };
  }

  window.addEventListener("beforeunload", (event) => {
    if (!savingDrawer && !Object.keys(draftChanges()).length) return;
    event.preventDefault();
    event.returnValue = "";
  });

  function openDrawer(taskId) {
    const task = getTaskById(taskId);
    if (!task) return;
    if (state.selectedTaskId !== taskId) {
      guardDrawerExit(() => showDrawer(taskId));
    } else {
      showDrawer(taskId);
    }
  }

  function showDrawer(taskId) {
    if (state.selectedTaskId !== taskId) draftBaseline = null;
    state.selectedTaskId = taskId;
    $("task-drawer").classList.remove("hidden");
    renderDrawer();
    $("btn-close-drawer").focus({ preventScroll: true });
    if (state.view === "todo") renderTodoView();
    else if (state.view === "weekly") renderWeeklyView();
  }

  function closeDrawer() {
    guardDrawerExit(hideDrawer);
  }

  function hideDrawer() {
    draftBaseline = null;
    const previous = state.selectedTaskId;
    state.selectedTaskId = null;
    $("task-drawer").classList.add("hidden");
    if (state.view === "todo") renderTodoView();
    else if (state.view === "weekly") renderWeeklyView();
    if (previous) focusTask(0, previous);
  }

  function renderDrawer() {
    const task = getTaskById(state.selectedTaskId);
    if (!task) {
      hideDrawer();
      return;
    }

    $("drawer-type-badge").textContent = task.is_project ? "长期父项目" : task.parent_id ? "子任务" : "任务";

    const doneToggle = $("btn-drawer-done-toggle");
    doneToggle.textContent = task.status === "done" ? "重新打开" : "标为完成";

    const domains = getSortedDomains();
    const presetBranches = state.settings?.preset_branches || [];
    const directChildren = getChildren(task.id);

    const domainOpts =
      `<option value="">未分类</option>` +
      domains
        .map((d) => `<option value="${escapeHtml(d.id)}" ${task.domain_id === d.id ? "selected" : ""}>${escapeHtml(d.name)}</option>`)
        .join("");

    const parentOpts = buildParentSelectOptions(task.parent_id, task.id);

    const bucketOpts = Object.entries(BUCKET_META)
      .map(([k, v]) => `<option value="${k}" ${task.bucket === k ? "selected" : ""}>${v}</option>`)
      .join("");

    const statusOpts = Object.entries(STATUS_META)
      .map(([k, v]) => `<option value="${k}" ${task.status === k ? "selected" : ""}>${v.label}</option>`)
      .join("");

    const presetChips = presetBranches
      .map(
        (bn) =>
          `<button type="button" class="btn btn-secondary btn-xs" data-drawer-add-preset="${escapeHtml(bn)}">+ ${escapeHtml(bn)}</button>`
      )
      .join("");

    const branchRows = (task.branches || [])
      .map((b) => {
        const stOpts = Object.entries(BRANCH_STATUS_META)
          .map(([k, v]) => `<option value="${k}" ${b.status === k ? "selected" : ""}>${v.label}</option>`)
          .join("");
        const curRc = b.regr_case || "na";
        const rcOpts = Object.entries(REGR_CASE_META)
          .map(([k, v]) => `<option value="${k}" ${curRc === k ? "selected" : ""}>${v.label}</option>`)
          .join("");
        const mergedTimeRow =
          b.status === "merged"
            ? `<div class="branch-time-row">
                <span>合入时间：</span>
                <input type="datetime-local" class="branch-time-input" data-drawer-branch-merged-at="${escapeHtml(b.id)}" value="${escapeHtml(toDatetimeLocalValue(b.merged_at))}" />
              </div>`
            : "";
        return `
          <div class="branch-editor-row" data-branch-row="${escapeHtml(b.id)}">
            <div class="branch-editor-top">
              <span class="branch-name-mono">${escapeHtml(b.name)}</span>
              <div class="branch-editor-controls">
                <select class="inline-select" data-drawer-branch-status="${escapeHtml(b.id)}" title="分支代码合入状态">${stOpts}</select>
                <select class="inline-select" data-drawer-branch-regr="${escapeHtml(b.id)}" title="Regr Case 状态">${rcOpts}</select>
                <button type="button" class="btn btn-ghost btn-xs" data-drawer-branch-del="${escapeHtml(b.id)}" title="移除分支">${icon("close")}</button>
              </div>
            </div>
            ${mergedTimeRow}
          </div>
        `;
      })
      .join("");

    const thumbsHtml = (task.attachments || [])
      .map(
        (att) => `
        <div class="thumb-card" data-lightbox-src="/assets/${escapeHtml(att.filename)}" data-lightbox-caption="${escapeHtml(att.filename)} · ${escapeHtml(formatShortDate(att.created_at))}">
          <img src="/assets/${escapeHtml(att.filename)}" alt="${escapeHtml(att.filename)}" loading="lazy" />
          <button type="button" class="thumb-delete" data-del-att="${escapeHtml(att.id)}" title="删除图片">${icon("close")}</button>
        </div>
      `
      )
      .join("");

    const body = $("drawer-body");
    const sameTask = body.dataset.taskId === task.id;
    const draft = sameTask ? draftChanges() : {};
    const active = document.activeElement;
    const focused = sameTask && draftFields.includes(active?.id) ? active.id : null;
    const selection = focused ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    const scrollTop = sameTask ? body.scrollTop : 0;
    const showTimes = sameTask ? body.querySelector(".time-details")?.open : task.status === "done";
    body.dataset.taskId = task.id;
    body.innerHTML = `
      <div class="form-group">
        <input aria-label="任务标题" id="dr-title" class="input" type="text" value="${escapeHtml(task.title)}" />
      </div>

      <div class="drawer-grid-2">
        <div class="form-group">
          <label for="dr-bucket">工作区</label>
          <select id="dr-bucket" class="input">${bucketOpts}</select>
        </div>
        <div class="form-group">
          <label for="dr-status">状态</label>
          <select id="dr-status" class="input">${statusOpts}</select>
        </div>
      </div>

      <div class="drawer-grid-2">
        <div class="form-group">
          <label for="dr-domain">所属领域</label>
          <select id="dr-domain" class="input">${domainOpts}</select>
        </div>
        <div class="form-group">
          <label for="dr-parent">所属父任务 / 父项目</label>
          <select id="dr-parent" class="input" ${task.is_project ? "disabled" : ""}>${parentOpts}</select>
        </div>
      </div>

      <label class="checkbox-row">
        <input type="checkbox" id="dr-is-project" ${task.is_project ? "checked" : ""} />
        <span>长期项目 · 跟踪子任务进度</span>
      </label>

      <div class="drawer-grid-2">
        <div class="form-group">
          <label for="dr-blocked">阻塞原因</label>
          <input id="dr-blocked" class="input" type="text" value="${escapeHtml(task.blocked_reason || "")}" placeholder="等待外部评审 / 依赖上游合入…" />
        </div>
        <div class="form-group">
          <label for="dr-followup">计划跟进日期</label>
          <input id="dr-followup" class="input" type="date" value="${escapeHtml(task.followup_date || "")}" />
          <div class="date-actions">
            <button type="button" data-followup="1">明天</button>
            <button type="button" data-followup="7">一周后</button>
            <button type="button" data-followup="0">清除</button>
          </div>
        </div>
      </div>

      <div class="form-group">
        <label for="dr-todo-add-input">快捷待办 <span id="dr-progress">${todoProgress(task)}</span></label>
        <div id="dr-todo-tags" class="todo-tag-list">${renderTodoTags(task.todos || [], task)}</div>
        <div class="inline-form">
          <input id="dr-todo-add-input" class="input" type="text" placeholder="输入待办项（逗号分隔可一次添加多个，回车确认）" />
          <button type="button" id="dr-btn-add-todo" class="btn btn-secondary btn-sm">添加</button>
        </div>
      </div>

      <div class="form-group">
        <div style="display:flex;align-items:center;justify-content:space-between;">
          <label for="dr-issue-add-input">关联 Issue</label>
          ${
            (() => {
              const parent = task.parent_id ? getTaskById(task.parent_id) : null;
              const missing = (parent?.issues || []).filter((id) => !(task.issues || []).includes(id));
              return missing.length > 0
                ? `<button type="button" id="dr-btn-sync-parent-issues" class="btn btn-ghost btn-xs" title="导入父任务的 Ticket：${escapeHtml(missing.join(", "))}">+ 同步父任务 Ticket (${missing.length})</button>`
                : "";
            })()
          }
        </div>
        <div id="dr-issue-tags" class="issue-tag-list">${renderRemovableIssueTags(task.issues || [], "data-drawer-issue-del")}</div>
        <div class="inline-form">
          <input id="dr-issue-add-input" class="input" type="text" placeholder="输入 123、DEMO-123 或粘贴 URL（空格/逗号分隔可一次添加多个）" />
          <button type="button" id="dr-btn-add-issue" class="btn btn-secondary btn-sm">添加</button>
        </div>
      </div>

      <div class="divider"></div>

      <div>
        <div class="drawer-section-title">目标合入分支 (${(task.branches || []).length})</div>
        <div class="preset-branch-bar">${presetChips}</div>
        <div class="inline-form">
          <input id="dr-new-branch" class="input" type="text" placeholder="输入自定义分支名，如 hotfix-2.4" />
          <button type="button" id="dr-btn-add-branch" class="btn btn-secondary btn-sm">添加</button>
        </div>
        <div class="branch-editor-list">${branchRows || `<div class="muted small-note">未绑定多分支（按普通单分支任务处理）</div>`}</div>
      </div>

      <div class="divider"></div>

      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
          <div class="drawer-section-title" style="margin-bottom:0;">子任务 (${directChildren.length})</div>
          <button type="button" id="dr-btn-add-subtask" class="btn btn-secondary btn-xs">+ 添加子任务</button>
        </div>
        ${
          directChildren.length > 0
            ? `<div class="drawer-subtasks-list">${directChildren
                .map(
                  (c) => `
                <div class="drawer-subtask-item" data-open-subtask="${escapeHtml(c.id)}">
                  <span class="${c.status === "done" ? "muted" : ""}" style="${c.status === "done" ? "text-decoration:line-through;" : ""}">${escapeHtml(c.title)}</span>
                  <span class="pill pill-muted">${escapeHtml(STATUS_META[c.status]?.label || c.status)}</span>
                </div>`
                )
                .join("")}</div>`
            : `<div class="muted small-note">暂无子任务，点击右上角「+ 添加子任务」可继续拆分</div>`
        }
      </div>

      <div class="divider"></div>

      <div class="form-group">
        <label for="dr-notes">详情备注 / 排障记录 / 阶段结论</label>
        <textarea id="dr-notes" class="textarea" placeholder="记录关键结论、排查日志或周报补充说明…">${escapeHtml(task.notes || "")}</textarea>
      </div>

      <div>
        <div class="drawer-section-title">截图附件 (${(task.attachments || []).length})</div>
        <div id="dr-paste-zone" class="paste-zone">
          在抽屉打开状态下直接按 <strong>Ctrl + V</strong> 粘贴截图，或拖拽图片到此处，或点击选择文件
          <input id="dr-file-input" type="file" accept="image/*" multiple class="hidden" />
        </div>
        ${thumbsHtml ? `<div class="thumb-grid">${thumbsHtml}</div>` : ""}
      </div>
      <details class="time-details" ${showTimes ? "open" : ""}>
        <summary>${icon("calendar")} 创建与完成时间</summary>
        <div class="drawer-grid-2">
          <div class="form-group">
            <label for="dr-created-at">创建时间（可回填修改）</label>
            <input id="dr-created-at" class="input" type="datetime-local" value="${escapeHtml(toDatetimeLocalValue(task.created_at))}" />
          </div>
          <div class="form-group">
            <label for="dr-completed-at">完成时间（决定归属周报/月报）</label>
            <input id="dr-completed-at" class="input" type="datetime-local" value="${escapeHtml(toDatetimeLocalValue(task.completed_at))}" ${task.status === "done" ? "" : "disabled"} />
          </div>
        </div>
      </details>
    `;

    draftBaseline = readDraft();
    for (const [id, value] of Object.entries(draft)) {
      const field = $(id);
      if (field.type === "checkbox") field.checked = value;
      else {
        // 领域迁移或任务删除后，下拉框可能已经没有这个选项。
        if (field.tagName === "SELECT" && !Array.from(field.options).some((option) => option.value === value)) continue;
        field.value = value;
      }
    }
    $("dr-parent").disabled = $("dr-is-project").checked;
    $("dr-completed-at").disabled = $("dr-status").value !== "done";
    bindDrawerEvents(task);
    body.scrollTop = scrollTop;
    if (focused) {
      const field = $(focused);
      field.focus({ preventScroll: true });
      if (selection[0] !== null) field.setSelectionRange(...selection);
    }
    updateDraftStatus();
  }

  function bindDrawerEvents(task) {
    $("drawer-body").oninput = updateDraftStatus;
    $("drawer-body").onchange = updateDraftStatus;
    for (const btn of document.querySelectorAll("[data-followup]")) {
      btn.addEventListener("click", () => {
        const days = Number(btn.dataset.followup);
        const date = new Date();
        date.setDate(date.getDate() + days);
        $("dr-followup").value = days ? formatYMD(date) : "";
        updateDraftStatus();
      });
    }
    const isProjEl = $("dr-is-project");
    const parentEl = $("dr-parent");
    isProjEl.addEventListener("change", () => {
      parentEl.disabled = isProjEl.checked;
      if (isProjEl.checked) parentEl.value = "";
    });

    const addIssueFromInput = async () => {
      const inp = $("dr-issue-add-input");
      const raw = inp.value.trim();
      if (!raw) return;
      const added = parseIssueInput(raw, state.settings?.issue_config?.default_project);
      if (!added.length) return;
      const cur = getTaskById(task.id);
      if (!cur) return;
      const nextIssues = [...new Set([...(cur.issues || []), ...added])];
      await patchTaskField(task.id, { issues: nextIssues }, { id: inp.id, value: inp.value });
    };

    $("dr-btn-add-issue").addEventListener("click", addIssueFromInput);
    $("dr-issue-add-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        addIssueFromInput();
      }
    });

    document.querySelectorAll("[data-drawer-issue-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetIssue = btn.dataset.drawerIssueDel;
        const cur = getTaskById(task.id);
        if (!cur) return;
        const nextIssues = (cur.issues || []).filter((id) => id !== targetIssue);
        await patchTaskField(task.id, { issues: nextIssues });
      });
    });

    const addDrawerTodo = async () => {
      const inp = $("dr-todo-add-input");
      const added = parseTodoInput(inp.value);
      if (!added.length) return;
      const cur = getTaskById(task.id);
      if (!cur) return;
      const nextTodos = [...new Set([...(cur.todos || []), ...added])];
      await patchTaskField(task.id, { todos: nextTodos }, { id: inp.id, value: inp.value });
    };
    $("dr-btn-add-todo").addEventListener("click", addDrawerTodo);
    $("dr-todo-add-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        addDrawerTodo();
      }
    });
    const syncParentBtn = $("dr-btn-sync-parent-issues");
    if (syncParentBtn) {
      syncParentBtn.addEventListener("click", async () => {
        const cur = getTaskById(task.id);
        const parent = cur?.parent_id ? getTaskById(cur.parent_id) : null;
        if (!cur || !parent) return;
        const nextIssues = [...new Set([...(cur.issues || []), ...(parent.issues || [])])];
        await patchTaskField(task.id, { issues: nextIssues });
      });
    }

    const addSubBtn = $("dr-btn-add-subtask");
    if (addSubBtn) {
      addSubBtn.addEventListener("click", () => openCreateTaskModal({ parent_id: task.id, domain_id: task.domain_id }));
    }
    document.querySelectorAll("[data-open-subtask]").forEach((el) => {
      el.addEventListener("click", () => openDrawer(el.dataset.openSubtask));
    });

    document.querySelectorAll("[data-drawer-add-preset]").forEach((btn) => {
      btn.addEventListener("click", () => addBranchToDrawerTask(task.id, btn.dataset.drawerAddPreset));
    });

    $("dr-btn-add-branch").addEventListener("click", () => {
      const input = $("dr-new-branch");
      addBranchToDrawerTask(task.id, input.value, { id: input.id, value: input.value });
    });

    $("dr-new-branch").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        $("dr-btn-add-branch").click();
      }
    });

    const drStatusSel = $("dr-status");
    const drCompletedInput = $("dr-completed-at");
    if (drStatusSel && drCompletedInput) {
      drStatusSel.addEventListener("change", () => {
        const isDone = drStatusSel.value === "done";
        drCompletedInput.disabled = !isDone;
        if (isDone) drCompletedInput.closest("details").open = true;
        if (isDone && !drCompletedInput.value) {
          drCompletedInput.value = toDatetimeLocalValue(new Date().toISOString());
        } else if (!isDone) {
          drCompletedInput.value = "";
        }
      });
    }

    document.querySelectorAll("[data-drawer-branch-status]").forEach((sel) => {
      sel.addEventListener("change", () => {
        updateBranchFields(task.id, sel.dataset.drawerBranchStatus, { status: sel.value });
      });
    });

    document.querySelectorAll("[data-drawer-branch-regr]").forEach((sel) => {
      sel.addEventListener("change", () => {
        updateBranchFields(task.id, sel.dataset.drawerBranchRegr, { regr_case: sel.value });
      });
    });

    document.querySelectorAll("[data-drawer-branch-merged-at]").forEach((inp) => {
      inp.addEventListener("change", () => {
        const iso = fromDatetimeLocalValue(inp.value);
        if (iso) {
          updateBranchFields(task.id, inp.dataset.drawerBranchMergedAt, { merged_at: iso });
        }
      });
    });

    document.querySelectorAll("[data-drawer-branch-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const bid = btn.dataset.drawerBranchDel;
        const cur = getTaskById(task.id);
        if (!cur) return;
        const nextBranches = (cur.branches || []).filter((b) => b.id !== bid);
        await patchTaskField(task.id, { branches: nextBranches });
      });
    });

    const zone = $("dr-paste-zone");
    const fileInput = $("dr-file-input");
    zone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      for (const file of fileInput.files || []) {
        uploadImageFile(task.id, file);
      }
      fileInput.value = "";
    });

    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("drag-over");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("drag-over"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("drag-over");
      for (const file of e.dataTransfer?.files || []) {
        if (file.type.startsWith("image/")) uploadImageFile(task.id, file);
      }
    });

    document.querySelectorAll(".thumb-card").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("[data-del-att]")) return;
        openLightbox(card.dataset.lightboxSrc, card.dataset.lightboxCaption);
      });
    });

    document.querySelectorAll("[data-del-att]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const attId = btn.dataset.delAtt;
        try {
          const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/attachments/${encodeURIComponent(attId)}`, {
            method: "DELETE",
          });
          state.tasks = res.tasks;
          renderDrawer();
          renderCurrentView();
          showToast("图片已删除", "info");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });
  }

  async function addBranchToDrawerTask(taskId, branchName, clearInput) {
    const cur = getTaskById(taskId);
    if (!cur) return;
    const clean = branchName.trim();
    if (!clean) return;
    if ((cur.branches || []).some((b) => b.name === clean)) {
      showToast(`分支 ${clean} 已存在`, "info");
      return;
    }
    const nextBranches = [...(cur.branches || []), { name: clean, status: "pending" }];
    await patchTaskField(taskId, { branches: nextBranches }, clearInput);
  }

  async function saveDrawerForm() {
    const task = getTaskById(state.selectedTaskId);
    if (!task || savingDrawer) return false;
    const changes = draftChanges();
    if (!Object.keys(changes).length) return true;

    const title = $("dr-title").value.trim();
    if (!title) {
      showToast("任务标题不能为空", "error");
      return false;
    }
    const payload = {};
    const fields = {
      "dr-title": "title", "dr-bucket": "bucket", "dr-status": "status",
      "dr-domain": "domain_id", "dr-parent": "parent_id", "dr-is-project": "is_project",
      "dr-blocked": "blocked_reason", "dr-followup": "followup_date", "dr-notes": "notes",
    };
    for (const [id, key] of Object.entries(fields)) {
      if (id in changes) payload[key] = changes[id];
    }
    if ("title" in payload) payload.title = title;
    if ("blocked_reason" in payload) payload.blocked_reason = payload.blocked_reason.trim();
    for (const key of ["domain_id", "parent_id", "followup_date"]) {
      if (payload[key] === "") payload[key] = null;
    }
    if (payload.is_project) payload.parent_id = null;

    const issues = parseIssueInput(changes["dr-issue-add-input"], state.settings?.issue_config?.default_project);
    const todos = parseTodoInput(changes["dr-todo-add-input"]);
    if (issues.length) payload.issues = [...new Set([...(task.issues || []), ...issues])];
    if (todos.length) payload.todos = [...new Set([...(task.todos || []), ...todos])];
    const branch = changes["dr-new-branch"]?.trim();
    if (branch && !(task.branches || []).some((item) => item.name === branch)) {
      payload.branches = [...(task.branches || []), { name: branch, status: "pending" }];
    }
    const created = fromDatetimeLocalValue(changes["dr-created-at"]);
    if (created) payload.created_at = created;
    const completed = fromDatetimeLocalValue(changes["dr-completed-at"]);
    if (completed && $("dr-status").value === "done") payload.completed_at = completed;

    savingDrawer = true;
    const drawer = $("task-drawer");
    const wasInert = drawer.inert;
    drawer.inert = true;
    updateDraftStatus();
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(task.id)}`, { method: "PATCH", json: payload });
      state.tasks = res.tasks;
      draftBaseline = null;
      renderDrawer();
      renderCurrentView();
      showToast("已保存更改", "success");
      return true;
    } catch (err) {
      showToast(err.message, "error");
      return false;
    } finally {
      drawer.inert = wasInert;
      savingDrawer = false;
      updateDraftStatus();
    }
  }

  async function uploadImageFile(taskId, file) {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, {
          method: "POST",
          json: {
            data_url: reader.result,
            filename: file.name || "paste.png",
          },
        });
        state.tasks = res.tasks;
        if (state.selectedTaskId === taskId) renderDrawer();
        renderCurrentView();
        showToast("截图已保存", "success");
      } catch (err) {
        showToast(`上传失败: ${err.message}`, "error");
      }
    };
    reader.readAsDataURL(file);
  }

  function openCreateTaskModal(preset = {}) {
    const isMilestone = Boolean(preset.milestone);
    const parentTask = preset.parent_id ? getTaskById(preset.parent_id) : null;
    const domains = getSortedDomains();

    const presetBranches = state.settings?.preset_branches || [];

    const defaultDomain = preset.domain_id ?? (parentTask ? parentTask.domain_id : domains[0]?.id || "");
    const titleLabel = isMilestone
      ? `记录阶段产出（归属：${parentTask?.title || ""}）`
      : parentTask
      ? `新建子任务（归属：${parentTask.title}）`
      : state.bucket === "today" ? "新建任务并置顶" : "新建任务";

    openModal(`
      <div class="modal-heading">
        <h3 class="modal-title" id="modal-title">${escapeHtml(titleLabel)}</h3>
        <button id="m-close" class="btn btn-icon btn-ghost" aria-label="关闭">${icon("close")}</button>
      </div>
      <div class="form-group">
        <label for="m-title">${isMilestone ? "阶段产出内容 *" : "任务标题 *"}</label>
        <input id="m-title" class="input" type="text" placeholder="${isMilestone ? "如：定位内存泄漏根因并输出分析报告" : "输入任务名称…"}" autofocus />
      </div>

      ${
        isMilestone
          ? ""
          : `
        <div class="drawer-grid-2">
          <div class="form-group">
            <label for="m-bucket">工作区</label>
            <select id="m-bucket" class="input">
              <option value="active" ${state.bucket === "active" ? "selected" : ""}>当前活跃 (Active)</option>
              <option value="waiting" ${state.bucket === "waiting" ? "selected" : ""}>等待阻塞 (Waiting)</option>
              <option value="backlog" ${state.bucket === "backlog" ? "selected" : ""}>待办池 (Backlog)</option>
            </select>
          </div>
          <div class="form-group">
            <label for="m-domain">所属领域</label>
            <select id="m-domain" class="input">
              <option value="">未分类</option>
              ${domains.map((d) => `<option value="${escapeHtml(d.id)}" ${defaultDomain === d.id ? "selected" : ""}>${escapeHtml(d.name)}</option>`).join("")}
            </select>
          </div>
        </div>

        <div class="drawer-grid-2">
          <div class="form-group">
            <label for="m-parent">所属父任务 / 父项目（可选）</label>
            <select id="m-parent" class="input">
              ${buildParentSelectOptions(preset.parent_id || "")}
            </select>
          </div>
          <div class="form-group" style="justify-content:flex-end;">
            <label class="checkbox-row" style="height:34px;">
              <input type="checkbox" id="m-is-project" ${preset.parent_id ? "disabled" : ""} />
              <span>设为长期父项目</span>
            </label>
          </div>
        </div>
      `
      }

      <div class="form-group">
        <label for="m-issues">关联 Issue · 子任务自动继承</label>
        <div id="m-issue-tags" class="issue-tag-list"></div>
        <div class="inline-form">
          <input id="m-issues" class="input" type="text" placeholder="输入 123、DEMO-123 或粘贴 URL（回车或点添加）" />
          <button type="button" id="m-btn-add-issue" class="btn btn-secondary btn-sm">添加</button>
        </div>
      </div>

      ${
        isMilestone
          ? ""
          : `
        <div class="form-group">
          <label>目标合入分支 · 可多选</label>
          <div class="preset-branch-bar" id="m-branch-chips">
            ${presetBranches
              .map(
                (bn) => `
              <label class="toggle-chip">
                <input type="checkbox" value="${escapeHtml(bn)}" />
                <span>${escapeHtml(bn)}</span>
              </label>`
              )
              .join("")}
          </div>
          <input id="m-custom-branches" class="input" type="text" placeholder="其他分支（逗号分隔，留空表示单分支普通任务）" />
        </div>
      `
      }

      ${
        isMilestone
          ? ""
          : `
        <div class="form-group">
          <label for="m-todos">快捷待办 · 在列表中显示</label>
          <div id="m-todo-tags" class="todo-tag-list"></div>
          <div class="inline-form">
            <input id="m-todos" class="input" type="text" placeholder="输入待办，多个用逗号分隔" />
            <button type="button" id="m-btn-add-todo" class="btn btn-secondary btn-sm">添加</button>
          </div>
        </div>
      `
      }

      <div class="form-group">
        <label for="m-notes">备注（可选）</label>
        <textarea id="m-notes" class="textarea" style="min-height:70px;" placeholder="补充说明…"></textarea>
      </div>

      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" id="m-cancel">取消</button>
        <button type="button" class="btn btn-primary" id="m-submit">${isMilestone ? "记录并标为已完成" : "创建任务"}</button>
      </div>
    `);

    $("m-close").addEventListener("click", closeModal);
    const titleInput = $("m-title");

    let modalIssues = [...(parentTask?.issues || [])];
    function renderModalIssueTags() {
      const box = $("m-issue-tags");
      box.innerHTML = renderRemovableIssueTags(modalIssues, "data-modal-issue-del");
      box.querySelectorAll("[data-modal-issue-del]").forEach((btn) => {
        btn.addEventListener("click", () => {
          modalIssues = modalIssues.filter((id) => id !== btn.dataset.modalIssueDel);
          renderModalIssueTags();
        });
      });
    }
    renderModalIssueTags();

    function addModalIssueFromInput() {
      const inp = $("m-issues");
      const raw = inp.value.trim();
      if (!raw) return;
      const parsed = parseIssueInput(raw, state.settings?.issue_config?.default_project);
      if (parsed.length) {
        modalIssues = [...new Set([...modalIssues, ...parsed])];
        renderModalIssueTags();
      }
      inp.value = "";
    }
    $("m-btn-add-issue").addEventListener("click", addModalIssueFromInput);
    $("m-issues").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        addModalIssueFromInput();
      }
    });

    let modalTodos = [];
    if (!isMilestone) {
      function renderModalTodoTags() {
        const box = $("m-todo-tags");
        if (!box) return;
        box.innerHTML = renderTodoTags(modalTodos);
        box.querySelectorAll("[data-modal-todo-del]").forEach((btn) => {
          btn.addEventListener("click", () => {
            modalTodos = modalTodos.filter((td) => td !== btn.dataset.todo);
            renderModalTodoTags();
          });
        });
      }
      renderModalTodoTags();
      const addModalTodo = () => {
        const inp = $("m-todos");
        const parsed = parseTodoInput(inp.value);
        if (parsed.length) {
          modalTodos = [...new Set([...modalTodos, ...parsed])];
          renderModalTodoTags();
        }
        inp.value = "";
      };
      $("m-btn-add-todo").addEventListener("click", addModalTodo);
      $("m-todos").addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          addModalTodo();
        }
      });

      $("m-parent").addEventListener("change", () => {
        const pid = $("m-parent").value;
        const hasParent = Boolean(pid);
        $("m-is-project").disabled = hasParent;
        if (hasParent) {
          $("m-is-project").checked = false;
          const p = getTaskById(pid);
          if (p && p.issues && p.issues.length) {
            modalIssues = [...new Set([...modalIssues, ...p.issues])];
            renderModalIssueTags();
          }
        }
      });
    }

    $("m-cancel").addEventListener("click", closeModal);
    $("m-submit").addEventListener("click", async () => {
      const title = titleInput.value.trim();
      if (!title) {
        showToast("请输入任务标题", "error");
        titleInput.focus();
        return;
      }

      let payload;
      if (isMilestone) {
        payload = {
          title,
          parent_id: preset.parent_id,
          is_project: false,
          domain_id: defaultDomain || null,
          bucket: "active",
          status: "done",
          issues: [...new Set([...modalIssues, ...parseIssueInput($("m-issues").value, state.settings?.issue_config?.default_project)])],
          inherit_parent_issues: false,
          notes: $("m-notes").value,
        };
      } else {
        const selectedBranches = [...document.querySelectorAll("#m-branch-chips input:checked")].map((el) => el.value);
        const customBranches = $("m-custom-branches")
          .value.split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const branchNames = [...new Set([...selectedBranches, ...customBranches])];

        payload = {
          title,
          bucket: $("m-bucket").value,
          domain_id: $("m-domain").value || null,
          parent_id: $("m-is-project").checked ? null : $("m-parent").value || null,
          is_project: $("m-is-project").checked,
          pinned: state.bucket === "today",
          status: "todo",
          issues: [...new Set([...modalIssues, ...parseIssueInput($("m-issues").value, state.settings?.issue_config?.default_project)])],
          inherit_parent_issues: false,
          branches: branchNames.map((name) => ({ name, status: "pending" })),
          todos: [...new Set([...modalTodos, ...parseTodoInput($("m-todos")?.value || "")])],
          notes: $("m-notes").value,
        };
      }

      try {
        const res = await api("/api/tasks", { method: "POST", json: payload });
        state.tasks = res.tasks;
        closeModal();
        renderCurrentView();
        showToast(isMilestone ? "阶段产出已记录并计入完成汇总" : "任务已创建", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  function openDeleteTaskModal(taskId) {
    const task = getTaskById(taskId);
    if (!task) return;
    const count = getDescendantIds(taskId).size;
    const warning = Object.keys(draftChanges()).length
      ? '<p class="muted">回收站只保留已保存的内容，未保存的修改会丢失。</p>' : "";
    openModal(`
      <h3 class="modal-title" id="modal-title">移入回收站</h3>
      <p>「<strong>${escapeHtml(task.title)}</strong>」移入后可在 30 天内恢复。</p>
      ${warning}
      ${count ? `<label class="checkbox-row">
        <input type="radio" name="del-children-mode" value="detach" checked />
        <span>只移入此任务，直接子任务上移一层</span>
      </label>
      <label class="checkbox-row">
        <input type="radio" name="del-children-mode" value="delete" />
        <span>连同 ${count} 条下级任务和阶段产出一起移入</span>
      </label>` : ""}
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" id="m-cancel">取消</button>
        <button type="button" class="btn btn-danger" id="m-confirm-del">移入回收站</button>
      </div>
    `);
    $("m-cancel").onclick = closeModal;
    $("m-confirm-del").onclick = async () => {
      const mode = document.querySelector('input[name="del-children-mode"]:checked')?.value || "detach";
      const button = $("m-confirm-del");
      button.disabled = true;
      try {
        const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/trash`, {
          method: "POST", json: { children_action: mode },
        });
        state.tasks = res.tasks;
        if (button.isConnected) closeModal();
        if (state.selectedTaskId && !getTaskById(state.selectedTaskId)) hideDrawer();
        renderCurrentView();
        showToast(`已将 ${res.deleted_ids.length} 条任务移入回收站`, "info", {
          label: "撤销",
          onClick: () => restoreEntry(res.trash_id, renderCurrentView).catch((err) => showToast(err.message, "error")),
        });
      } catch (err) {
        button.disabled = false;
        showToast(err.message.includes("Not found:") ? "请重启 Python 服务以启用回收站" : err.message, "error");
      }
    };
  }

  // ---------- Lightbox ----------

  function openLightbox(src, caption) {
    $("lightbox-img").src = src;
    $("lightbox-caption").textContent = caption || "";
    $("lightbox").classList.remove("hidden");
  }

  function closeLightbox() {
    $("lightbox").classList.add("hidden");
    $("lightbox-img").src = "";
  }

  function focusTask(step, taskId = null) {
    const titles = [...document.querySelectorAll(".view-section.active .task-title-btn")];
    if (!titles.length) return;
    const index = titles.indexOf(document.activeElement);
    const next = index === -1 && step < 0 ? titles.length - 1 : Math.max(0, Math.min(titles.length - 1, index + step));
    const title = taskId ? titles.find((el) => el.dataset.id === taskId) : titles[next];
    title?.focus({ preventScroll: true });
    title?.scrollIntoView({ block: "nearest" });
  }

  return {
    closeBranchPopover, closeTodoPopover, openTodoPopover, openBranchPopover, updateBranchFields,
    editTodo, patchTaskField, openDrawer, closeDrawer, renderDrawer,
    saveDrawerForm, uploadImageFile, openCreateTaskModal, openDeleteTaskModal, closeLightbox,
    focusTask,
  };
}
