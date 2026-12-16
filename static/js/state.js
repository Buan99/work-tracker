import { buildTaskIndex } from "./task-index.js";
import { getTodayYMD, getMonthStartYMD } from "./dates.js";

export const STATUS_META = {
  todo: { label: "待开始", short: "Todo" },
  dev: { label: "开发中", short: "Dev" },
  pr: { label: "评审中", short: "PR" },
  ci: { label: "回归中", short: "CI" },
  blocked: { label: "阻塞", short: "Blocked" },
  done: { label: "已完成", short: "Done" },
};

export const BRANCH_STATUS_META = {
  pending: { label: "待合入", short: "待合" },
  dev: { label: "适配中", short: "适配" },
  pr: { label: "评审中", short: "PR" },
  ci: { label: "回归中", short: "CI" },
  blocked: { label: "阻塞", short: "阻塞" },
  merged: { label: "已合入", short: "已合" },
};

export const REGR_CASE_META = {
  na: { label: "无需 Case", short: "" },
  todo: { label: "待补 Case", short: "Case待补" },
  writing: { label: "Case 编写中", short: "Case编写" },
  pr: { label: "Case 评审中", short: "Case PR" },
  done: { label: "已补 Case", short: "Case✓" },
};

export const BUCKET_META = {
  active: "当前活跃",
  waiting: "等待阻塞",
  backlog: "待办池",
};

export const PERIOD_NAV_LABELS = {
  week: { prev: "← 上一周", curr: "本周", next: "下一周 →", unit: "本周" },
  month: { prev: "← 上一月", curr: "本月", next: "下一月 →", unit: "本月" },
  year: { prev: "← 上一年", curr: "今年", next: "下一年 →", unit: "本年" },
  custom: { prev: "", curr: "", next: "", unit: "该时段" },
};

let index = buildTaskIndex([]);

export const state = {
  settings: null,
  get tasks() { return index.tasks; },
  set tasks(tasks) { index = buildTaskIndex(tasks); },
  view: "todo", // todo | weekly | settings
  bucket: "active",
  groupBy: "domain", // domain | status | project
  search: "",
  filterDomain: "",
  filterBranch: "",
  filterBlocked: false,
  collapsedProjects: new Set(),
  selectedTaskId: null,
  donePeriodType: "week", // week | month | year | custom
  donePeriodOffset: 0,
  doneCustomStart: getMonthStartYMD(),
  doneCustomEnd: getTodayYMD(),
  doneGroupBy: "domain", // domain | status | project
  weeklyMode: "concise", // concise | detailed
  popoverContext: null,
  todoPopoverTaskId: null,
  dragDomainIndex: null,
};

export function getTaskById(id) {
  return index.byId.get(id) || null;
}

export function getDomainById(id) {
  if (!id || !state.settings) return null;
  return state.settings.domains.find((d) => d.id === id) || null;
}

export function getSortedDomains() {
  if (!state.settings) return [];
  return [...state.settings.domains].sort((a, b) => (a.order || 0) - (b.order || 0));
}

export function getChildren(id) {
  return index.children.get(id) || [];
}

export function getProgress(id) {
  return index.progress.get(id);
}

export function getDescendantIds(id) {
  const ids = new Set();
  const stack = [...getChildren(id)];
  while (stack.length) {
    const child = stack.pop();
    if (ids.has(child.id) || child.id === id) continue;
    ids.add(child.id);
    for (const next of getChildren(child.id)) stack.push(next);
  }
  return ids;
}

export function getAncestorTitles(task) {
  const titles = [];
  const visited = new Set([task.id]);
  let curId = task.parent_id;
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const anc = getTaskById(curId);
    if (!anc) break;
    titles.unshift(anc.title);
    curId = anc.parent_id;
  }
  return titles;
}

export function matchesGlobalSearch(task) {
  const q = state.search.trim().toLowerCase();
  return !q || index.searchText(task).includes(q);
}
