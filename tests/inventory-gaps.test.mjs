import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-gaps-')));
process.env.TASKBOARD_DATA_DIR = path.join(root, 'bridge');
const { createInventoryTask, scanInventory, projectInventory } = await import('../scripts/lib/inventory.mjs');
const { openBoardDb } = await import('../scripts/lib/db.mjs');
const { listFeatures, saveFeature } = await import('../scripts/lib/features.mjs');
const { createTask, pinWorkspace, getTaskDetail, listOverviewTasks, exportFullBackup, importFullBackup, savePreferences } =
  await import('../scripts/lib/state-machine.mjs');
const { handleToolCall } = await import('../scripts/mcp-server.mjs');
test.after(() => fs.rmSync(root, { recursive:true, force:true }));

function project(text = '') {
  const ws = fs.mkdtempSync(path.join(root,'sample-'));
  if (text) fs.writeFileSync(path.join(ws,'features.md'), text);
  return ws;
}
function board(t, dir = fs.mkdtempSync(path.join(root,'board-'))) {
  const { db } = openBoardDb(dir);
  t.after(() => db.close());
  savePreferences(db, {autoCheckUpdates:false});
  return db;
}
function suggestion(db, workspacePath) {
  const { gap } = projectInventory(db, { workspacePath }).rows[0];
  return { ...gap.draft, workspacePath, token:gap.token, confirmed:true };
}

test('无规格的项目也能按功能记录提出建议，已通过、阻塞和未开发分别处理', t => {
  const workspacePath = project();
  const db = board(t);
  pinWorkspace(db,workspacePath);
  for (const status of ['unavailable','planned','available','blocked','pending']) {
    saveFeature(db, { workspacePath, name:status, status, build:'v2', evidence:'待提供测试数据' },'ui');
  }
  const result = projectInventory(db,{workspacePath});
  const byName = Object.fromEntries(result.rows.map(r => [r.name,r.gap]));
  assert.equal(byName.available.kind,'clear');
  assert.equal(byName.blocked.kind,'coordinate');
  assert.equal(byName.blocked.reason,'待提供测试数据');
  assert.ok(!byName.available.draft && !byName.blocked.draft);
  assert.equal(byName.pending.kind,'verify');
  assert.equal(byName.planned.kind,'build');
  assert.equal(byName.unavailable.kind,'fix');
  assert.match(byName.unavailable.draft.description,/v2/);
  assert.equal(listOverviewTasks(db).length,0);
});

test('模拟代码和未命中只生成核查建议，源码匹配需实测，不把猜测升级为开发或修复', () => {
  const ws = project('## Features\n- **Download**: ExportFiles\n- **Sync**: SyncService\n- **Reports**: ShowReports');
  fs.writeFileSync(path.join(ws,'FakeApi.ts'),'class SyncService {}');
  fs.writeFileSync(path.join(ws,'ShowReports.ts'),'function ShowReports() {}');
  const {rows} = scanInventory(ws);
  assert.deepEqual(rows.map(r=>r.gap.kind).sort(),['inspect','mock','verify']);
  const mock = rows.find(r=>r.gap.kind==='mock');
  assert.match(mock.gap.draft.description,/SyncService/);
  assert.match(mock.gap.draft.description,/FakeApi.ts/);
  assert.ok(rows.every(r=>r.status === null && r.gap.draft.checklist.length===2));
});

test('区分已关联、疑似关联和已完成任务，未命中规格的阻塞卡仍可见', () => {
  const ws = project('## 功能清单\n- 下载\n- 导出\n- 结算');
  const tasks = [
    {id:'1',title:'已换标题',status:'in_progress'},
    {id:'2',title:'导出清单',status:'pending'},
    {id:'3',title:'支持结算',status:'done'},
    {id:'4',title:'配置测试账号',status:'review',waitingHuman:true,needsAttention:true,waitingReason:'缺少样本',dependencyIds:['1']},
  ];
  const result = scanInventory(ws,tasks,[{name:'下载',module:'',status:'pending',taskIds:['1'],id:'f'}]);
  assert.deepEqual(result.rows.map(r=>r.gap.kind), ['continue','review','evidence']);
  assert.ok(result.rows.every(r=>!r.gap.draft));
  assert.equal(result.outstanding.length,3);
  assert.match(result.outstanding.at(-1).hint,/缺少样本.*前置任务 1/);
  assert.equal(scanInventory(project(),tasks).outstanding.length,3);
});

test('标题编号和同模块短语只能提示核对，跨模块不推导关联', () => {
  const ws = project();
  fs.mkdirSync(path.join(ws,'specs'));
  fs.writeFileSync(path.join(ws,'specs','orders.md'),'## Features\n- 105 单据筛选\n- 自选商品与库存核对\n- 106 发票');
  const tasks = ['编号 105 查询','自选商品页面库存校验','106 发票'].map((title,i)=>({
    id:String(i),module:i===2?'other':'orders',title,status:'pending',
  }));
  const {rows} = scanInventory(ws,tasks);
  assert.deepEqual(rows.map(r=>r.gap.kind),['review','review','inspect']);
  assert.equal(rows[0].gap.related[0].linked,false);
});

test('从 UI 明确确认后创建待处理任务，改名、重复提交及恢复备份均不重复建卡', async t => {
  const workspacePath = project('## 功能：归档文件');
  const db = board(t, process.env.TASKBOARD_DATA_DIR);
  pinWorkspace(db,workspacePath);
  const saved = saveFeature(db,{workspacePath,name:'归档文件',status:'planned'});
  const call = async payload => JSON.parse((await handleToolCall('taskboard_ui_action',
    {action:'create_inventory_task',payload})).content[0].text);
  const draft = suggestion(db,workspacePath);
  await assert.rejects(call({...draft,confirmed:false}),{code:'CONFIRM_REQUIRED'});
  await assert.rejects(call({...draft,checklist:[{text:'跳过',checked:true}]}),{code:'INVALID_INPUT'});
  assert.equal(listOverviewTasks(db).length,0);
  const {id} = await call({...draft,title:'调整保留策略',checklist:['旧文件可读'],status:'done',module:'discard',cronExpr:'* * * * *'});
  const task = getTaskDetail(db,id);
  assert.equal(task.status,'pending');
  assert.notEqual(task.module,'discard');
  assert.equal(task.title,'调整保留策略');
  assert.equal(db.prepare('SELECT cron_expr FROM tasks WHERE id=?').get(id).cron_expr,null);
  assert.equal(listFeatures(db)[0].version,saved.version);
  assert.equal(listFeatures(db)[0].status,'planned');
  await assert.rejects(call(draft),{code:'INVENTORY_CHANGED'});
  assert.equal(listOverviewTasks(db).length,1);
  const dest = board(t);
  pinWorkspace(dest,workspacePath);
  importFullBackup(dest,exportFullBackup(db));
  const [row] = projectInventory(dest,{workspacePath}).rows;
  assert.equal(row.gap.kind,'continue');
  assert.deepEqual(row.taskIds,[id]);
  assert.equal(row.gap.draft,undefined);
});

test('草稿绑定项目和规格内容，需求被改、他人先建卡或同名时拒绝旧建议', t => {
  const db = board(t);
  const spec = '## 功能：上传\n最大 1 MB';
  const a = project(spec), b = project(spec);
  pinWorkspace(db,a);
  pinWorkspace(db,b);
  const input = suggestion(db,a);
  assert.throws(()=>createInventoryTask(db,{...input,workspacePath:b}),{code:'INVENTORY_CHANGED'});
  fs.writeFileSync(path.join(a,'features.md'),spec+'，限图片');
  assert.throws(()=>createInventoryTask(db,input),{code:'INVENTORY_CHANGED'});
  const revised = suggestion(db,a);
  createTask(db,{workspacePath:a,title:'已有任务'});
  assert.throws(()=>createInventoryTask(db,{...revised,title:'已有任务'}),{code:'DUPLICATE_SOURCE'});
  createTask(db,{workspacePath:a,title:'实现上传'});
  assert.throws(()=>createInventoryTask(db,revised),{code:'INVENTORY_CHANGED'});
  assert.equal(listOverviewTasks(db,{workspacePath:b}).length,0);
});

test('已确认故障带入未完成检查项，建卡不会清除原结论或主动勾选验收项', t => {
  const db = board(t), workspacePath = project();
  pinWorkspace(db,workspacePath);
  const prior = createTask(db,{workspacePath,title:'旧验证',checklist:['保留筛选条件']});
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(prior.id);
  saveFeature(db,{workspacePath,name:'下载清单',status:'unavailable',build:'1',evidence:'筛选丢失',taskIds:[prior.id]},'ui');
  const draft = suggestion(db,workspacePath);
  assert.ok(draft.checklist.includes('保留筛选条件'));
  const {id} = createInventoryTask(db,draft);
  const task = db.prepare('SELECT dod_json FROM tasks WHERE id=?').get(id);
  assert.ok(JSON.parse(task.dod_json).every(i=>!i.checked));
  assert.equal(listFeatures(db)[0].status,'unavailable');
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(id);
  assert.equal(projectInventory(db,{workspacePath}).rows[0].gap.kind,'evidence');
});

test('只使用文件名提供测试线索，测试文件本身不能充当实现或通过证据', () => {
  const ws = project('## Features\n- **Export**: ExportTable\n- **Sync**: SyncPage');
  fs.writeFileSync(path.join(ws,'ExportTable.ts'),'class ExportTable {}');
  fs.writeFileSync(path.join(ws,'ExportTable.spec.ts'),'class SyncPage {}');
  fs.writeFileSync(path.join(ws,'SyncPageTest.kt'),'class SyncPage {}');
  const {rows,stats} = scanInventory(ws);
  const exp = rows.find(r=>r.name==='Export');
  assert.equal(stats.sourceFiles,1);
  assert.deepEqual(exp.testFiles,['ExportTable.spec.ts']);
  assert.match(exp.gap.draft.description,/未执行/);
  assert.equal(rows.find(r=>r.name==='Sync').gap.kind,'inspect');
});

test('手工登记的功能在备份恢复、新增规格后仍能定位改名卡片', t => {
  const db = board(t), workspacePath = project();
  pinWorkspace(db,workspacePath);
  saveFeature(db,{workspacePath,name:'下载账单',status:'planned'});
  const {id} = createInventoryTask(db,{...suggestion(db,workspacePath),title:'生成文件'});
  const dest = board(t);
  pinWorkspace(dest,workspacePath);
  importFullBackup(dest,exportFullBackup(db));
  fs.writeFileSync(path.join(workspacePath,'features.md'),'## 功能：下载账单');
  const {rows} = projectInventory(dest,{workspacePath});
  assert.equal(rows.length,1);
  assert.equal(rows[0].gap.kind,'continue');
  assert.deepEqual(rows[0].taskIds,[id]);
});
