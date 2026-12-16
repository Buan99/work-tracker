// 每次从服务端取得新任务数组时重建。进度包含所有工作区和已完成的后代。
export function buildTaskIndex(tasks) {
  const byId = new Map();
  const children = new Map();
  const progress = new Map();
  for (const task of tasks) {
    byId.set(task.id, task);
    progress.set(task.id, { totalCount: 0, doneCount: 0 });
    if (!task.parent_id) continue;
    if (!children.has(task.parent_id)) children.set(task.parent_id, []);
    children.get(task.parent_id).push(task);
  }

  // 叶子向上汇总，每条边最多访问一次，无需递归或为每个节点保存后代集合。
  const remaining = new Map([...children].map(([id, list]) => [id, list.length]));
  const ready = tasks.filter((task) => !remaining.has(task.id));
  for (const task of ready) {
    const parent = byId.get(task.parent_id);
    if (!parent) continue;
    const current = progress.get(task.id);
    const target = progress.get(parent.id);
    target.totalCount += current.totalCount + 1;
    target.doneCount += current.doneCount + Number(task.status === 'done');
    const count = remaining.get(parent.id) - 1;
    remaining.set(parent.id, count);
    if (count === 0) ready.push(parent);
  }

  const text = new Map();
  function searchText(task) {
    if (!text.has(task.id)) {
      const parent = byId.get(task.parent_id);
      const fields = [task.title, task.notes, task.blocked_reason, ...(task.issues || []),
        ...(task.todos || []), ...(task.branches || []).map((b) => b.name)];
      if (parent) fields.push(parent.title, ...(parent.issues || []));
      text.set(task.id, fields.join(' ').toLowerCase());
    }
    return text.get(task.id);
  }
  return { tasks, byId, children, progress, searchText };
}
