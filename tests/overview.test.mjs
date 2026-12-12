import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-overview-')));
process.env.TASKBOARD_DATA_DIR = path.join(root, 'mcp');
const { openBoardDb } = await import('../scripts/lib/db.mjs');
const {
  createTask, listTasks, listOverviewTasks, pinWorkspace, savePreferences, flagHumanOrComment,
  exportFullBackup, importFullBackup, uiCompleteModuleReviewTasks,
} = await import('../scripts/lib/state-machine.mjs');
const { handleToolCall, assembleUiHtml } = await import('../scripts/mcp-server.mjs');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(t, dir = fs.mkdtempSync(path.join(root, 'db-'))) {
  const ws = fs.mkdtempSync(path.join(root, 'project-'));
  const { db } = openBoardDb(dir);
  t.after(() => db.close());
  pinWorkspace(db, ws);
  savePreferences(db, { doneColumnLimit: 10, autoCheckUpdates: false });
  const add = (title, extra = {}) =>
    createTask(db, { workspacePath: ws, title, isolationMode: 'direct', ...extra }).id;
  return { db, ws, add };
}

test('总览独立于看板上限，按项目隔离并排除归档', t => {
  const { db, ws } = fixture(t);
  const other = fs.mkdtempSync(path.join(root, 'other-'));
  const insert = db.prepare('INSERT INTO tasks(id,workspace_path,title,status,created_at,updated_at) VALUES (?,?,?,?,1,1)');
  for (let i = 0; i < 104; i++) insert.run('A-' + i, ws, 'A', i < 94 ? 'done' : 'pending');
  insert.run('A-old', ws, '已归档', 'archived');
  for (let i = 0; i < 305; i++) insert.run('B-' + i, other, 'B', 'pending');
  assert.equal(listTasks(db, { workspacePath: ws }).filter(r => r.status === 'done').length, 10);
  const scoped = listOverviewTasks(db, { workspacePath: ws });
  assert.equal(scoped.length, 104);
  assert.equal(scoped.filter(r => r.status === 'done').length, 94);
  assert.equal(listOverviewTasks(db).length, 409);
});

test('外部来源成对填写、去重，备份还原后保留来源', t => {
  const { db, add } = fixture(t);
  const source = { externalSourceId: ' 客服 ', externalKey: ' 008 ', tags: ['缺陷修复'] };
  const id = add('反馈', source);
  assert.throws(() => add('重复', { ...source, externalKey: '008' }), { code: 'DUPLICATE_SOURCE' });
  assert.throws(() => add('缺少编号', { externalSourceId: '客服' }), { code: 'INVALID_INPUT' });
  const restored = fixture(t);
  importFullBackup(restored.db, exportFullBackup(db));
  const [task] = listOverviewTasks(restored.db);
  assert.equal(task.id, id);
  assert.equal(task.externalSourceId, '客服');
  assert.equal(task.externalKey, '008');
  assert.equal(task.externalBug, true);
  assert.equal(task.unavailable, false);
  assert.throws(() => restored.add('还原后重复', source), { code: 'DUPLICATE_SOURCE' });
});

test('严格依赖、方案、协调、复验、检查失败与不可用分别统计', t => {
  const { db, add } = fixture(t);
  const id = add('等待验收', { tags: ['新模块'] });
  const plan = add('确认方案');
  const outage = add('已关卡仍需复验', { tags: ['功能不可用'] });
  const task = key => listOverviewTasks(db).find(row => row.id === key);
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(outage);
  db.prepare("UPDATE tasks SET status='review', plan_markdown='待定' WHERE id=?").run(plan);
  db.prepare("UPDATE tasks SET quality_gate_status='failed' WHERE id=?").run(id);
  db.prepare('INSERT INTO task_dependencies(task_id,depends_on_id) VALUES (?,?)').run(id, plan);
  db.prepare('INSERT OR REPLACE INTO task_acceptance(task_id,data) VALUES (?,?)')
    .run(id, JSON.stringify({ strict: true, requests: [], run: null }));
  savePreferences(db, { enableDependencies: false });
  assert.equal(task(plan).needsAttention, true);
  assert.equal(task(plan).needsVerification, false);
  assert.equal(task(outage).unavailable, true);
  assert.deepEqual(task(id).dependencyIds, [plan]);
  assert.equal(task(id).needsAttention, false);
  assert.equal(task(id).failedCheck, true);
  assert.equal(task(id).newModule, true);
  assert.equal(task(id).unavailable, false);
  flagHumanOrComment(db, { taskId: id, waitingForHuman: true, waitingReason: '需要真机' });
  assert.equal(task(id).waitingReason, '需要真机');
  assert.equal(task(id).needsAttention, true);
  flagHumanOrComment(db, { taskId: id, waitingForHuman: false });
  assert.equal(task(id).needsAttention, false);
  assert.equal(task(id).needsRetest, true);
  assert.equal(task(id).needsVerification, true);
});

test('模块批量验收不得扩展至筛选以外的同模块任务', t => {
  const { db, add } = fixture(t);
  const visible = add('可见', { module: 'wallet' });
  const hidden = add('筛选外', { module: 'wallet' });
  db.exec("UPDATE tasks SET status='review'");
  const result = uiCompleteModuleReviewTasks(db, { module: 'wallet', taskIds: [visible], mergeWorktree: false });
  assert.equal(result.totalMatched, 1);
  assert.equal(result.completedCount, 1);
  flagHumanOrComment(db, { taskId: hidden, waitingForHuman: true, waitingReason: '缺少测试环境' });
  assert.throws(() => uiCompleteModuleReviewTasks(db, { module: 'wallet', taskIds: [hidden] }),
    { code: 'REVIEW_CHANGED' });
  assert.equal(listOverviewTasks(db).find(t => t.id === hidden).status, 'review');
});

test('插件创建反馈后，首次加载、刷新和详情均返回来源', async t => {
  const { ws } = fixture(t, process.env.TASKBOARD_DATA_DIR);
  const call = async (action, payload = {}) => {
    const res = await handleToolCall('taskboard_ui_action', { action, payload });
    assert.ok(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const { task } = await call('create_task', { workspacePath: ws, title: '消息重复',
    tags: ['外部 Bug'], externalSourceId: 'QA', externalKey: 'T-8' });
  for (const action of ['bootstrap', 'snapshot']) {
    const snap = await call(action, { workspacePath: ws });
    assert.equal(snap.overviewTasks.length, 1);
    assert.equal(snap.overviewTasks[0].externalBug, true);
    assert.equal(snap.overviewTasks[0].externalKey, 'T-8');
  }
  assert.equal((await call('detail', { taskId: task.id })).task.externalSourceId, 'QA');
});

test('总览队列优先展示影响和协调，分页、空状态和特殊字符显示正确', () => {
  const html = assembleUiHtml();
  const source = html.slice(html.indexOf('function esc(str)'), html.indexOf('async function copyText')) +
    html.slice(html.indexOf('function overviewGroups('), html.indexOf('function renderOverviewView('));
  const state = { overviewGroup: 'open', overviewPage: 0 };
  const render = new Function('state', 'renderStatusPillHtml', source + ';return renderOverviewQueue')(state, () => '');
  assert.match(render([]), /未登记的功能可用性未知/);
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: 'A-' + i, title: '任务' + i, status: 'pending',
    needsAttention: i === 5, unavailable: i === 6, dependenciesMet: true }));
  rows[6].title = '<strong>异常</strong>';
  const first = render(rows);
  assert.match(first, /&lt;strong&gt;异常/);
  assert.doesNotMatch(first, /<strong>异常/);
  assert.ok(first.indexOf('A-6') < first.indexOf('A-5') && first.indexOf('A-5') < first.indexOf('A-0'));
  assert.doesNotMatch(first, /data-open-task="A-4"/);
  state.overviewPage = 1;
  assert.match(render(rows), /data-open-task="A-4"/);
  state.overviewGroup = 'attention';
  assert.match(render(rows), /data-open-task="A-5"/);
  assert.doesNotMatch(render(rows), /data-open-task="A-6"/);
});
