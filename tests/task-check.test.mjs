import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'board-task-check-')));
process.env.TASKBOARD_DATA_DIR=path.join(root,'data');
const {openBoardDb}=await import('../scripts/lib/db.mjs');
const {createTask,pinWorkspace,getBoardDigest,savePreferences}=await import('../scripts/lib/state-machine.mjs');
const {saveFeature,listFeatures}=await import('../scripts/lib/features.mjs');
const {assessFeatures,projectInventory}=await import('../scripts/lib/inventory.mjs');
const {checkFeatureTasks,saveTaskCheck}=await import('../scripts/lib/task-check.mjs');
const {TOOL_DEFINITIONS,handleToolCall}=await import('../scripts/mcp-server.mjs');
const {db}=openBoardDb(process.env.TASKBOARD_DATA_DIR);
savePreferences(db,{autoCheckUpdates:false});
test.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
function fixture() {
  const workspacePath=fs.mkdtempSync(path.join(root,'orders-'));
  const scope={workspacePath};
  pinWorkspace(db,workspacePath);
  fs.writeFileSync(path.join(workspacePath,'SPEC.md'),'## 功能清单\n1. **退款进度**\n2. **到账提醒**\n3. **取消购买**');
  fs.writeFileSync(path.join(workspacePath,'Status.ts'),'function reloadStatus() {}');
  const existing=createTask(db,{...scope,module:'other',title:'查询订单',checklist:['支持退款进度查询']}).id;
  const done=createTask(db,{...scope,title:'退款进度原型'}).id;
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(done);
  const items=projectInventory(db,scope).rows.map(r=>{
    const f=saveFeature(db,{...scope,name:r.name,status:'pending',sourceRef:r.sourceRef},'ui');
    return {id:f.id,ifVersion:f.version,stage:r.name==='取消购买'?'connected':'partial',
      finding:'尚未接入刷新',next:'接通数据',sources:['Status.ts']};
  });
  assessFeatures(db,{...scope,items});
  const scan=checkFeatureTasks(db,scope);
  const features=scan.rows.map(f=>f.id);
  const work=[{kind:'reuse',title:'查询订单',features:[features[0]],tasks:[existing],history:[done],
    reason:'原卡已覆盖',acceptance:'按原要求复验'},
    {kind:'missing',title:'共享支付回调',features,tasks:[],history:[],reason:'原卡只查询',acceptance:'两处只更新一次'}];
  const coordination=[{features,owner:'产品',request:'确认提醒时间'}];
  return {scope,existing,done,scan,report:{...scope,token:scan.token,work,coordination}};
}
test('从跨模块清单查找任务，区分历史，合并共同工作，保存与重查均不修改看板',async()=>{
  const {scope,existing,done,scan,report}=fixture();
  assert.ok(TOOL_DEFINITIONS.find(t=>t.name==='taskboard_check_feature_tasks').annotations.readOnlyHint);
  const call=async(name,p)=>JSON.parse((await handleToolCall(name,p)).content[0].text);
  const before=getBoardDigest(db).digest, saved=listFeatures(db,scope);
  assert.deepEqual(await call('taskboard_check_feature_tasks',scope),scan);
  assert.equal(scan.rows.length,2);
  const f=scan.rows.find(f=>f.name==='退款进度');
  assert.ok(f.candidates.some(c=>c.id===existing&&!c.linked));
  assert.ok(f.history.some(c=>c.id===done));
  assert.deepEqual(await call('taskboard_save_task_check',report),{features:2,work:2,coordination:1});
  const result=projectInventory(db,scope);
  assert.equal(result.taskCheck.featureCount,2);
  assert.ok(result.rows.filter(r=>r.name!=='取消购买').every(r=>!r.gap.draft && r.gap.kind==='coordinate'));
  assert.throws(()=>saveTaskCheck(db,report),{code:'INVALID_TASK_CHECK'});
  assert.deepEqual(listFeatures(db,scope),saved);
  assert.equal(getBoardDigest(db).digest,before);
});
test('拒绝遗漏、重复标题、跨项目、把历史当作未完成任务或同名再建，错误时不保存',()=>{
  const {scope,report,done}=fixture(), other=fixture();
  const [first,last]=report.work;
  for(const work of [[first],[first,last,last],[first,{...last,title:'查 询 订单'}],
    [{...first,tasks:[done]},last],[{...first,tasks:[other.existing]},last],
    [{...last,title:'查询订单'}],[{...last,features:other.report.work[1].features}]]) {
    assert.throws(()=>saveTaskCheck(db,{...report,work}),{code:'INVALID_TASK_CHECK'});
  }
  assert.equal(projectInventory(db,scope).taskCheck,undefined);
});
test('项目隔离，新任务或源码改动会让旧建议失效，不能继续使用旧版本',()=>{
  const {scope,report}=fixture(),other=fixture();
  saveTaskCheck(db,report);
  createTask(db,{...other.scope,title:'外部项目'});
  assert.equal(projectInventory(db,scope).taskCheck.featureCount,2);
  const current=checkFeatureTasks(db,scope);
  createTask(db,{...scope,title:'共享支付回调'});
  const changed = projectInventory(db,scope).taskCheck;
  assert.equal(changed.outdated,true);
  assert.equal(changed.pending.length,2);
  assert.ok(changed.pending.every(c=>c.tasks.some(t=>t.title==='共享支付回调')));
  assert.throws(()=>saveTaskCheck(db,{...report,token:current.token}),{code:'INVALID_TASK_CHECK'});
  const next=checkFeatureTasks(db,other.scope);
  saveTaskCheck(db,{...other.report,token:next.token});
  fs.appendFileSync(path.join(other.scope.workspacePath,'Status.ts'),'\nchange');
  assert.equal(checkFeatureTasks(db,other.scope).outdated.length,2);
  const invalid=projectInventory(db,other.scope).taskCheck;
  assert.equal(invalid.outdated,true);
  assert.equal(invalid.pending.length,2);
});

test('自动复核变动任务，保留不相关的工作与协调请求，隐藏可能重复的新增建议',()=>{
  const {scope,report,existing}=fixture();
  const [a,b]=report.work;
  const rows=checkFeatureTasks(db,scope).rows;
  a.features=[rows.find(f=>f.name==='退款进度').id];
  b.features=[rows.find(f=>f.name==='到账提醒').id];
  report.coordination[0].features=b.features;
  saveTaskCheck(db,report);
  createTask(db,{...scope,title:'修改启动图'});
  assert.equal(projectInventory(db,scope).taskCheck.featureCount,2);
  db.prepare("UPDATE tasks SET status='review',version=version+1 WHERE id=?").run(existing);
  const partial=projectInventory(db,scope).taskCheck;
  assert.equal(partial.work.length,1);
  assert.equal(partial.work[0].title,b.title);
  assert.equal(partial.coordination.length,1);
  assert.equal(partial.pending[0].tasks[0].from,'pending');
  assert.equal(partial.pending[0].tasks[0].to,'review');
  const scan=checkFeatureTasks(db,scope);
  assert.equal(scan.retained[0].title,b.title);
  assert.equal(scan.pending[0].id,a.features[0]);
  createTask(db,{...scope,title:b.title});
  assert.equal(projectInventory(db,scope).taskCheck.outdated,true);
});

test('显式区分需要决定与提供条件，旧版协调记录仍可读取，过期建议不进入工作安排',async()=>{
  const {scope,report,existing}=fixture();
  const {projectWorkPlan}=await import('../scripts/lib/inventory.mjs');
  report.coordination[0].type='bad';
  assert.throws(()=>saveTaskCheck(db,report),{code:'INVALID_TASK_CHECK'});
  report.coordination[0].type='resource';
  saveTaskCheck(db,report);
  const plan=()=>projectWorkPlan(db,scope);
  assert.equal(plan().items.find(t=>t.taskId===existing).kind,'wait');
  assert.equal(plan().needs[0].type,'resource');
  assert.equal(plan().items.filter(i=>i.source==='proposal').length,1);
  fs.writeFileSync(path.join(scope.workspacePath,'Status.ts'),'function changed(){}');
  assert.ok(plan().items.every(i=>i.source!=='proposal'));
  assert.equal(plan().needs.length,0);
});
