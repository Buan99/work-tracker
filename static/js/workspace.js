import { getTodayYMD } from "./dates.js";
import {
  STATUS_META, BRANCH_STATUS_META, REGR_CASE_META, BUCKET_META, state,
  getTaskById, getDomainById, getSortedDomains, getProgress, getAncestorTitles,
  matchesGlobalSearch,
} from "./state.js";
import { escapeHtml, $, icon } from "./ui.js";
import { renderTodoTags, todoProgress, renderIssueCapsules } from "./fields.js";

// ---------- Current Todo 筛选与渲染 ----------

function taskMatchesFilters(task) {
  if (!matchesGlobalSearch(task)) return false;

  if (state.filterDomain) {
    if (state.filterDomain === "__none__") {
      if (task.domain_id && getDomainById(task.domain_id)) return false;
    } else if (task.domain_id !== state.filterDomain) {
      return false;
    }
  }

  if (state.filterBranch) {
    const branches = task.branches || [];
    if (state.filterBranch === "__unmerged__") {
      if (!branches.some((b) => b.status !== "merged")) return false;
    } else {
      if (!branches.some((b) => b.name === state.filterBranch && b.status !== "merged")) return false;
    }
  }

  if (state.filterBlocked && !needsAttention(task)) return false;

  return true;
}

function needsAttention(task) {
  return task.status === "blocked" || task.bucket === "waiting" ||
    (task.branches || []).some((b) => b.status === "blocked");
}

// 每个任务只进入最高优先级的一组；今日关注不是可写入的工作区。
const focusGroups = [
  ["置顶", "var(--warning)"], ["已逾期", "var(--danger)"], ["今天跟进", "var(--accent)"],
  ["等待与阻塞", "var(--purple)"], ["已合入 · Case 未完成", "var(--cyan)"],
];

function focusRank(task, today) {
  if (task.pinned) return 0;
  if (task.followup_date && task.followup_date < today) return 1;
  if (task.followup_date === today) return 2;
  if (needsAttention(task)) return 3;
  const branches = task.branches || [];
  if (branches.every((b) => b.status === "merged") &&
      branches.some((b) => ["todo", "writing", "pr"].includes(b.regr_case))) return 4;
  return -1;
}

function followupLabel(date, today) {
  // 只计算日历日差值，避免切换夏令时带来的偏差。
  const days = (Date.parse(date) - Date.parse(today)) / 86400000;
  if (days < 0) return `已逾期 ${-days} 天`;
  if (days === 0) return "今天跟进";
  if (days === 1) return "明天跟进";
  return `跟进 ${date}`;
}

function getWorkspaceTasks(today) {
  const counts = { active: 0, waiting: 0, backlog: 0, today: 0 };
  const tasks = [];
  for (const task of state.tasks) {
    if (task.status === "done") continue;
    counts[task.bucket]++;
    const focus = focusRank(task, today) >= 0;
    if (focus) counts.today++;
    if (state.bucket === "today" ? focus : task.bucket === state.bucket) tasks.push(task);
  }
  for (const [key, count] of Object.entries(counts)) $("badge-" + key).textContent = count;
  return tasks.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
}

let filterTasks = null;
let filterSettings = null;

function populateFilterDropdowns() {
  const hasFilter = Boolean(state.filterDomain || state.filterBranch || state.filterBlocked || state.search.trim());
  $("btn-reset-filters").classList.toggle("hidden", !hasFilter);
  if (filterTasks === state.tasks && filterSettings === state.settings) {
    $("filter-domain").value = state.filterDomain;
    $("filter-branch").value = state.filterBranch;
    return;
  }
  filterTasks = state.tasks;
  filterSettings = state.settings;
  const domainSel = $("filter-domain");
  const prevDomain = state.filterDomain;
  const domains = getSortedDomains();
  domainSel.innerHTML =
    `<option value="">全部领域</option>` +
    domains.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`).join("") +
    `<option value="__none__">未分类</option>`;
  domainSel.value = prevDomain;

  const branchSel = $("filter-branch");
  const prevBranch = state.filterBranch;
  const unmergedNames = new Set();
  for (const t of state.tasks) {
    if (t.status === "done") continue;
    for (const b of t.branches || []) {
      if (b.status !== "merged" && b.name) unmergedNames.add(b.name);
    }
  }
  branchSel.innerHTML =
    `<option value="">全部分支</option>` +
    `<option value="__unmerged__">仅看有未合入分支</option>` +
    [...unmergedNames]
      .sort()
      .map((bn) => `<option value="${escapeHtml(bn)}">未合入: ${escapeHtml(bn)}</option>`)
      .join("");
  branchSel.value = [...branchSel.options].some((o) => o.value === prevBranch) ? prevBranch : "";
  state.filterBranch = branchSel.value;
}

function buildTaskRowHtml(task, opts = {}) {
  const depth = Number(opts.depth || (opts.isSubtask ? 1 : 0));
  const isSub = depth > 0;
  const isProj = Boolean(task.is_project);
  const domains = opts.domains;
  const curDomainId = task.domain_id && getDomainById(task.domain_id) ? task.domain_id : "";

  const { doneCount, totalCount } = getProgress(task.id);
  const hasVisibleChildren = Boolean(opts.hasVisibleChildren);
  const hasAnyChildren = totalCount > 0;

  let progressHtml = "";
  let expandHtml = "";
  let projectQuickBtns = "";

  if (isProj || hasAnyChildren || hasVisibleChildren) {
    const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
    const collapsed = state.collapsedProjects.has(task.id);
    if (hasVisibleChildren) {
      expandHtml = `<button class="expand-btn" data-action="toggle-project" data-id="${escapeHtml(task.id)}" title="展开/折叠子任务" aria-expanded="${!collapsed}">${icon("right")}</button>`;
    }
    if (totalCount > 0 || isProj) {
      progressHtml = `
        <span class="progress-pill" title="子任务完成进度（含嵌套子任务）">
          <span>${doneCount}/${totalCount}</span>
          <span class="mini-bar"><span class="mini-bar-fill" style="width:${pct}%"></span></span>
        </span>`;
    }
  }

  if (isProj) {
    projectQuickBtns = `
      <button class="btn btn-secondary btn-xs" data-action="quick-subtask" data-id="${escapeHtml(task.id)}" title="在此父项目下新建子任务">+ 子任务</button>
      <button class="btn btn-secondary btn-xs" data-action="quick-milestone" data-id="${escapeHtml(task.id)}" title="快速记录一条已完成阶段产出并计入汇总">+ 记阶段产出</button>
    `;
  } else {
    projectQuickBtns = `
      <button class="btn btn-ghost btn-xs" data-action="quick-subtask" data-id="${escapeHtml(task.id)}" title="为此任务添加子任务">+ 子任务</button>
    `;
  }

  let parentPrefixHtml = "";
  if (!isSub && task.parent_id && opts.showParentPrefix) {
    const ancestors = getAncestorTitles(task);
    if (ancestors.length > 0) {
      parentPrefixHtml = `<span class="parent-prefix">[${escapeHtml(ancestors.join(" / "))}]</span>`;
    }
  }

  const compact = state.settings.ui.compact;
  const branchesHtml = (task.branches || [])
    .filter((b) => !compact || b.status === "blocked")
    .map((b) => {
      const meta = BRANCH_STATUS_META[b.status] || BRANCH_STATUS_META.pending;
      const rc = b.regr_case || "na";
      const rcMeta = REGR_CASE_META[rc] || REGR_CASE_META.na;
      const rcHtml = rc !== "na" && rcMeta.short
        ? ` <span class="branch-case-badge rc-${escapeHtml(rc)}">${escapeHtml(rcMeta.short)}</span>`
        : "";
      return `<button class="branch-pill st-${escapeHtml(b.status)}" data-action="branch-popover" data-task-id="${escapeHtml(task.id)}" data-branch-id="${escapeHtml(b.id)}" title="点击切换分支状态或 Regr Case 状态">${icon("branch")}${escapeHtml(b.name)} · ${escapeHtml(meta.short)}${rcHtml}</button>`;
    })
    .join("");

  const metaTags = [];
  if (task.blocked_reason && (task.status === "blocked" || task.bucket === "waiting")) {
    metaTags.push(`<span class="meta-tag blocked">阻塞: ${escapeHtml(task.blocked_reason)}</span>`);
  }
  if (task.followup_date && task.status !== "done") {
    const today = opts.today;
    let cls = "meta-tag";
    if (task.followup_date < today) cls += " overdue";
    else if (task.followup_date === today) cls += " today";
    metaTags.push(`<span class="${cls}" title="${escapeHtml(task.followup_date)}">${icon("calendar")} ${escapeHtml(followupLabel(task.followup_date, today))}</span>`);
  }
  if (!compact && (task.attachments || []).length > 0) {
    metaTags.push(`<span class="meta-tag">${icon("image")} 附件 ${task.attachments.length}</span>`);
  }
  if (!compact && (task.notes || "").trim()) {
    metaTags.push(`<span class="meta-tag">${icon("note")} 备注</span>`);
  }

  const statusOptions = Object.entries(STATUS_META)
    .map(([k, v]) => `<option value="${k}" ${task.status === k ? "selected" : ""}>${v.label}</option>`)
    .join("");

  const domainOptions =
    `<option value="" ${!curDomainId ? "selected" : ""}>未分类</option>` +
    domains
      .map((d) => `<option value="${escapeHtml(d.id)}" ${curDomainId === d.id ? "selected" : ""}>${escapeHtml(d.name)}</option>`)
      .join("");

  const isCtxParent = Boolean(opts.isContextParent);
  const ctxOriginLabel = task.status === "done" ? "已完成" : BUCKET_META[task.bucket] || task.bucket;
  const ctxBadgeHtml = isCtxParent || state.bucket === "today"
    ? `<span class="context-bucket-tag" title="所属工作区">${escapeHtml(ctxOriginLabel)}</span>`
    : "";

  const rowClasses = [
    "task-row",
    opts.repeatsDomain ? "repeats-domain" : "",
    task.status === "blocked" ? "is-blocked" : "",
    isProj ? "is-project-row" : "",
    isSub ? "is-subtask-row" : "",
    isCtxParent ? "is-context-parent" : "",
    state.selectedTaskId === task.id ? "is-selected" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const todosHtml = compact ? "" : renderTodoTags(task.todos || [], task);
  const addTodoBtnHtml = `<button type="button" class="todo-quick-add-btn" data-action="inline-todo-add" data-id="${escapeHtml(task.id)}" title="快速添加待办">+ 待办</button>`;

  const indentStyle = depth > 0 ? ` style="--depth:${depth};"` : "";
  const guideHtml = depth > 0 ? `<span class="tree-indent-guide" aria-hidden="true">${icon("child")}</span>` : "";

  return `
    <div class="${rowClasses}" data-task-id="${escapeHtml(task.id)}"${indentStyle}>
      <div class="task-main">
        <div class="task-top-line">
          ${task.status !== "done" ? `<button class="pin-btn" data-action="pin" data-id="${escapeHtml(task.id)}" aria-pressed="${!!task.pinned}" title="${task.pinned ? "取消置顶" : "置顶并加入今日关注"}">${icon("star")}</button>` : ""}
          ${guideHtml}
          ${expandHtml}
          ${isProj ? `<span class="project-badge">长期项目</span>` : ""}
          ${ctxBadgeHtml}
          ${parentPrefixHtml}
          <button class="task-title-btn ${task.status === "done" ? "is-done" : ""}" data-action="open-drawer" data-id="${escapeHtml(task.id)}">${escapeHtml(task.title)}</button>
          ${progressHtml}
          ${todoProgress(task)}
          ${renderIssueCapsules(task)}
        </div>
        ${todosHtml || branchesHtml || metaTags.length ? `<div class="task-meta-line">${todosHtml}${branchesHtml}${metaTags.join("")}</div>` : ""}
      </div>
      <div class="task-actions">
        ${addTodoBtnHtml}
        ${projectQuickBtns}
        <select class="inline-select" data-action="inline-domain" data-id="${escapeHtml(task.id)}" title="切换所属领域">${domainOptions}</select>
        <select class="inline-select status-${escapeHtml(task.status)}" data-action="inline-status" data-id="${escapeHtml(task.id)}" title="切换任务状态">${statusOptions}</select>
      </div>
    </div>
  `;
}

function buildFocusGroups(tasks, today) {
  const groups = focusGroups.map(([title, color]) => ({ title, color, items: [] }));
  for (const task of tasks) {
    if (!taskMatchesFilters(task)) continue;
    groups[focusRank(task, today)].items.push({ task, children: [], showParentPrefix: true });
  }
  return groups.filter((g) => g.items.length);
}

// 只连接命中的任务和它们的祖先。按原始顺序挂接，父节点不必先出现。
export function buildWorkspaceGroups(unfinishedInBucket) {
  const matches = unfinishedInBucket.filter(taskMatchesFilters);
  if (state.groupBy === "status") {
    const colors = { blocked: "var(--danger)", ci: "var(--cyan)", pr: "var(--purple)",
      dev: "var(--accent)", todo: "var(--text-muted)" };
    return Object.entries(colors).map(([status, color]) => ({
      title: STATUS_META[status].label, color,
      items: matches.filter((task) => task.status === status)
        .map((task) => ({ task, children: [], showParentPrefix: true })),
    })).filter((group) => group.items.length);
  }

  const bucketIds = new Set(unfinishedInBucket.map((t) => t.id));
  const nodes = new Map();
  for (let task of matches) {
    while (task && !nodes.has(task.id)) {
      nodes.set(task.id, { task, children: [], isContextParent: !bucketIds.has(task.id) });
      task = getTaskById(task.parent_id);
    }
  }
  const roots = [];
  function attach(node) {
    const parent = nodes.get(node.task.parent_id);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  for (const task of unfinishedInBucket) {
    const node = nodes.get(task.id);
    if (node) attach(node);
  }
  for (const node of nodes.values()) {
    if (node.isContextParent) attach(node);
  }

  if (state.groupBy === "project") {
    const groups = [];
    const standalone = [];
    for (const node of roots) {
      if (!node.task.is_project) standalone.push(node);
      else groups.push({
        title: `长期项目 · ${node.task.title}`,
        color: getDomainById(node.task.domain_id)?.color || "var(--purple)",
        items: [node],
      });
    }
    if (standalone.length) groups.push({ title: "独立任务", color: "var(--text-muted)", items: standalone });
    return groups;
  }

  const groups = new Map();
  for (const d of getSortedDomains()) groups.set(d.id, { domainId: d.id, title: d.name, color: d.color, items: [] });
  groups.set("__none__", { domainId: "__none__", title: "未分类", color: "var(--text-muted)", items: [] });
  for (const node of roots) {
    const group = groups.get(node.task.domain_id) || groups.get("__none__");
    group.items.push(node);
  }
  return [...groups.values()].filter((group) => group.items.length);
}

export function renderTodoView() {
  const today = getTodayYMD();
  const unfinishedInBucket = getWorkspaceTasks(today);
  const focus = state.bucket === "today";
  $("view-todo").classList.toggle("compact", !!state.settings.ui.compact);
  $("btn-density").setAttribute("aria-pressed", !!state.settings.ui.compact);
  $("btn-density").title = state.settings.ui.compact ? "切换到舒适模式" : "切换到紧凑模式";
  document.querySelector(".toolbar-controls .segmented").classList.toggle("hidden", focus);
  populateFilterDropdowns();

  document.querySelectorAll(".bucket-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.bucket === state.bucket);
    btn.setAttribute("aria-pressed", btn.dataset.bucket === state.bucket);
  });
  document.querySelectorAll(".seg-btn[data-group]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.group === state.groupBy);
  });

  const container = $("todo-list-container");

  const groups = focus ? buildFocusGroups(unfinishedInBucket, today) : buildWorkspaceGroups(unfinishedInBucket);

  if (groups.length === 0) {
    let heading = "当前没有活跃任务";
    let hint = "可以回顾已完成的工作，或到待办池挑选下一项任务。";
    let action = "查看完成汇总";
    let onClick = () => document.querySelector('[data-view="weekly"]').click();
    if (state.search.trim()) {
      heading = "没有找到匹配的任务";
      hint = "试试其他关键词，或清除搜索查看当前工作区。";
      action = "清除搜索";
      onClick = () => $("clear-search-btn").click();
    } else if (state.filterDomain || state.filterBranch || state.filterBlocked) {
      heading = "没有符合筛选条件的任务";
      hint = "重置筛选后可以查看当前工作区的全部任务。";
      action = "重置筛选";
      onClick = () => $("btn-reset-filters").click();
    } else if (focus) {
      heading = "今天没有需要跟进的任务";
      hint = "点击任务旁的星标置顶。到期、等待阻塞和全部合入后仍待补 Case 的任务也会自动出现在这里。";
      action = "查看当前活跃";
      onClick = () => document.querySelector('[data-bucket="active"]').click();
    } else if (!state.tasks.length || state.bucket !== "active") {
      heading = { active: "记录你的第一项工作", waiting: "暂无等待中的任务", backlog: "待办池还是空的" }[state.bucket];
      hint = "按 N 新建任务，之后可以随时补充分支、待办和备注。";
      action = "新建任务";
      onClick = () => $("btn-new-task").click();
    }
    container.innerHTML = `
      <div class="empty-state">
        ${icon(state.search.trim() ? "search" : "list")}
        <h4>${heading}</h4><p>${hint}</p>
        <button class="btn btn-secondary btn-sm">${action}</button>
      </div>`;
    container.querySelector("button").addEventListener("click", onClick);
    return;
  }

  const domains = getSortedDomains();
  container.innerHTML = groups
    .map((grp) => {
      let count = 0;
      const rows = [];
      const stack = grp.items.map((entry) => ({ entry, depth: 0 })).reverse();
      while (stack.length) {
        const { entry, depth } = stack.pop();
        if (!entry.isContextParent) count += 1;
        rows.push(buildTaskRowHtml(entry.task, {
          today, depth, domains,
          repeatsDomain: grp.domainId === (entry.task.domain_id || "__none__"),
          hasVisibleChildren: entry.children.length > 0,
          showParentPrefix: entry.showParentPrefix,
          isContextParent: entry.isContextParent,
        }));
        if (!state.collapsedProjects.has(entry.task.id)) {
          for (let i = entry.children.length - 1; i >= 0; i--) {
            stack.push({ entry: entry.children[i], depth: depth + 1 });
          }
        }
      }
      const rowsHtml = rows.join("");

      return `
        <div class="group-section">
          <div class="group-header">
            <div class="group-header-left">
              <span class="domain-dot" style="background:${escapeHtml(grp.color)}"></span>
              <span>${escapeHtml(grp.title)}</span>
            </div>
            <span class="group-count">${count} 项</span>
          </div>
          <div class="group-body">${rowsHtml}</div>
        </div>
      `;
    })
    .join("");
}
