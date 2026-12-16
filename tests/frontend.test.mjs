import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskIndex } from '../static/js/task-index.js';
import { state, getDescendantIds, getProgress, matchesGlobalSearch } from '../static/js/state.js';
import { getPeriodRange, formatYMD } from '../static/js/dates.js';
import { computeDoneReport, buildDoneMarkdown } from '../static/js/reports.js';

import { buildIssueUrl, formatIssueMarkdown, parseIssueInput, renderIssueCapsules, renderIssueLabel } from '../static/js/fields.js';

test('逆序多层任务的进度包含其他工作区和已完成子任务', () => {
  const tasks = Array.from({length: 10000}, (_, i) => ({
    id: String(i), parent_id: i ? String(i - 1) : null,
    status: i % 2 ? 'done' : 'dev', bucket: 'waiting',
  })).reverse();
  const { progress } = buildTaskIndex(tasks);
  assert.deepEqual(progress.get('0'), { totalCount: 9999, doneCount: 5000 });
  assert.equal(progress.get('9999').totalCount, 0);
});

test('搜索父任务和分支、替换任务后索引失效', () => {
  const child = {id:'c', parent_id:'p', branches:[{name:'REL-5'}], todos:['验收']};
  state.tasks = [child, {id:'p', issues:['EX-123']}];
  assert.deepEqual([...getDescendantIds('p')], ['c']);
  for (const q of ['ex-123', 'rel-5', '验收']) {
    state.search = q;
    assert.equal(matchesGlobalSearch(child), true);
  }
  state.tasks = [{id:'c', title:'新版'}];
  assert.equal(matchesGlobalSearch(state.tasks[0]), false);
  assert.equal(getProgress('p'), undefined);
  state.search = '';
});

test('跨年周一至周日和反向自定义日期', () => {
  const week = getPeriodRange('week', 0, '', '', new Date(2026, 0, 1));
  assert.equal(formatYMD(week.start), '2025-12-29');
  assert.equal(formatYMD(week.end), '2026-01-04');
  const range = getPeriodRange('custom', 0, '2026-02-01', '2026-01-31');
  assert.equal(formatYMD(range.start), '2026-01-31');
  assert.equal(formatYMD(range.end), '2026-02-01');
});

test('任务和分支同期完成仅汇总一次，保留仅分支合入的条目', () => {
  const date = '2026-12-15T12:00:00';
  const branches = [{name:'main',status:'merged',merged_at:date}];
  state.settings = {domains:[]};
  state.donePeriodType = 'custom';
  state.doneCustomStart = state.doneCustomEnd = '2026-12-15';
  state.tasks = [{id:'a',title:'任务甲',status:'done',completed_at:date,branches},
    {id:'b',title:'任务乙',status:'dev',branches}];
  for (const grouping of ['status', 'domain', 'project']) {
    state.doneGroupBy = grouping;
    const report = computeDoneReport();
    assert.equal(report.totalItems, 2);
    assert.equal(report.completedTasksCount, 1);
    assert.equal(report.mergedBranchesCount, 2);
    assert.equal(buildDoneMarkdown(report).match(/任务甲/g).length, 1);
  }
});

test('按领域和项目过滤后保留跨区祖先，按状态只列出匹配任务', async () => {
  const { buildWorkspaceGroups } = await import('../static/js/workspace.js');
  const root = {id:'p', title:'根', is_project:true, bucket:'active', status:'dev'};
  const child = {id:'c', title:'中间', parent_id:'p', bucket:'waiting', status:'pr'};
  const leaf = {id:'l', title:'目标', parent_id:'c', bucket:'waiting', status:'blocked'};
  state.tasks = [root, child, leaf];
  state.settings = {domains:[]};
  state.search = '目标';
  for (const group of ['domain', 'project']) {
    state.groupBy = group;
    const [tree] = buildWorkspaceGroups([child, leaf]);
    assert.equal(tree.items.length, 1);
    assert.equal(tree.items[0].isContextParent, true);
    assert.equal(tree.items[0].children[0].children[0].task, leaf);
  }
  state.groupBy = 'status';
  const [result] = buildWorkspaceGroups([child, leaf]);
  assert.equal(result.items[0].task, leaf);
});

test('工单默认只显示单号，配置 HTTP(S) 模板后生成链接', () => {
  const previous = state.settings;
  const id = 'DEMO-123';
  try {
    state.settings = { issue_config: { url_template: '', default_project: 'DEMO' } };
    assert.deepEqual(parseIssueInput('123 demo-123'), [id]);
    assert.equal(buildIssueUrl(id), '');
    assert.equal(formatIssueMarkdown(id), id);
    assert.doesNotMatch(renderIssueCapsules({ issues: [id] }), /href=/);
    assert.doesNotMatch(renderIssueLabel(id), /href=/);
    assert.equal(buildIssueUrl('https://jira.example.com/custom'), 'https://jira.example.com/custom');
    state.settings.issue_config.url_template = 'https://jira.example.com/{project}/browse/{id}';
    assert.equal(buildIssueUrl('123'), 'https://jira.example.com/DEMO/browse/DEMO-123');
    assert.equal(formatIssueMarkdown(id), '[DEMO-123](https://jira.example.com/DEMO/browse/DEMO-123)');
    assert.match(renderIssueCapsules({ issues: [id] }), /href="https:\/\//);
    state.settings.issue_config.url_template = 'javascript:alert(1)';
    assert.equal(buildIssueUrl(id), '');
  } finally {
    state.settings = previous;
  }
});
