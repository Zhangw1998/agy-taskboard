import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-features-')));
process.env.TASKBOARD_DATA_DIR = path.join(root, 'bridge');
const { openBoardDb } = await import('../scripts/lib/db.mjs');
const { listFeatures, saveFeature } = await import('../scripts/lib/features.mjs');
const { getBoardDigest, createTask, exportFullBackup, importFullBackup, pinWorkspace, savePreferences } =
  await import('../scripts/lib/state-machine.mjs');
const { handleToolCall, TOOL_DEFINITIONS, assembleUiHtml } = await import('../scripts/mcp-server.mjs');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(t, dir = fs.mkdtempSync(path.join(root, 'data-'))) {
  const { db } = openBoardDb(dir);
  t.after(() => db.close());
  const workspacePath = fs.mkdtempSync(path.join(root, 'project-'));
  pinWorkspace(db, workspacePath);
  savePreferences(db, { autoCheckUpdates: false });
  const model = { workspacePath, name: '导出报告', module: 'reports', status: 'pending' };
  const task = createTask(db, { workspacePath, title: model.name, isolationMode: 'direct' });
  return { db, model, id: task.id };
}

const verified = { status: 'available', build: 'build-18', evidence: '导出结果核对通过，测试报告 QA-18' };

test('按项目、模块和名称去重，功能变化触发看板刷新', t => {
  const { db, model } = fixture(t);
  const before = getBoardDigest(db).digest;
  saveFeature(db, model);
  assert.notEqual(getBoardDigest(db).digest, before);
  saveFeature(db, { ...model, module: 'archive', ...verified }, 'ui');
  saveFeature(db, { ...model, workspacePath: root });
  assert.equal(listFeatures(db).length, 3);
  assert.equal(listFeatures(db, { workspacePath: model.workspacePath }).length, 2);
  assert.equal(listFeatures(db, { module: 'archive' })[0].status, 'available');
  assert.throws(() => saveFeature(db, { ...model, module: ' REPORTS ', environment: 'alternate' }), { code: 'FEATURE_DUPLICATE' });
  assert.throws(() => saveFeature(db, { ...model, name: '越界', taskIds: ['missing'] }), /关联任务/);
  assert.throws(() => saveFeature(db, { ...model, workspacePath: '__ALL__' }), /具体项目/);
});

test('需填写实际版本、实测依据和协调事项，智能体无法直接确认或覆盖已确认记录', t => {
  const { db, model } = fixture(t);
  for (const status of ['available', 'unavailable']) {
    assert.throws(() => saveFeature(db, { ...model, status, build: '18' }, 'ui'), /验证依据/);
    assert.throws(() => saveFeature(db, { ...model, status, evidence: '复现' }, 'ui'), /验证版本/);
    assert.throws(() => saveFeature(db, { ...model, ...verified, status }), /总览/);
  }
  assert.throws(() => saveFeature(db, { ...model, status: 'blocked' }), /协调/);
  const f = saveFeature(db, { ...model, ...verified, status: 'unavailable' }, 'ui');
  assert.throws(() => saveFeature(db, { ...model, id: f.id, ifVersion: f.version }), /总览/);
  assert.equal(listFeatures(db)[0].status, 'unavailable');
});

test('任务完成不自动确认，任务变更、归档或删除后原可用记录需要复验', t => {
  const { db, model, id } = fixture(t);
  model.taskIds = [id];
  const f = saveFeature(db, model);
  const update = { ...model, ...verified, id: f.id, ifVersion: f.version };
  assert.throws(() => saveFeature(db, update, 'ui'), /尚未完成/);
  db.prepare("UPDATE tasks SET status='done',version=version+1 WHERE id=?").run(id);
  assert.equal(listFeatures(db)[0].status, 'pending');
  saveFeature(db, update, 'ui');
  assert.equal(listFeatures(db)[0].status, 'available');
  db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(id);
  assert.equal(listFeatures(db)[0].status, 'pending');
  assert.equal(listFeatures(db)[0].stale, true);
  assert.throws(() => saveFeature(db, { ...update, ifVersion: 2 }, 'ui'), /补充本次/);
  saveFeature(db, { ...update, ifVersion: 2, evidence: '导出复测通过 QA-19' }, 'ui');
  assert.equal(listFeatures(db)[0].history[0].evidence, verified.evidence);
  db.prepare("UPDATE tasks SET status='archived' WHERE id=?").run(id);
  assert.equal(listFeatures(db)[0].status, 'pending');
  db.prepare('DELETE FROM tasks WHERE id=?').run(id);
  assert.equal(listFeatures(db)[0].status, 'pending');
});

test('禁止跨项目、未完成清单与门禁失败的任务支持可用结论', t => {
  const { db, model, id } = fixture(t);
  const input = { ...model, ...verified, taskIds: [id] };
  assert.throws(() => saveFeature(db, { ...input, workspacePath: root }, 'ui'), /其他项目/);
  db.prepare("UPDATE tasks SET status='done', dod_json=? WHERE id=?").run('[{"checked":false}]', id);
  assert.throws(() => saveFeature(db, input, 'ui'), /验收/);
  db.prepare("UPDATE tasks SET dod_json='[]',quality_gate_status='failed' WHERE id=?").run(id);
  assert.throws(() => saveFeature(db, input, 'ui'), /验收/);
});

test('保留变更历史，拒绝并发覆盖和复用旧协调说明', t => {
  const { db, model } = fixture(t);
  const f = saveFeature(db, { ...model, status: 'blocked', evidence: '缺少账号' });
  const update = { ...model, id: f.id, ifVersion: 1 };
  assert.throws(() => saveFeature(db, { ...update, ...verified, evidence: '缺少账号' }, 'ui'), /补充本次/);
  for (let i = 1; i <= 12; i++) saveFeature(db, { ...update, ifVersion: i, evidence: '进度' + i });
  assert.throws(() => saveFeature(db, update), { code: 'FEATURE_CONFLICT' });
  const [row] = listFeatures(db);
  assert.equal(row.history.length, 10);
  assert.equal(row.history[0].evidence, '进度11');
  assert.equal(row.evidence, '进度12');
});

test('备份恢复后重新验证，保留本地记录，兼容没有功能数据的旧备份', t => {
  const { db, model } = fixture(t);
  saveFeature(db, { ...model, ...verified }, 'ui');
  const backup = exportFullBackup(db);
  const dest = fixture(t).db;
  assert.equal(importFullBackup(dest, backup, { previewOnly: true }).featureCount, 1);
  assert.equal(listFeatures(dest).length, 0);
  importFullBackup(dest, backup);
  const [row] = listFeatures(dest);
  assert.equal(row.status, 'pending');
  assert.equal(row.history[0].evidence, verified.evidence);
  saveFeature(dest, { ...model, id: row.id, ifVersion: 1, status: 'planned' });
  importFullBackup(dest, backup);
  importFullBackup(dest, { tasks: [] });
  assert.equal(listFeatures(dest)[0].status, 'planned');
});

test('MCP 登记阻塞项后，UI 刷新、详情编辑和 MCP 查询一致', async t => {
  const { model, id } = fixture(t, process.env.TASKBOARD_DATA_DIR);
  const call = async (name, args) => JSON.parse((await handleToolCall(name, args)).content[0].text);
  const payload = { ...model, taskIds: [id], status: 'blocked', evidence: '需要测试账号' };
  const created = await call('taskboard_features', { action: 'save', ...payload });
  for (const action of ['bootstrap', 'snapshot']) {
    const result = await call('taskboard_ui_action', { action, payload: { workspacePath: model.workspacePath } });
    assert.equal(result.features[0].id, created.id);
  }
  await call('taskboard_ui_action', { action: 'save_feature',
    payload: { ...payload, id: created.id, ifVersion: 1, status: 'pending', evidence: '已就绪，请复验' } });
  const [updated] = await call('taskboard_features', { action: 'list', workspacePath: model.workspacePath });
  assert.equal(updated.status, 'pending');
  assert.equal(updated.history[0].status, 'blocked');
});

test('无环境、无模块的简单项目能通过 MCP 维护同一功能，展示关联任务的清单', async t => {
  const { db, model, id } = fixture(t, process.env.TASKBOARD_DATA_DIR);
  const items = [{ text: '完整导出', checked: true }, { text: '空数据处理', checked: false }];
  db.prepare('UPDATE tasks SET dod_json=? WHERE id=?').run(JSON.stringify(items), id);
  const call = async payload => JSON.parse((await handleToolCall('taskboard_features', payload)).content[0].text);
  const payload = { action: 'save', workspacePath: model.workspacePath, name: '导出', status: 'pending', taskIds: [id] };
  const created = await call(payload);
  await call({ ...payload, id: created.id, ifVersion: created.version, evidence: '待补充空数据样本' });
  const rows = await call({ action: 'list', workspacePath: model.workspacePath });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].module, '');
  assert.equal(rows[0].environment, undefined);
  assert.deepEqual(rows[0].checks, items.map(i => ({ taskId: id, ...i })));
  assert.equal(TOOL_DEFINITIONS.find(tool => tool.name === 'taskboard_features').inputSchema.properties.environment, undefined);
  assert.doesNotMatch(assembleUiHtml(), /ftEnvs|featureEnv|name="environment"|筛选验证环境/);
});

test('旧版多条记录合并并保留证据，迁移和备份恢复均可重复执行', t => {
  const dir = fs.mkdtempSync(path.join(root, 'legacy-'));
  const { db } = openBoardDb(dir);
  db.exec(`DROP TABLE feature_records;
    CREATE TABLE feature_records(id TEXT PRIMARY KEY, workspace_path TEXT, module TEXT, name TEXT,
      environment TEXT, data TEXT, updated_at INTEGER, version INTEGER)`);
  const insert = db.prepare('INSERT INTO feature_records VALUES (?,?,?,?,?,?,?,?)');
  for (const [i, status] of ['available', 'unavailable'].entries()) {
    const data = { name: "团队's 导出", module: i ? 'reports' : 'Reports', build: 'r1',
      environment: '范围' + i, status, evidence: '报告 ' + i, taskIds: ['T-' + i], history: [] };
    if (i) data.history.push({ ...data, history: undefined, at: 10, evidence: '原始记录' });
    insert.run('id' + i, root, data.module, data.name, data.environment, JSON.stringify(data), 20 + i, 1);
  }
  const oldBackup = exportFullBackup(db);
  db.close();
  const migrated = openBoardDb(dir).db;
  const [feature] = listFeatures(migrated);
  assert.equal(feature.status, 'pending');
  assert.deepEqual(feature.taskIds.sort(), ['T-0', 'T-1']);
  assert.deepEqual(feature.priorChecks.map(h => h.evidence), ['报告 1','报告 0','原始记录']);
  assert.equal(feature.priorChecks[0].context, '范围1');
  assert.equal(migrated.prepare('PRAGMA table_info(feature_records)').all().some(c => c.name === 'environment'), false);
  migrated.close();
  const reopened = openBoardDb(dir).db;
  t.after(() => reopened.close());
  assert.equal(listFeatures(reopened).length, 1);
  assert.throws(() => saveFeature(reopened, { workspacePath: root, module: 'reports',
    name: feature.name, status: 'pending', environment: '范围3' }), { code: 'FEATURE_DUPLICATE' });
  for (const backup of [oldBackup, exportFullBackup(reopened)]) {
    const dest = fixture(t).db;
    assert.equal(importFullBackup(dest, backup, {previewOnly:true}).featureCount, 1);
    importFullBackup(dest, backup);
    importFullBackup(dest, backup);
    const rows = listFeatures(dest);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].priorChecks.length, 3);
    assert.equal(rows[0].status, 'pending');
  }
});
