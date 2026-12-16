import { getPeriodRange, isTimestampInRange } from "./dates.js";
import {
  STATUS_META, PERIOD_NAV_LABELS, state, getTaskById, getDomainById,
  getSortedDomains, getAncestorTitles, matchesGlobalSearch,
} from "./state.js";
import { escapeHtml, $, icon } from "./ui.js";
import { formatIssueMarkdown, getDoneDisplayIssues, renderIssueLabel } from "./fields.js";

// ---------- Done 汇总（按周 / 按月 / 按年 / 自定义时间段）与飞书 Markdown 导出 ----------

export function computeDoneReport() {
  const period = getPeriodRange(
    state.donePeriodType,
    state.donePeriodOffset,
    state.doneCustomStart,
    state.doneCustomEnd
  );
  const entries = [];
  let completedTasksCount = 0;
  let mergedBranchesCount = 0;

  for (const t of state.tasks) {
    if (!matchesGlobalSearch(t)) continue;

    const doneInRange = t.status === "done" && isTimestampInRange(t.completed_at, period.start, period.end);
    const mergedInRange = (t.branches || []).filter(
      (b) => b.status === "merged" && isTimestampInRange(b.merged_at, period.start, period.end)
    );

    if (!doneInRange && mergedInRange.length === 0) continue;

    if (doneInRange) completedTasksCount += 1;
    mergedBranchesCount += mergedInRange.length;

    const ancestors = getAncestorTitles(t);
    const { issues, inherited: issuesInherited } = getDoneDisplayIssues(t);
    const domain = getDomainById(t.domain_id);

    entries.push({
      task: t,
      kind: doneInRange ? "done" : "branch_only",
      parentTitle: ancestors.length > 0 ? ancestors.join(" / ") : null,
      issues,
      issuesInherited,
      mergedBranchNames: mergedInRange.map((b) => b.name),
      domainId: domain ? domain.id : "__none__",
      domainName: domain ? domain.name : "未分类",
      domainColor: domain ? domain.color : "#64748b",
      domainOrder: domain ? domain.order : 9999,
    });
  }

  const domainSet = new Set(entries.map((e) => e.domainId));
  let groups = [];

  if (state.doneGroupBy === "status") {
    const statusOrder = ["done", "ci", "pr", "dev", "blocked", "todo"];
    const statusColors = {
      done: "#10b981",
      ci: "#38bdf8",
      pr: "#a78bfa",
      dev: "#3b82f6",
      blocked: "#ef4444",
      todo: "#64748b",
    };
    for (const st of statusOrder) {
      const matched = entries.filter((e) => e.task.status === st);
      if (matched.length > 0) {
        const label = st === "done" ? "已完成 (Done)" : `${STATUS_META[st]?.label || st}（仅分支合入）`;
        groups.push({ id: st, name: label, color: statusColors[st], items: matched });
      }
    }
  } else if (state.doneGroupBy === "project") {
    const projMap = new Map();
    const standalone = [];

    function findRootProject(task) {
      if (task.is_project) return task;
      const visited = new Set([task.id]);
      let curId = task.parent_id;
      let lastAnc = null;
      while (curId && !visited.has(curId)) {
        visited.add(curId);
        const anc = getTaskById(curId);
        if (!anc) break;
        if (anc.is_project) return anc;
        lastAnc = anc;
        curId = anc.parent_id;
      }
      return lastAnc;
    }

    for (const e of entries) {
      const rootProj = findRootProject(e.task);
      if (rootProj) {
        if (!projMap.has(rootProj.id)) {
          const dom = getDomainById(rootProj.domain_id);
          const prefix = rootProj.is_project ? "长期项目 · " : "父任务 · ";
          projMap.set(rootProj.id, {
            id: rootProj.id,
            name: `${prefix}${rootProj.title}`,
            color: dom ? dom.color : "#a78bfa",
            issues: Array.isArray(rootProj.issues) ? rootProj.issues.filter(Boolean) : [],
            items: [],
          });
        }
        projMap.get(rootProj.id).items.push(e);
      } else {
        standalone.push(e);
      }
    }

    groups = [...projMap.values()];
    if (standalone.length > 0) {
      groups.push({ id: "__standalone__", name: "独立任务", color: "#64748b", items: standalone });
    }
  } else {
    const groupedMap = new Map();
    for (const d of getSortedDomains()) {
      groupedMap.set(d.id, { id: d.id, name: d.name, color: d.color, items: [] });
    }
    groupedMap.set("__none__", { id: "__none__", name: "未分类", color: "#64748b", items: [] });

    for (const e of entries) {
      if (!groupedMap.has(e.domainId)) {
        groupedMap.set(e.domainId, { id: e.domainId, name: e.domainName, color: e.domainColor, items: [] });
      }
      groupedMap.get(e.domainId).items.push(e);
    }
    groups = [...groupedMap.values()].filter((g) => g.items.length > 0);
  }

  return {
    period,
    groups,
    totalItems: entries.length,
    completedTasksCount,
    mergedBranchesCount,
    domainCount: domainSet.size,
  };
}

export function buildDoneMarkdown(report, mode = "concise") {
  const lines = [`# ${report.period.reportTitle} ${report.period.label}`, ""];
  if (report.groups.length === 0) {
    lines.push("所选时间段内暂无已完成任务或分支合入记录。");
    return lines.join("\n") + "\n";
  }

  for (const grp of report.groups) {
    const grpIssueMd =
      Array.isArray(grp.issues) && grp.issues.length > 0
        ? " (" + grp.issues.map(formatIssueMarkdown).join(", ") + ")"
        : "";
    lines.push(`## ${grp.name}${grpIssueMd}`);
    for (const item of grp.items) {
      const prefix = item.parentTitle ? `[${item.parentTitle}] ` : "";
      const issueMd =
        item.issues.length > 0
          ? " (" + item.issues.map(formatIssueMarkdown).join(", ") + ")"
          : "";

      let line = "";
      if (item.kind === "done") {
        const brPart = item.mergedBranchNames.length > 0 ? ` · 合入分支：${item.mergedBranchNames.join(", ")}` : "";
        line = `- [x] ${prefix}${item.task.title}${issueMd}${brPart}`;
      } else {
        line = `- [x] ${prefix}${item.task.title}${issueMd} · 合入分支：${item.mergedBranchNames.join(", ")}`;
      }
      lines.push(line);

      if (mode === "detailed" && (item.task.notes || "").trim()) {
        const noteLines = item.task.notes.trim().split(/\r?\n/);
        for (const nl of noteLines) {
          if (nl.trim()) lines.push(`  - ${nl.trim()}`);
        }
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function renderWeeklyView() {
  const type = state.donePeriodType;
  const navMeta = PERIOD_NAV_LABELS[type] || PERIOD_NAV_LABELS.week;

  document.querySelectorAll(".seg-btn[data-period-type]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.periodType === type);
  });

  const isCustom = type === "custom";
  $("period-step-controls").classList.toggle("hidden", isCustom);
  $("period-custom-controls").classList.toggle("hidden", !isCustom);

  if (!isCustom) {
    $("btn-period-prev").textContent = navMeta.prev;
    $("btn-period-curr").textContent = navMeta.curr;
    $("btn-period-next").textContent = navMeta.next;
  } else {
    $("done-custom-start").value = state.doneCustomStart;
    $("done-custom-end").value = state.doneCustomEnd;
  }

  const report = computeDoneReport();
  $("week-range-label").textContent = report.period.label;

  document.querySelectorAll(".seg-btn[data-done-group]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.doneGroup === state.doneGroupBy);
  });
  document.querySelectorAll(".seg-btn[data-weekly-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.weeklyMode === state.weeklyMode);
  });

  $("weekly-stats").innerHTML = `
    <div class="stat-card">
      <div class="stat-label">${escapeHtml(navMeta.unit)}产出条目（已防重）</div>
      <div class="stat-value">${report.totalItems}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">闭环完成任务</div>
      <div class="stat-value">${report.completedTasksCount}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">分支合入次数</div>
      <div class="stat-value">${report.mergedBranchesCount}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">覆盖领域</div>
      <div class="stat-value">${report.domainCount}</div>
    </div>
  `;

  $("report-text").textContent = buildDoneMarkdown(report, state.weeklyMode);
  const content = $("weekly-content");
  if (report.groups.length === 0) {
    content.innerHTML = `
      <div class="empty-state">
        ${icon("report")}
        <h4>${escapeHtml(report.period.label)} 暂无产出记录</h4>
        <p class="muted">将任务标为「已完成」或将分支标为「已合入」后，将自动汇总到此视图中。</p>
      </div>
    `;
    return;
  }

  content.innerHTML = report.groups
    .map((grp) => {
      const itemsHtml = grp.items
        .map((item) => {
          const prefixHtml = item.parentTitle
            ? `<span class="parent-prefix">[${escapeHtml(item.parentTitle)}]</span>`
            : "";
          const issuesHtml = item.issues
            .map((id) => {
              const cls = item.issuesInherited ? "issue-capsule inherited" : "issue-capsule";
              const tip = item.issuesInherited ? `继承自父任务 · 点击打开 ${id}` : `点击打开 Ticket ${id}`;
              return renderIssueLabel(id, { className: cls, title: tip, arrow: true });
            })
            .join("");

          const branchBadge =
            item.mergedBranchNames.length > 0
              ? `<span class="branch-pill st-merged">合入分支：${escapeHtml(item.mergedBranchNames.join(", "))}</span>`
              : "";

          const titleText =
            item.kind === "done"
              ? escapeHtml(item.task.title)
              : `[${escapeHtml(item.task.title)}] <span class="muted">（主任务未闭环，该时段增量合入）</span>`;

          const notesHtml =
            state.weeklyMode === "detailed" && (item.task.notes || "").trim()
              ? `<div class="weekly-notes">${escapeHtml(item.task.notes.trim())}</div>`
              : "";

          return `
            <div class="weekly-item ${state.selectedTaskId === item.task.id ? "is-selected" : ""}" data-task-id="${escapeHtml(item.task.id)}">
              <div class="weekly-item-top">
                <span class="weekly-check">✓</span>
                ${issuesHtml}
                ${prefixHtml}
                <button class="task-title-btn" data-action="open-drawer" data-id="${escapeHtml(item.task.id)}">${titleText}</button>
                ${branchBadge}
              </div>
              ${notesHtml}
            </div>
          `;
        })
        .join("");

      const grpIssuesHtml =
        Array.isArray(grp.issues) && grp.issues.length > 0
          ? grp.issues
              .map(
                (id) =>
                  renderIssueLabel(id, { className: "issue-capsule", title: `点击打开 Ticket ${id}`, arrow: true })
              )
              .join("")
          : "";

      return `
        <div class="group-section">
          <div class="group-header">
            <div class="group-header-left">
              <span class="domain-dot" style="background:${escapeHtml(grp.color)}"></span>
              <span>${escapeHtml(grp.name)}</span>
              ${grpIssuesHtml}
            </div>
            <span class="group-count">${grp.items.length} 项</span>
          </div>
          <div>${itemsHtml}</div>
        </div>
      `;
    })
    .join("");
}
