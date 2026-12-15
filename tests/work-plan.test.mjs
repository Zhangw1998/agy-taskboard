import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-plan-')));
process.env.TASKBOARD_DATA_DIR = path.join(root, 'data');
const {openBoardDb} = await import('../scripts/lib/db.mjs');
const {buildWorkPlan} = await import('../scripts/lib/work-plan.mjs');
const {projectWorkPlan} = await import('../scripts/lib/inventory.mjs');
const {createTask, flagHumanOrComment, getBoardDigest, pinWorkspace, savePreferences} = await import('../scripts/lib/state-machine.mjs');
const {saveFeature} = await import('../scripts/lib/features.mjs');
const {handleToolCall, TOOL_DEFINITIONS} = await import('../scripts/mcp-server.mjs');
const {db} = openBoardDb(process.env.TASKBOARD_DATA_DIR);
test.after(() => { db.close(); fs.rmSync(root, {recursive:true,force:true}); });

function fixture() {
  const workspacePath = fs.mkdtempSync(path.join(root, 'project-'));
  const scope = {workspacePath};
  pinWorkspace(db, workspacePath);
  savePreferences(db, {autoCheckUpdates:false,enableDependencies:true});
  const add = (title,fields={}) => createTask(db, {...scope,title,track:'fast',...fields}).id;
  const plan = () => projectWorkPlan(db,scope);
  const task = id => plan().items.find(i => i.taskId === id);
  return {scope,add,plan,task};
}

const task = (id,extra={}) => ({id,title:id,status:'pending',tags:[],priority:'normal',module:'a',
  dependencyIds:[],dependenciesMet:true,...extra});
const feature = (id,stage,taskIds=[],extra={}) => ({id,name:id,taskIds,module:'b',status:'pending',
  assessment:{stage,next:'验证'+id,tests:{total:0},visual:{failed:[]}},...extra});

test('按项目只读生成，MCP 与界面一致，模块筛选不跨项目，也不写入任务和验收', async()=>{
  const {scope,add}=fixture();
  const other=fixture();
  other.add('其他项目');
  const id=add('测试导出',{module:'export',checklist:['核实中文文件名']});
  add('不在范围',{module:'other'});
  const before=getBoardDigest(db);
  const state=()=>db.prepare('SELECT * FROM tasks WHERE workspace_path=?').all(scope.workspacePath);
  const records=state();
  const call=async(name,args)=>JSON.parse((await handleToolCall(name,args)).content[0].text);
  const input={...scope,module:'EXPORT'};
  const out=await call('taskboard_work_plan',input);
  const report=await call('taskboard_ui_action',{action:'inventory',payload:input});
  assert.ok(TOOL_DEFINITIONS.find(t=>t.name==='taskboard_work_plan').annotations.readOnlyHint);
  assert.deepEqual(out,report.workPlan);
  assert.equal(out.items.length,1);
  assert.equal(out.first.taskId,id);
  assert.equal(out.first.kind,'develop');
  assert.equal(out.first.next,'核实中文文件名');
  assert.deepEqual(records,state());
  assert.deepEqual(getBoardDigest(db),before);
  assert.throws(()=>projectWorkPlan(db,{workspacePath:'__ALL__'}),{code:'INVALID_WORKSPACE'});
  assert.throws(()=>projectWorkPlan(db,{workspacePath:root}),{code:'INVALID_WORKSPACE'});
});

test('前置任务优先，依赖未满足、已执行、已归档与已完成不重复推荐',()=>{
  const {add,plan,task}=fixture();
  const ahead=add('先做此项');
  const later=add('后做此项',{blockedBy:[ahead],priority:'urgent'});
  add('另一项');
  const running=add('已有执行者');
  const closed=add('已经结束');
  db.prepare("UPDATE tasks SET active_conversation_id='occupied' WHERE id=?").run(running);
  db.prepare("UPDATE tasks SET status='archived' WHERE id=?").run(closed);
  assert.equal(task(running).kind,'active');
  assert.equal(task(closed),undefined);
  assert.equal(task(later).canStart,false);
  assert.deepEqual(task(later).dependencies,[ahead]);
  assert.deepEqual(plan().first.unblocks,[later]);
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(ahead);
  assert.equal(plan().first.taskId,later);
  assert.equal(task(ahead),undefined);
});

test('严格验收要求前置已完成，慢任务先提方案，已交方案必须等确认',()=>{
  const {add,plan,task}=fixture();
  const slow=add('方案',{track:'slow'});
  const dependent=add('后续',{blockedBy:[slow]});
  assert.equal(task(slow).kind,'plan');
  db.prepare("UPDATE tasks SET status='review', plan_markdown='设计' WHERE id=?").run(slow);
  db.prepare('INSERT OR REPLACE INTO task_acceptance(task_id,data) VALUES (?,?)')
    .run(dependent,JSON.stringify({strict:true,requests:[],run:null}));
  savePreferences(db,{enableDependencies:false});
  assert.equal(task(slow).kind,'decide');
  assert.equal(plan().first,null);
  assert.equal(plan().needs[0].type,'decision');
  db.prepare('UPDATE tasks SET plan_approved=1 WHERE id=?').run(slow);
  assert.equal(task(dependent).kind,'wait');
  assert.equal(task(slow).kind,'verify');
});

test('一个任务多个协调请求，部分就绪继续等待，全部就绪后只复验',()=>{
  const {add,task,plan}=fixture();
  const id=add('发货回执');
  const flag = (requestKey,waitingForHuman,waitingReason,requestType) =>
    flagHumanOrComment(db,{taskId:id,requestKey,waitingForHuman,waitingReason,requestType});
  assert.throws(()=>flag('test',true,'需联调','unknown'),{code:'INVALID_INPUT'});
  flag('scope',true,'确认退款规则','decision');
  flag('test',true,'请提供沙箱账号','resource');
  assert.equal(task(id).kind,'decide');
  assert.equal(plan().needs.length,2);
  flag('scope',false);
  assert.equal(task(id).kind,'wait');
  assert.equal(plan().needs.length,1);
  flag('test',false);
  assert.equal(task(id).kind,'verify');
  assert.ok(task(id).readyRequest.includes('沙箱账号'));
  assert.equal(plan().needs.length,0);
  assert.equal(task(id).status,'pending');
});

test('失败、已知不可用与紧急外部缺陷优先，复验优先于普通开发，待验证不据此完结',()=>{
  const rows=[task('正常'),task('复验',{needsRetest:true}),task('修改',{failedCheck:true}),
    task('紧急缺陷',{priority:'urgent',externalBug:true}),task('验证',{tags:['待验证']}),
    task('正在执行',{status:'in_progress',failedCheck:true})];
  const plan=buildWorkPlan(rows,[]);
  assert.equal(plan.first.taskId,'紧急缺陷');
  assert.deepEqual(plan.items.slice(0,3).map(i=>i.taskId),['紧急缺陷','修改','复验']);
  assert.equal(plan.items.find(i=>i.taskId==='验证').kind,'verify');
  assert.equal(plan.items.at(-1).canStart,false);
});

test('共用设置页的独立范围决定与登录条件分开，资源已就绪的原任务仅做复验',()=>{
  const report={work:[
    {kind:'reuse',tasks:['登录','绑定'],features:['设置','活动']},
    {kind:'decision',title:'是否允许修改邮箱',tasks:[],features:['设置']},
  ],coordination:[
    {features:['设置'],type:'decision',owner:'负责人',request:'是否允许修改邮箱'},
    {features:['设置','活动'],owner:'后端',request:'提供绑定接口'},
  ]};
  const p=buildWorkPlan([task('登录',{needsRetest:true}),task('绑定')],
    [feature('设置','partial'),feature('活动','partial')],report);
  assert.equal(p.items.length,3);
  assert.equal(p.first.kind,'verify');
  assert.deepEqual(p.first.needIds,[1]);
  assert.deepEqual(p.items.find(i=>i.taskId==='绑定').needIds,[1]);
  const email=p.items.find(i=>i.source==='proposal');
  assert.equal(email.kind,'decide');
  assert.deepEqual(email.needIds,[0]);
  assert.equal(p.needs.length,2);
});

test('同一任务覆盖多项功能只列一次，相关任务不等于覆盖，过期建议不得继续执行',()=>{
  const features=[feature('购物车','partial',['付款']),feature('订单','partial'),feature('新入口','missing')];
  const report={work:[
    {kind:'reuse',features:['购物车','订单'],tasks:['付款']},
    {kind:'missing',title:'新入口跳转',features:['新入口'],tasks:['付款'],reason:'尚无入口',acceptance:'可跳转'},
  ],coordination:[]};
  const p=buildWorkPlan([task('付款')],features,report);
  assert.equal(p.items.length,2);
  assert.deepEqual(p.first.featureIds,['购物车','订单']);
  assert.equal(p.items[1].kind,'recheck');
  assert.deepEqual(p.items[1].relatedTasks,['付款']);
  const outdated=buildWorkPlan([task('付款')],features,{...report,outdated:true,pending:[{id:'购物车'}]});
  assert.ok(outdated.items.every(i=>i.kind==='recheck'));
  assert.ok(outdated.items.every(i=>i.source!=='proposal'));
});

test('功能状态、变动依据、失败用例和画面差异分开处理，已验证及隐藏功能不重复安排',()=>{
  const list=[feature('已隐藏','hidden'),feature('已通过','connected',[],{status:'available'}),
    feature('退款','connected'),feature('通知','connected'),feature('历史','connected'),
    feature('详情','connected'),feature('缺口','missing'),feature('有争议','scope')];
  list[3].assessment.tests.failed=1;
  list[4].assessment.outdated=true;
  list[5].assessment.visual.failed=['detail1'];
  const p=buildWorkPlan([],list);
  assert.equal(p.items.length,6);
  assert.equal(p.first.title,'退款');
  assert.equal(p.first.kind,'verify');
  assert.ok(p.items.find(i=>i.title==='详情').reason.includes('detail1'));
  assert.ok(p.items.find(i=>i.title==='通知').reason.includes('测试失败'));
  assert.equal(p.items.find(i=>i.title==='有争议').kind,'decide');
  assert.equal(p.items.filter(i=>i.kind==='recheck').length,4);
});

test('只有功能的项目也提示所缺条件，独立模块不会混入其他协调事项',()=>{
  const {scope,plan}=fixture();
  saveFeature(db,{...scope,module:'account',name:'注册',status:'blocked',evidence:'需要审核账号'});
  saveFeature(db,{...scope,module:'shop',name:'支付',status:'blocked',evidence:'需要测试商品'});
  const a=projectWorkPlan(db,{...scope,module:'shop'});
  assert.equal(a.needs.length,1);
  assert.equal(a.needs[0].request,'需要测试商品');
  assert.equal(a.first,null);
  assert.equal(plan().needs.length,2);
});


test('任务中明确提到的本地修改给出准确路径，排除其他目录的同名文件',async()=>{
  const {execFileSync}=await import('node:child_process');
  const {scope,add,plan}=fixture();
  const cwd=scope.workspacePath;
  const git=(...args)=>execFileSync('git',args,{cwd,stdio:'pipe'});
  git('init');
  fs.mkdirSync(path.join(cwd,'src'));
  const write=value=>fs.writeFileSync(path.join(cwd,'src/File.ts'),value);
  write('original');
  git('add','src/File.ts');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-m','base');
  add('任务',{description:'修改 `src/File.ts` 和 `ui/File.ts`'});
  assert.equal(plan().first.localChanges,undefined);
  write('in progress');
  assert.deepEqual(plan().first.localChanges,['src/File.ts']);
  assert.equal(fs.readFileSync(path.join(cwd,'src/File.ts'),'utf8'),'in progress');
  write('original');
  assert.equal(plan().first.localChanges,undefined);
});

test('新出现的疑似重复任务先核对范围，不修改功能关联或直接安排编码',()=>{
  const p=buildWorkPlan([task('新任务')],[feature('订单','partial')],{
    outdated:true,pending:[{id:'订单',tasks:[{id:'新任务'}],reason:'任务变化'}],
  });
  assert.equal(p.first.kind,'recheck');
  assert.equal(p.first.taskId,'新任务');
  assert.deepEqual(p.first.featureIds,[]);
});
