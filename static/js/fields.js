import { state, getTaskById, getDescendantIds } from "./state.js";
import { escapeHtml, icon } from "./ui.js";

// ---------- Issue 解析与链接生成 ----------

function normalizeIssueToken(token, defaultProject) {
  const s = String(token || "").trim();
  if (!s) return null;
  const defProj = (defaultProject || "DEMO").toUpperCase();

  if (s.includes("://") || s.includes("/issues/")) {
    let m = s.match(/\/issues\/([A-Za-z][A-Za-z0-9_]*-\d+)/);
    if (m) {
      const parts = m[1].split("-");
      const num = parts.pop();
      return `${parts.join("-").toUpperCase()}-${num}`;
    }
    m = s.match(/\/project\/([A-Za-z][A-Za-z0-9_]*)\/issues\/(\d+)/);
    if (m) return `${m[1].toUpperCase()}-${m[2]}`;
    m = s.match(/([A-Za-z][A-Za-z0-9_]*-\d+)/);
    if (m) {
      const parts = m[1].split("-");
      const num = parts.pop();
      return `${parts.join("-").toUpperCase()}-${num}`;
    }
    m = s.match(/\/(\d+)(?:[/?#].*)?$/);
    if (m) return `${defProj}-${m[1]}`;
  }

  if (/^\d+$/.test(s)) return `${defProj}-${s}`;
  const std = s.match(/^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/);
  if (std) return `${std[1].toUpperCase()}-${std[2]}`;
  return s;
}

export function parseIssueInput(rawText, defaultProject) {
  const tokens = String(rawText || "")
    .split(/[\s,，;；]+/)
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const tok of tokens) {
    const norm = normalizeIssueToken(tok, defaultProject);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function buildIssueUrl(issueId, issueConfig) {
  const raw = String(issueId || "").trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  const cfg = issueConfig || state.settings?.issue_config || {};
  const template = String(cfg.url_template || "").trim();
  if (!raw || !template) return "";
  const defProj = (cfg.default_project || "DEMO").toUpperCase();
  const normId = /^\d+$/.test(raw) ? `${defProj}-${raw}` : raw;
  const m = normId.match(/^([A-Za-z][A-Za-z0-9_]*)-\d+$/);
  const project = m ? m[1].toUpperCase() : defProj;
  const url = template
    .replace(/\{project\}/g, encodeURIComponent(project))
    .replace(/\{id\}/g, encodeURIComponent(normId));
  try {
    const parsed = new URL(url);
    return ["https:", "http:"].includes(parsed.protocol) ? url : "";
  } catch {
    return "";
  }
}

export function formatIssueMarkdown(id) {
  const url = buildIssueUrl(id);
  return url ? `[${id}](${url})` : id;
}

export function renderIssueLabel(id, { className = "", title = "", arrow = false } = {}) {
  const label = escapeHtml(id);
  const url = buildIssueUrl(id);
  const common = `class="${escapeHtml(className)}" title="${escapeHtml(url ? title || id : id)}" data-stop-row="1"`;
  if (!url) return `<span ${common}>${label}</span>`;
  return `<a ${common} href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}${arrow ? " ↗" : ""}</a>`;
}

function getEffectiveIssues(task) {
  return { issues: Array.isArray(task.issues) ? task.issues : [], inherited: false };
}

export function getDoneDisplayIssues(task) {
  const own = Array.isArray(task?.issues) ? task.issues.filter(Boolean) : [];
  if (own.length > 0) return { issues: own, inherited: false };
  const visited = new Set(task?.id ? [task.id] : []);
  let curId = task?.parent_id;
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const anc = getTaskById(curId);
    if (!anc) break;
    const ancIssues = Array.isArray(anc.issues) ? anc.issues.filter(Boolean) : [];
    if (ancIssues.length > 0) {
      return { issues: ancIssues, inherited: true };
    }
    curId = anc.parent_id;
  }
  return { issues: [], inherited: false };
}

export function parseTodoInput(rawText) {
  const tokens = String(rawText || "")
    .split(/[,，;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(tokens)];
}

// 新建弹窗仅展示草稿；列表和抽屉使用同一套可勾选待办。
export function renderTodoTags(todos, task = null) {
  const checked = new Set(task?.completed_todos || []);
  return todos.map((td) => {
    const text = escapeHtml(td);
    const control = task
      ? `<input type="checkbox" data-check-todo="${text}" ${checked.has(td) ? "checked" : ""} />`
      : icon("tag");
    return `
      <span class="todo-tag" ${task ? `data-owner="${escapeHtml(task.id)}"` : ""} title="${text}" data-stop-row="1">
        <label>${control}<span class="todo-tag-text">${text}</span></label>
        <button type="button" class="todo-tag-del" ${task ? 'data-action="inline-todo-del"' : 'data-modal-todo-del'} data-todo="${text}" title="删除待办">${icon("close")}</button>
      </span>`;
  }).join("");
}

export function todoProgress(task) {
  const total = task.todos?.length || 0;
  if (!total) return "";
  const count = task.completed_todos?.length || 0;
  return `<span class="todo-count ${count === total ? "complete" : ""}" title="已完成待办 / 全部待办">待办 ${count}/${total}</span>`;
}

export function renderRemovableIssueTags(issues, attrName) {
  if (!issues || !issues.length) {
    return "";
  }
  return issues
    .map((id) => {
      return `
        <span class="issue-tag">
          ${renderIssueLabel(id, { title: `打开 ${id}` })}
          <button type="button" class="issue-tag-del" ${attrName}="${escapeHtml(id)}" title="移除 ${escapeHtml(id)}">${icon("close")}</button>
        </span>`;
    })
    .join("");
}

export function buildParentSelectOptions(selectedParentId, excludeTaskId = null) {
  const excluded = new Set();
  if (excludeTaskId) {
    excluded.add(excludeTaskId);
    for (const did of getDescendantIds(excludeTaskId)) excluded.add(did);
  }

  const candidates = state.tasks.filter(
    (t) => !excluded.has(t.id) && (t.status !== "done" || t.id === selectedParentId)
  );
  const byParent = new Map();
  const idSet = new Set(candidates.map((t) => t.id));
  for (const t of candidates) {
    const key = t.parent_id && idSet.has(t.parent_id) ? t.parent_id : "__root__";
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(t);
  }

  const opts = [`<option value="">无（顶层任务）</option>`];
  function walk(parentKey, depth) {
    const list = byParent.get(parentKey) || [];
    for (const t of list) {
      const prefix = depth > 0 ? "　".repeat(depth) + "└ " : t.is_project ? "[项目] " : "";
      opts.push(
        `<option value="${escapeHtml(t.id)}" ${selectedParentId === t.id ? "selected" : ""}>${escapeHtml(prefix + t.title)}</option>`
      );
      walk(t.id, depth + 1);
    }
  }
  walk("__root__", 0);
  return opts.join("");
}

export function renderIssueCapsules(task) {
  const { issues, inherited } = getEffectiveIssues(task);
  if (!issues.length) return "";
  return issues
    .map((id) => {
      const cls = inherited ? "issue-capsule inherited" : "issue-capsule";
      const title = inherited ? `继承自父项目 · 打开 ${id}` : `打开 ${id}`;
      return renderIssueLabel(id, { className: cls, title });
    })
    .join("");
}
