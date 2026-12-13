import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-inventory-')));
process.env.TASKBOARD_DATA_DIR = path.join(root, 'db');
const { scanInventory } = await import('../scripts/lib/inventory.mjs');
const { openBoardDb } = await import('../scripts/lib/db.mjs');
const { createTask, pinWorkspace, getBoardDigest, savePreferences } = await import('../scripts/lib/state-machine.mjs');
const { listFeatures, saveFeature } = await import('../scripts/lib/features.mjs');
const { handleToolCall, TOOL_DEFINITIONS } = await import('../scripts/mcp-server.mjs');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(files) {
  const ws = fs.mkdtempSync(path.join(root, 'project-'));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(ws, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return ws;
}

test('范围、排除小节和代码围栏，原型仅作为证据，未关联条目可追溯', () => {
  const ws = fixture({
    'specs/features/orders.md': [
      '### 1.1 纳入范围', '1. **订单详情（`P1`，明确排除旧入口）**', '   - **操作**：支持查询',
      '2. **下载发票**', '### 1.2 明确排除', '1. **旧入口**', '### 其他说明',
      '```md', '## 功能：示例', '```', '| `P1` | `OrderPage` | `/api/order` | `T-1` |',
    ].join('\n'),
    'specs/prototypes/manifest.json': JSON.stringify({ screens: [
      {id:'orders', module:'orders', frame:'P1'}, {id:'unmatched', module:'orders', frame:'P3'},
    ]}),
    'src/order.tsx':'export function OrderPage() {}',
    'docs/api/order.md':'GET `/api/order`',
  });
  const task = { id:'T-1', module:'orders', title:'调查反馈', status:'pending', externalBug:true, needsAttention:true };
  const result = scanInventory(ws, [task]);
  assert.equal(result.rows.length, 2);
  const row = result.rows.find(r => r.name === '订单详情');
  assert.deepEqual(row.refs, ['specs/features/orders.md:2']);
  assert.equal(row.frameCount, 1);
  assert.deepEqual(row.sourceFiles, ['src/order.tsx']);
  assert.deepEqual(row.apiFiles, ['docs/api/order.md']);
  assert.deepEqual(result.unmatched.map(f => f.name), ['unmatched']);
  assert.deepEqual(row.attentionIds, ['T-1']);
  assert.ok(row.flags.includes('issue') && row.flags.includes('attention'));
  assert.equal(row.status, null);
});

test('简单项目不需要模块和配置，模拟代码、测试和真实实现分别处理', () => {
  const ws = fixture({
    'README.md':'## Features\n- **Export**: `ExportReport`\n- **Sync**: `SyncDevice`\n- **Edit**: `EditName`\n## Non-goals\n- Payment',
    'src/mock/app.py':'def ExportReport(): pass',
    'test/SyncDevice.swift':'struct SyncDevice {}',
    'node_modules/package/ExportReport.ts':'export function ExportReport(){}',
    'src/edit.dart':'class EditName {}',
  });
  const rows = scanInventory(ws).rows;
  assert.equal(rows.length, 3);
  assert.ok(rows.find(r => r.name === 'Export').flags.includes('mock'));
  assert.ok(rows.find(r => r.name === 'Sync').flags.includes('noMatch'));
  assert.deepEqual(rows.find(r => r.name === 'Edit').sourceFiles, ['src/edit.dart']);
  assert.ok(rows.every(r => !r.module && !r.status));
});

test('仅有原型清单时按显式功能名归并，状态未知且不推断为未开发', () => {
  const ws = fixture({'screens.json': JSON.stringify({screens:[
    {id:'first',feature:'Browse'}, {id:'next',feature:'Browse'},
  ]})});
  const { rows } = scanInventory(ws);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].frameCount, 2);
  assert.equal(rows[0].status, null);
});

test('忽略目录外链接和隐藏文件，过大文件、损坏清单有覆盖提示', () => {
  const ws = fixture({ 'features.md':'x'.repeat(1024*1024+1), 'manifest.json':'bad', '.local/spec.md':'## 功能：隐藏' });
  const other = fixture({'README.md':'## 功能：其他项目'});
  fs.symlinkSync(other, path.join(ws,'specs'));
  const {stats,rows} = scanInventory(ws);
  assert.equal(rows.length, 0);
  assert.equal(stats.skipped, 2);
  assert.equal(stats.truncated, true);
});

test('MCP 和总览使用相同只读盘点，已改名功能二次盘点不重复登记或改变验收', async t => {
  const ws = fixture({ 'SPEC.md':'## 功能：导出数据\n`ExportData`' });
  const {db} = openBoardDb(process.env.TASKBOARD_DATA_DIR);
  t.after(() => db.close());
  pinWorkspace(db, ws);
  savePreferences(db, { autoCheckUpdates:false });
  const {id} = createTask(db, { workspacePath:ws, title:'导出数据' });
  const call = async (name,args) => JSON.parse((await handleToolCall(name,args)).content[0].text);
  assert.ok(TOOL_DEFINITIONS.find(t => t.name === 'taskboard_inventory').annotations.readOnlyHint);
  const before = getBoardDigest(db).digest;
  const report = await call('taskboard_inventory',{workspacePath:ws});
  const snapshot = await call('taskboard_ui_action',{action:'inventory',payload:{workspacePath:ws}});
  assert.deepEqual(report, snapshot);
  assert.deepEqual(report.rows[0].taskIds,[id]);
  assert.equal(listFeatures(db).length, 0);
  assert.equal(getBoardDigest(db).digest,before);
  const saved = saveFeature(db, { workspacePath:ws, name:'导出明细', sourceRef:report.rows[0].sourceRef,
    status:'available', build:'r1', evidence:'手工核对输出结果' }, 'ui');
  const [row] = (await call('taskboard_inventory',{workspacePath:ws})).rows;
  assert.equal(row.featureId, saved.id);
  assert.equal(row.status,'available');
  assert.ok(!row.flags.includes('unverified'));
  await assert.rejects(call('taskboard_inventory',{workspacePath:root}),{code:'INVALID_WORKSPACE'});
});

test('同前缀编号范围补全原型和任务映射，跨模块同编号留待核实', () => {
  const ws = fixture({
    'specs/features/checkout.md': [
      '## 功能清单', '1. **提交订单（`C1`–`C3`）**', '2. **取消订单（`D1–D1c`）**',
      '## 关联清单', '| `C2` | `OrderPanel` | `T-5` |',
    ].join('\n'),
    'src/OrderPanel.kt': 'class OrderPanel',
    'screens.json': JSON.stringify({screens: [
      {id:'a', module:'checkout', frame:'C2'}, {id:'b', module:'checkout', frame:'D1B'},
      {id:'c', module:'other', frame:'C2', feature:'浏览目录'},
    ]}),
  });
  const { rows } = scanInventory(ws, [{id:'T-5', module:'checkout', title:'支付确认', status:'done'}]);
  const submit = rows.find(r => r.name === '提交订单');
  assert.deepEqual(submit.taskIds, ['T-5']);
  assert.deepEqual(submit.sourceFiles, ['src/OrderPanel.kt']);
  assert.equal(submit.frameCount, 1);
  assert.equal(rows.find(r => r.name === '取消订单').frameCount, 1);
  assert.equal(submit.status, null);
});

test('无可识别需求时保持空结果，扫描条目超限显式提示', () => {
  const empty = fixture({ 'src/App.kt':'class App' });
  assert.deepEqual(scanInventory(empty).rows, []);
  const many = fixture({ 'requirements.md': '## Features\n' + Array.from({length:505}, (_,i) => '- Requirement ' + i).join('\n') });
  const report = scanInventory(many);
  assert.equal(report.rows.length,500);
  assert.equal(report.stats.truncated,true);
});

test('首项明确排除后仍盘点同级功能，范围列表结束后忽略其他资料', () => {
  const ws = fixture({
    'features.md': [
      '## Features', '- Deprecated upload', '  - Example', '- Export',
      '## 规划', '- **纳入范围**', '  - **导出明细**', '- 参考资料', '  - 历史模板',
    ].join('\n'),
  });
  assert.deepEqual(scanInventory(ws).rows.map(r => r.name), ['Export', '导出明细']);
});
