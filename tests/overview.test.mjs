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

function overviewUi(state, callUiAction) {
  const html = assembleUiHtml();
  const section = (start, end) => html.slice(html.indexOf(start), html.indexOf(end));
  const container = {};
  const source = section('function esc(str)', 'async function copyText') +
    section('const featureLabels =', 'const inventoryDialog =') +
    section('function featureProject()', 'function linkFeature(') +
    section('function overviewGroups(', 'function renderKanbanView(');
  const ui = new Function('state', 'document', 'currentRows', 'fmtTime', 'isTaskAwaitingPlan', 'renderStatusPillHtml', 'callUiAction',
    source + ';return { overviewGroups, renderOverviewView, renderOverviewQueue, loadFeatureList, featureScope, renderFeatures, nextStepPrompt }')(
    state, { getElementById: () => container }, () => state.overviewTasks, () => '', t => t.awaitingPlanApproval, () => '', callUiAction);
  return { ...ui, draw(rows) { ui.renderOverviewView(rows); return container.innerHTML; } };
}

test('总览在空项目也直接提供盘点，按项目和模块显示登记数，不受任务搜索影响', () => {
  const state = { overviewGroup: 'open', overviewPage: 0, overviewTasks: [], features: [],
    selectedProject: '/alpha', moduleFilter: '', searchQuery: '' };
  const ui = overviewUi(state);
  const empty = ui.draw([]);
  assert.match(empty, /功能列表 · 0 项/);
  assert.match(empty, /实际可用性未知/);
  assert.ok(empty.includes('id="openInventory"') && empty.indexOf('id="openInventory"') < empty.indexOf('class="ov-queue"'));
  assert.doesNotMatch(empty, /<details[^>]*>[^]*?id="openInventory"/);
  const f = { id: 'f', name: '<导出>', workspacePath: '/alpha', module: 'Reports', status: 'pending', taskIds: [] };
  state.features = [f, { ...f, id: 'b', name: '其他项目', workspacePath: '/beta' },
    { ...f, id: 'c', name: '其他模块', module: 'setup' }];
  state.moduleFilter = 'reports';
  state.searchQuery = '无任务匹配';
  const filtered = ui.draw([]);
  assert.match(filtered, /已保存 1 项/);
  assert.match(filtered, /&lt;导出&gt;/);
  assert.doesNotMatch(filtered, /其他项目|其他模块/);
});

test('可推进仅含空闲待处理和待复验任务，排除人工确认、依赖和已领取任务', () => {
  const ui = overviewUi({ features: [] });
  const rows = [{}, { status: 'review', needsRetest: true }, { status: 'review' }, { needsAttention: true },
    { dependenciesMet: false }, { assigned: true }, { status: 'in_progress' }, { status: 'done' },
    { status: 'review', needsRetest: true, needsAttention: true }, { status: 'review', needsRetest: true, assigned: true }]
    .map((row, id) => ({ id, status: 'pending', dependenciesMet: true, ...row }));
  const ready = ui.overviewGroups(rows).find(([key]) => key === 'ready')[2];
  assert.deepEqual(ready.map(t => t.id), [1, 0]);
});

test('未关联只认同项目显式关联，保存后从队列移除，任务详情和关联分别操作', () => {
  const f = { workspacePath: '/alpha', taskIds: ['A-1'] };
  const state = { overviewGroup: 'unlinked', overviewPage: 0, selectedProject: '__ALL__', features: [f] };
  const ui = overviewUi(state);
  const rows = ['A-1','A-2','A-3'].map(id => ({ id, title: '同名', workspacePath: '/alpha',
    inventoryRef: 'doc', status: id === 'A-3' ? 'done' : 'pending', dependenciesMet: true }));
  const panel = ui.renderOverviewQueue(rows);
  assert.match(panel, /data-open-task="A-2"/);
  assert.match(panel, /data-ft-link="A-2"/);
  assert.doesNotMatch(panel, /data-ft-link="A-[13]"/);
  state.features.push({ workspacePath: '/beta', taskIds: ['A-2'] });
  assert.match(ui.renderOverviewQueue(rows), /data-ft-link="A-2"/);
  f.taskIds.push('A-2');
  assert.doesNotMatch(ui.renderOverviewQueue(rows), /data-ft-link=/);
});

function exampleReport(name) {
  return { stats:{ documents:1, screens:1, sourceFiles:2, unmatchedScreens:0 }, rows:[
    { name, module:'orders', sourceRef:'orders.md · '+name, refs:['orders.md:1'], frameCount:1,
      frames:['screens.json#export'],sourceFiles:['src/Export.tsx'],mockFiles:[],testFiles:[],apiFiles:[],taskIds:['T1'] },
  ] };
}

test('总览自动展示功能与来源，搜索不重新扫描，任务猜测不写入，人工验证结果优先', async () => {
  const state = { selectedProject:'__ALL__', overviewTasks:[{id:'T1',workspacePath:'/one'}], features:[] };
  let calls=0;
  const report=exampleReport('导出 <记录>');
  const ui=overviewUi(state, async (action,payload)=>{
    assert.equal(action,'inventory');
    assert.equal(payload.workspacePath,'/one');
    calls++;
    return report;
  });
  await ui.loadFeatureList();
  const panel=ui.renderFeatures();
  assert.match(panel,/自动发现 1 项/);
  assert.match(panel,/导出 &lt;记录&gt;/);
  assert.match(panel,/orders.md:1/);
  assert.match(panel,/screens.json#export/);
  assert.match(panel,/src\/Export.tsx/);
  assert.match(panel,/可能相关的任务 · T1/);
  assert.doesNotMatch(panel,/data-open-task="T1"/);
  assert.deepEqual(state.features,[]);
  ui.featureScope.query='无匹配';
  assert.match(ui.renderFeatures(),/当前筛选下没有功能/);
  await ui.loadFeatureList();
  assert.equal(calls,1);
  ui.featureScope.query='';
  state.features=[{id:'abc',workspacePath:'/one',name:'新名称',module:'orders',sourceRef:report.rows[0].sourceRef,
    taskIds:[],status:'available',build:'v1',evidence:'下载成功'}];
  report.rows[0].featureId='abc';
  await ui.loadFeatureList(true);
  assert.equal(calls,2);
  const updated=ui.renderFeatures();
  assert.match(updated,/功能列表 · 1 项/);
  assert.match(updated,/新名称/);
  assert.match(updated,/下载成功/);
  assert.doesNotMatch(updated,/data-ft-auto=/);
});

test('多项目不默认遍历全部目录，切换时忽略旧响应，读取失败保留已保存项', async () => {
  const state={ selectedProject:'__ALL__',overviewTasks:[{workspacePath:'/one'},{workspacePath:'/two'}],
    features:[{id:'abc',workspacePath:'/two',name:'已有功能',taskIds:[],status:'pending'}] };
  let finish, fail=false;
  const ui=overviewUi(state, async (_,p)=>{
    if (p.workspacePath==='/one') return new Promise(resolve=>{finish=resolve;});
    if (fail) throw new Error('资料不可读');
    return exampleReport('项目二');
  });
  await ui.loadFeatureList();
  assert.match(ui.renderFeatures(),/选择一个项目/);
  state.selectedProject='/one';
  const first=ui.loadFeatureList();
  state.selectedProject='/two';
  await ui.loadFeatureList();
  finish(exampleReport('项目一'));
  await first;
  assert.match(ui.renderFeatures(),/项目二/);
  assert.doesNotMatch(ui.renderFeatures(),/项目一/);
  fail=true;
  await ui.loadFeatureList(true);
  assert.match(ui.renderFeatures(),/资料不可读/);
  assert.match(ui.renderFeatures(),/已有功能/);
});

test('实现进度与验收分开筛选，先显示缺口，可检索具体判断，旧结论不计入当前差异', () => {
  const assessment = {stage:'connected', finding:'支付<失败>', next:'重试', sources:['src/<x>.js'], reports:[],
    tests:{total:2,passed:1,failed:1},visual:{total:1,passed:0,failed:['X1']}};
  const base = {workspacePath:'/alpha',status:'pending',taskIds:[],assessment};
  const state = {overviewTasks:[],selectedProject:'/alpha',moduleFilter:'',features:[
    {...base,id:'1',name:'已有实现'},
    {...base,id:'2',name:'旧功能',assessment:{...assessment,outdated:true}},
    {...base,id:'3',name:'联系人',assessment:{...assessment,stage:'missing',finding:'列表固定为空',tests:{total:0}}},
  ]};
  const ui = overviewUi(state);
  const all = ui.renderFeatures();
  assert.ok(all.indexOf('联系人')<all.indexOf('已有实现</b>'));
  assert.match(all,/支付&lt;失败&gt;/);
  assert.match(all,/src\/&lt;x&gt;.js/);
  assert.match(all,/需重新评估/);
  assert.match(all,/画面有差异 <b>2/);
  ui.featureScope.stage = 'failed';
  assert.match(ui.renderFeatures(),/相关测试通过 1\/2/);
  assert.doesNotMatch(ui.renderFeatures(),/旧功能|联系人/);
  ui.featureScope.stage = 'noReport';
  assert.match(ui.renderFeatures(),/联系人/);
  ui.featureScope.stage = '';
  ui.featureScope.query = '固定为空';
  assert.doesNotMatch(ui.renderFeatures(),/旧功能|支付&lt;/);
  assert.match(ui.renderFeatures(),/联系人/);
});

test('任务核对按模块合并工作，分开列出协调要求，报告失效时不继续显示旧建议',async()=>{
  const state={selectedProject:'/one',overviewTasks:[],features:['orders','cart'].map(id=>({
    id,workspacePath:'/one',name:id,module:id,taskIds:[],status:'pending'}))};
  const check={checkedAt:Date.now(),work:[{kind:'missing',features:['orders','cart'],title:'<一项工作>',
    tasks:['T1'],history:['T0'],reason:'缺刷新',acceptance:'复验'}],
    coordination:[{owner:'产品',request:'<确认提醒>',features:['cart']}]};
  const ui=overviewUi(state,async()=>({...exampleReport('orders'),taskCheck:check}));
  await ui.loadFeatureList();
  const markup=ui.renderFeatures();
  assert.match(markup,/任务核对 · 2 项功能/);
  assert.match(markup,/缺少开发任务 · 1/);
  assert.match(markup,/&lt;一项工作&gt;/);
  assert.match(markup,/需要协调 · 1/);
  assert.match(markup,/&lt;确认提醒&gt;/);
  assert.doesNotMatch(markup,/<确认提醒>/);
  state.moduleFilter='orders';
  assert.doesNotMatch(ui.renderFeatures(),/确认提醒/);
  check.outdated=true;
  assert.match(ui.renderFeatures(),/旧建议已隐藏/);
  assert.doesNotMatch(ui.renderFeatures(),/缺刷新/);
});

test('进度变化能解释影响范围并显示前后状态，所有文件名和任务内容均按文本处理',async()=>{
  const test={passed:2,total:2,failed:0,skipped:0};
  const feature={id:'f',name:'订单',module:'orders',workspacePath:'/one',taskIds:[],status:'pending',assessment:{
    stage:'connected',finding:'已接入',next:'复测',checkedAt:1,tests:test,visual:{total:0,failed:[],unknown:0,passed:0},
    sources:[],reports:[],changes:[{kind:'code',file:'src/<main>.ts',detail:'内容已变化'}],outdated:true,
    previous:{stage:'partial',finding:'旧<内容>',next:'开发',tests:test,visual:{passed:0,total:0}}}};
  const report={...exampleReport('订单'),taskCheck:{outdated:true,pending:[{
    id:'f',name:'订单',reason:'相关任务有变化',tasks:[{id:'<T1>',from:'pending',to:'review'}]}]}};
  const ui=overviewUi({selectedProject:'/one',features:[feature],overviewTasks:[]},async()=>report);
  await ui.loadFeatureList();
  const html=ui.renderFeatures();
  assert.match(html,/进度变化/);
  assert.match(html,/部分实现 → 主流程已有实现/);
  assert.match(html,/待处理 → 待确认/);
  assert.match(html,/&lt;main&gt;.ts/);
  assert.doesNotMatch(html,/<main>|<内容>|<T1>/);
});

test('下一步工作与模块联动，选中任务可直接打开，复制前核对项目和版本，按文本展示内容',async()=>{
  const state={selectedProject:'/one',overviewTasks:[],features:[],lastDigest:'1'};
  const report={...exampleReport('支付'),workPlan:{
    items:[
      {source:'task',taskId:'A-1',kind:'develop',modules:['PAY'],canStart:true,needIds:[],
       title:'<修改>',reason:'<原因>',next:'下一步<开发>',localChanges:['src/<File>.ts']},
      {source:'task',taskId:'B-1',kind:'decide',modules:['login'],canStart:false,needIds:[1],
       title:'账号选择',reason:'需要确认',next:'待确认',planApproval:true},
      {source:'feature',kind:'verify',modules:['pay'],canStart:true,needIds:[],title:'支付结果',reason:'待验证',next:'复测'},
    ],needs:[{id:1,type:'decision',owner:'<负责人>',request:'<确认账号>'}],
  }};
  const ui=overviewUi(state,async()=>report);
  await ui.loadFeatureList();
  const html=ui.renderFeatures();
  assert.ok(html.indexOf('下一步工作')<html.indexOf('功能列表 ·'));
  assert.match(html,/需要你决定/);
  assert.match(html,/data-open-task="B-1" data-open-tab="plan"/);
  assert.doesNotMatch(html,/<修改>|<原因>|<开发>|<File>|<负责人>|<确认账号>/);
  assert.match(html,/src\/&lt;File&gt;/);
  assert.match(ui.nextStepPrompt(),/taskboard_work_plan.*A-1/);
  state.moduleFilter='pay';
  assert.doesNotMatch(ui.renderFeatures(),/账号选择|负责人/);
  assert.match(ui.renderFeatures(),/待验证功能/);
  state.moduleFilter='login';
  assert.equal(ui.nextStepPrompt(),'');
  assert.doesNotMatch(ui.renderFeatures(),/复制给 AI/);
  assert.deepEqual(ui.overviewGroups([{id:'B-1',status:'pending',dependenciesMet:true}]).find(g=>g[0]==='ready')[2],[]);
  state.moduleFilter='';
  state.lastDigest='2';
  assert.equal(ui.nextStepPrompt(),'');
  state.selectedProject='/different';
  assert.equal(ui.nextStepPrompt(),'');
  assert.doesNotMatch(ui.renderFeatures(),/账号选择|负责人|A-1/);
});

test('自动推进范围由用户选择。仅打开不派发，取消不生效，停止只影响当前轮次',async()=>{
  const html=assembleUiHtml();
  const cut=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b));
  const code=cut('function esc(str)','async function copyText')+
    cut('const featureLabels =','const inventoryDialog =')+
    cut('function featureProject()', 'function linkFeature(');
  const state={lastDigest:'1',selectedProject:'/test',features:[],layout:'kanban',moduleFilter:'orders'};
  const automatic={unavailable:'',run:null};
  const task=(taskId,extra={})=>({source:'task',taskId,title:'<标题>',modules:['orders'],version:3,kind:'develop',
    reason:'核对',next:'按要求修改',needIds:[],canStart:true,automatic:true,...extra});
  const plan={automatic,needs:[],items:[task('T1'),task('T2',{localChanges:['work.ts']}),
    task('T3',{automatic:false}),task('T4',{modules:['other']})]};
  const actions=[];
  const call=async(action,payload)=>{
    if(action==='inventory')return {rows:[],workPlan:plan};
    actions.push({action,payload});
  };
  let confirm=false;
  const dialog=async options=>{
    assert.equal(options.checkboxes.length,2);
    assert.deepEqual(options.checkboxes.map(c=>c.checked),[true,false]);
    assert.match(options.message,/模型额度/);
    return {confirmed:confirm,options:{task0:true,task1:false}};
  };
  const ui=new Function('state','document','callUiAction','openAppDialog','showToast','refreshSnapshot','currentRows',
    code+';return {loadFeatureList,controlAutoRun,renderFeatures,nextStepPrompt}')(state,
    {getElementById:()=>null},call,dialog,()=>{},()=>{},()=>[]);
  await ui.loadFeatureList();
  assert.match(ui.renderFeatures(),/选择任务并启动/);
  await ui.controlAutoRun(false);
  assert.deepEqual(actions,[]);
  confirm=true;
  await ui.controlAutoRun(false);
  assert.equal(actions.length,1);
  assert.equal(actions[0].action,'auto_run_start');
  assert.deepEqual(actions[0].payload.selection.map(i=>i.taskId),['T1']);
  automatic.run={id:'run1',state:'active',steps:[{state:'waiting',taskId:'T1',title:'<标题>',note:'<需协调>'}]};
  const view=ui.renderFeatures();
  assert.match(view,/停止后续派发/);
  assert.match(view,/&lt;需协调&gt;/);
  assert.doesNotMatch(view,/复制给 AI|<需协调>|<标题>|选择任务并启动/);
  assert.equal(ui.nextStepPrompt(),'');
  await ui.controlAutoRun(true);
  assert.deepEqual(actions[1],{action:'auto_run_stop',payload:{workspacePath:'/test',runId:'run1'}});
  automatic.run=null;
  automatic.unavailable='后台未连接';
  assert.match(ui.renderFeatures(),/startAutoRun" disabled/);
  await ui.controlAutoRun(false);
  assert.equal(actions.length,2);
});

test('总览推进与闭环/一屏全览滚动布局、滚动保持、KPI高亮、空工作计划与hasWorktree回归', async t => {
  // 1. listOverviewTasks 返回 hasWorktree，且任务队列快捷验收透出 data-has-wt
  const { db, add } = fixture(t);
  const wtTaskId = add('带工作树待确认');
  const plainTaskId = add('无工作树待确认');
  db.prepare("UPDATE tasks SET status='review', worktree_map_json=? WHERE id=?")
    .run(JSON.stringify({ mode: 'single', repos: [{ root: '/repo', worktreePath: '/repo/.worktrees/wt-1', branch: 'feat/wt-1' }] }), wtTaskId);
  db.prepare("UPDATE tasks SET status='review' WHERE id=?").run(plainTaskId);
  const ovTasks = listOverviewTasks(db);
  const wtRow = ovTasks.find(r => r.id === wtTaskId);
  const plainRow = ovTasks.find(r => r.id === plainTaskId);
  assert.equal(wtRow.hasWorktree, true);
  assert.equal(plainRow.hasWorktree, false);

  const state = {
    overviewSection: 'all',
    overviewGroup: 'open',
    overviewPage: 0,
    overviewTasks: ovTasks,
    features: [],
    selectedProject: '__ALL__',
    moduleFilter: '',
    searchQuery: '',
    triageSummary: null,
  };
  const ui = overviewUi(state);
  const allHtml = ui.draw(ovTasks);
  assert.match(allHtml, new RegExp(`data-quick-complete="${wtTaskId}" data-has-wt="1"`));
  assert.match(allHtml, new RegExp(`data-quick-complete="${plainTaskId}" data-has-wt="0"`));

  // 2. 第 4 张 KPI 卡片在无连接器且无外部 Bug 时点击进入 open 分组并正确高亮
  assert.match(allHtml, /ov-kpi-card is-active"[^>]*data-ov-group="open"/);

  // 3. 空工作计划仍包裹 .ov-panel-scroll，避免内容在 .ov-panel overflow:hidden 下被裁切
  const emptyPlanUi = overviewUi(
    { ...state, selectedProject: '/ws-empty-plan', lastDigest: 'd1' },
    async () => ({ rows: [], workPlan: { items: [], needs: [], automatic: null } })
  );
  await emptyPlanUi.loadFeatureList();
  const emptyPlanHtml = emptyPlanUi.renderFeatures();
  assert.match(emptyPlanHtml, /ov-workplan-card[\s\S]*ov-panel-scroll[\s\S]*当前范围暂无待安排的任务或已登记功能/);

  // 4. CSS 规则校验：推进与闭环网格可拉伸且内部滚动，一屏全览子区块不塌陷，1040px 断点开启滚动，队列分隔线覆盖 .ov-entry-row
  const html = assembleUiHtml();
  assert.match(html, /\.ov-plan-command-grid\s*\{[^}]*flex:\s*1;[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);[^}]*align-items:\s*stretch;[^}]*overflow:\s*hidden;/);
  assert.match(html, /\.ov-plan-command-grid\s+\.ov-feature-stack\.has-workplan\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow-y:\s*auto;/);
  assert.match(html, /\.ov-stage\.is-all\s*>\s*\.ov-plan-command-grid,\s*\.ov-stage\.is-all\s*>\s*\.ov-queue-card,\s*\.ov-stage\.is-all\s*>\s*\.ov-modules-split\s*\{[^}]*flex:\s*0 0 auto;[^}]*height:\s*auto;/);
  assert.match(html, /@media\s*\(max-width:\s*1040px\)\s*\{\s*\.ov-stage\s*\{\s*overflow-y:\s*auto;/);
  assert.match(html, /\.ov-entry-list\s*>\s*\*\s*\+\s*\*\s*\{[^}]*border-top:/);

  // 5. 一屏全览下点击队列分类不跳离 all 分区
  assert.match(html, /if\s*\(state\.overviewSection !== 'queue' && state\.overviewSection !== 'all'\)\s*\{\s*state\.overviewSection = 'queue';/);

  // 6. 总览滚动位置捕获与恢复（覆盖 .ov-stage、#featureList、.ov-panel-scroll、.ov-categories、.ov-results）
  const scrollCode = html.slice(
    html.indexOf('function captureOverviewScrollState()'),
    html.indexOf('function captureBoardScrollPositions()')
  );
  const makeBox = (st = 0) => ({ scrollTop: st });
  const stage = makeBox(120);
  const stack = makeBox(85);
  const cat = makeBox(40);
  const res = makeBox(95);
  const panels = [makeBox(30), makeBox(160)];
  const ovEl = {
    scrollTop: 22,
    classList: { contains: () => false },
    querySelector: sel => ({ '.ov-stage': stage, '#featureList': stack, '.ov-categories': cat, '.ov-results': res }[sel] || null),
    querySelectorAll: sel => (sel === '.ov-panel-scroll' ? panels : []),
  };
  const scrollApi = new Function('document', scrollCode + ';return { captureOverviewScrollState, restoreOverviewScrollState }')({
    getElementById: id => (id === 'overviewView' ? ovEl : null),
  });
  const saved = scrollApi.captureOverviewScrollState();
  ovEl.scrollTop = stage.scrollTop = stack.scrollTop = cat.scrollTop = res.scrollTop = panels[0].scrollTop = panels[1].scrollTop = 0;
  scrollApi.restoreOverviewScrollState(saved);
  assert.equal(ovEl.scrollTop, 22);
  assert.equal(stage.scrollTop, 120);
  assert.equal(stack.scrollTop, 85);
  assert.equal(cat.scrollTop, 40);
  assert.equal(res.scrollTop, 95);
  assert.deepEqual(panels.map(p => p.scrollTop), [30, 160]);
});
