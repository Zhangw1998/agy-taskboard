import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { openBoardDb } from '../scripts/lib/db.mjs';
import {
  agentCompleteTask, claimTask, createTask, flagHumanOrComment, getTaskDetail, pinWorkspace,
  savePreferences, submitExecutionReport, uiBatchOperate, uiCompleteTask, uiMoveTaskStatus,
  updateTask, updateChecklist, exportFullBackup, importFullBackup,
} from '../scripts/lib/state-machine.mjs';

function fixture(t, overrides = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-acceptance-')));
  const ws = path.join(root, 'workspace');
  const data = path.join(root, 'db');
  fs.mkdirSync(ws);
  const git = (...args) => execFileSync('git', args, { cwd: ws, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Taskboard Test');
  git('config', 'user.email', 'test@example.com');
  const config = {
    acceptance: { requiredGates: ['read'] },
    qualityGates: [{ id: 'read', command: 'printf passed' }],
    ...overrides,
  };
  const file = path.join(ws, '.taskboard.json');
  fs.writeFileSync(file, JSON.stringify(config));
  fs.writeFileSync(path.join(ws, 'read.js'), 'const value = 1;');
  git('add', '.');
  git('commit', '-m', 'initial');
  let { db } = openBoardDb(data);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  pinWorkspace(db, ws);
  savePreferences(db, {agentCompletePolicy:'auto_on_pass', allowAgentMergeWorktree:true, enableAutoCodeReview:false});
  const make = extra => createTask(db, { workspacePath: ws, title: '列表读取', isolationMode:'direct',
    track: 'fast', checklist: ['响应映射', '翻页失败'], ...extra }).id;
  const id = make();
  const args = {taskId:id, conversationId:'test', workspacePath:ws};
  const proof = ['验证用户 ID', '失败后保留已有记录'].map((detail,i) => ({itemId:'chk-'+(i+1), gateId:'read', detail}));
  return { get db(){return db}, ws, file, git, config, make, id, proof, args,
    restart(){ db.close(); db = openBoardDb(data).db; },
    detail:()=>getTaskDetail(db,id),
    claim:()=>claimTask(db,args),
    flag:(key, waiting)=>flagHumanOrComment(db, {...args, requestKey:key, waitingForHuman:waiting,waitingReason:'缺 '+key}),
    report:(extra={})=>submitExecutionReport(db, {...args,summary:'实现读取',verification:'验证结果',itemEvidence:proof,...extra}),
  };
}
function blocked(f) {
  const inputs = {taskId:f.id, forceIncompleteChecklist:true, confirmationNote:'用户确认'};
  for (const fn of [
    () => agentCompleteTask(f.db, inputs),
    () => uiCompleteTask(f.db, inputs),
    () => uiMoveTaskStatus(f.db, {...inputs,toStatus:'done'}),
    () => updateTask(f.db, {...inputs,actor:'ui',status:'done'}),
  ]) assert.throws(fn, {code:'ACCEPTANCE_BLOCKED'});
  for (const operation of ['complete_merge','complete_no_merge']) {
    const batch = uiBatchOperate(f.db,{operation,taskIds:[f.id]});
    assert.equal(batch.affected,0);
    assert.equal(batch.failed[0].code,'ACCEPTANCE_BLOCKED');
  }
  assert.equal(f.detail().status,'review');
}

test('真实命令失败统一阻断，包括非严格项目的界面、批量与自动入口', t => {
  const f = fixture(t,{acceptance:undefined, qualityGates:[{id:'read',command:'exit 7'}]});
  f.claim();
  const result = f.report({autoComplete:true,checkAll:true});
  assert.equal(result.autoCompleted,false);
  assert.equal(result.task.acceptance.run.gates[0].exitCode,7);
  blocked(f);
});
test('标签不匹配，必需门禁未执行也不能完结', t => {
  const f = fixture(t,{qualityGates:[{id:'read',command:'exit 0',whenTags:['other']}]});
  f.claim();
  assert.equal(f.report().qualityGates.ran,false);
  blocked(f);
});
test('严格卡批量勾选、重复证据和手工勾选不能替代逐项报告', t => {
  const f = fixture(t);
  f.claim();
  f.report({checkAll:true,itemEvidence:undefined});
  updateChecklist(f.db,{taskId:f.id, action:'check',checkAll:true,evidence:'批量'});
  blocked(f);
  f.claim();
  f.report({itemEvidence:f.proof.map(p=>({...p,detail:'相同结论'}))});
  blocked(f);
  f.claim();
  const result = f.report({autoComplete:true});
  assert.equal(result.autoCompleted,true,result.autoCompleteDeferredReason);
  assert.equal(result.task.status,'done');
  assert.deepEqual(result.task.acceptance.run.items.map(i=>i.detail),f.proof.map(p=>p.detail));
});
test('提交后新增文件和未提交编辑都使旧证据失效', t => {
  const f = fixture(t);
  f.claim(); f.report();
  assert.equal(f.detail().acceptance.verdict,'passed');
  fs.writeFileSync(path.join(f.ws,'read.js'),'const value = 2;');
  blocked(f);
  f.claim(); f.report();
  fs.writeFileSync(path.join(f.ws,'another.js'),'untracked');
  blocked(f);
});
test('缺少配置、删除标签和需求变化不能将严格卡降级放行', t => {
  const f = fixture(t);
  f.claim(); f.report();
  updateTask(f.db,{taskId:f.id,description:'改为双向同步'});
  blocked(f);
  f.claim(); f.report();
  fs.unlinkSync(f.file);
  blocked(f);
});
test('两个协调请求跨领取、部分提交和数据库重开仍独立保留，就绪后须重跑', t => {
  const f = fixture(t);
  f.flag('device',true); f.flag('device',true); f.flag('account',true);
  f.restart();
  f.claim();
  assert.equal(f.detail().acceptance.requests.length,2);
  f.report();
  assert.equal(f.detail().waitingHuman,true);
  blocked(f);
  f.flag('device',false);
  assert.equal(f.detail().waitingHuman,true);
  f.claim(); f.report();
  blocked(f);
  f.flag('account',false);
  assert.equal(f.detail().waitingHuman,false);
  blocked(f);
  f.claim();
  const r = f.report({autoComplete:true});
  assert.equal(r.autoCompleted,true,r.autoCompleteDeferredReason);
  assert.ok(r.task.acceptance.requests.every(i=>i.state==='closed'));
});
test('历史已完成卡重开后旧证据不能复用',t=>{
  const f=fixture(t);
  f.claim(); f.report();
  uiCompleteTask(f.db,{taskId:f.id});
  uiMoveTaskStatus(f.db,{taskId:f.id,toStatus:'review'});
  blocked(f);
});
test('同批次只完结符合要求的卡',t=>{
  const f=fixture(t);
  f.claim(); f.report();
  const other=f.make({title:'未运行门禁'});
  const r=uiBatchOperate(f.db,{taskIds:[other,f.id],operation:'complete_no_merge'});
  assert.deepEqual(r.completedIds,[f.id]);
  assert.equal(r.failed[0].taskId,other);
});
test('失败时不清理 Worktree，不合并分支',t=>{
  const f=fixture(t);
  updateTask(f.db,{taskId:f.id,isolationMode:'worktree'});
  const worktree=f.claim().task.worktreeMap.rootWorktreeDir;
  const head=f.git('rev-parse','HEAD').toString();
  f.report({itemEvidence:[]});
  blocked(f);
  assert.ok(fs.existsSync(worktree));
  assert.equal(f.git('rev-parse','HEAD').toString(),head);
});
test('严格验收拒绝在已验证提交上自动变基，保留两端历史',t=>{
  const f=fixture(t);
  updateTask(f.db,{taskId:f.id,isolationMode:'worktree'});
  const cwd=f.claim().task.worktreeMap.rootWorktreeDir;
  const git=(...args)=>execFileSync('git',args,{cwd,stdio:'pipe'});
  fs.writeFileSync(path.join(cwd,'read.js'),'const value = 4;');
  git('commit','-am','task commit');
  const verified=git('rev-parse','HEAD').toString();
  f.report();
  fs.writeFileSync(path.join(f.ws,'base.js'),'const base = 5;');
  f.git('add','base.js'); f.git('commit','-m','another commit');
  const main=f.git('rev-parse','HEAD').toString();
  assert.throws(()=>uiCompleteTask(f.db,f.args),{code:'ACCEPTANCE_BLOCKED'});
  assert.equal(git('rev-parse','HEAD').toString(),verified);
  assert.equal(f.git('rev-parse','HEAD').toString(),main);
  assert.equal(f.detail().status,'review');
});
test('严格卡正常快进合入，清理 Worktree 后仍可查阅历史证据',t=>{
  const f=fixture(t);
  updateTask(f.db,{taskId:f.id,isolationMode:'worktree'});
  const cwd=f.claim().task.worktreeMap.rootWorktreeDir;
  fs.writeFileSync(path.join(cwd,'read.js'),'const value = 3;');
  execFileSync('git',['commit','-am','verified commit'],{cwd,stdio:'pipe'});
  const result=f.report({autoComplete:true});
  assert.equal(result.autoCompleted,true,result.autoCompleteDeferredReason);
  assert.equal(f.detail().acceptance.verdict,'passed');
  assert.equal(fs.readFileSync(path.join(f.ws,'read.js'),'utf8'),'const value = 3;');
});
test('门禁运行期间修改源码不能放行',t=>{
  const f=fixture(t,{qualityGates:[{id:'read',command:'printf updated >> read.js'}]});
  f.claim(); f.report();
  blocked(f);
});
test('协调请求随备份恢复，报告不能跨库直接复用',t=>{
  const f=fixture(t);
  f.claim(); f.flag('device',true); f.report();
  const backup=exportFullBackup(f.db);
  const {db}=openBoardDb(path.join(f.ws,'..','restore'));
  try {
    importFullBackup(db,backup);
    const task=getTaskDetail(db,f.id);
    assert.equal(task.acceptance.requests[0].key,'device');
    assert.equal(task.waitingHuman,true);
    assert.equal(task.acceptance.verdict,'pending');
    assert.throws(()=>uiCompleteTask(db,f.args),{code:'ACCEPTANCE_BLOCKED'});
  } finally {db.close()}
});
test('仅指定标签启用严格验收，其他任务继续支持批量勾选',t=>{
  const f=fixture(t,{acceptance:{whenTags:['pilot'],requiredGates:['read']}});
  f.claim();
  assert.equal(f.report({itemEvidence:undefined,checkAll:true,autoComplete:true}).autoCompleted,true);
  const other=f.make({tags:['pilot']});
  const args={...f.args,taskId:other};
  assert.equal(claimTask(f.db,args).task.acceptance.strict,true);
  submitExecutionReport(f.db,{...args,summary:'done',verification:'ok',checkAll:true});
  updateTask(f.db,{taskId:other,tags:[]});
  assert.throws(()=>uiCompleteTask(f.db,args),{code:'ACCEPTANCE_BLOCKED'});
});

test('旧版库首次打开保留人工请求，多次打开不重复',t=>{
  const f=fixture(t);
  f.db.exec('DROP TABLE task_acceptance');
  f.db.prepare("UPDATE tasks SET waiting_human=1, waiting_reason='老版本待设备' WHERE id=?").run(f.id);
  f.restart(); f.restart();
  f.claim(); f.report();
  assert.equal(f.detail().acceptance.requests.length,1);
  assert.equal(f.detail().waitingReason,'老版本待设备');
  blocked(f);
});

test('MCP 提醒、就绪、详情渲染和重新提交保持一致',async t=>{
  const f=fixture(t);
  process.env.TASKBOARD_DATA_DIR=path.join(f.ws,'..','db');
  const { handleToolCall, assembleUiHtml }=await import('../scripts/mcp-server.mjs');
  const call=async (name,payload)=>(await handleToolCall(name,payload)).content[0].text;
  const claim=await call('taskboard_claim',f.args);
  assert.match(claim,/严格验收/);
  assert.match(claim,/itemEvidence/);
  const requestKey='device "<A>"';
  await call('taskboard_flag_human',{...f.args,requestKey,waitingForHuman:true,waitingReason:'缺真机'});
  const submit=()=>call('taskboard_submit_report',{...f.args,summary:'已验证',verification:'已运行',itemEvidence:f.proof,autoComplete:true});
  assert.match(await submit(),/待协调/);
  const html=assembleUiHtml();
  const lines=html.slice(html.indexOf('function renderAcceptance('),html.indexOf('function renderDetailModal('));
  const esc=html.slice(html.indexOf('function esc(str)'),html.indexOf('async function copyText'));
  const render=new Function(esc+lines+';return renderAcceptance')();
  const before=render(f.detail());
  assert.match(before,/资源已就绪/);
  assert.match(before,/验证用户 ID/);
  assert.ok(!before.includes('<A>'));
  const ui=JSON.parse(await call('taskboard_ui_action',{action:'coordination_ready',payload:{taskId:f.id,requestKey}}));
  assert.match(render(ui.task),/等待重新提交验证结果/);
  blocked(f);
  await call('taskboard_claim',f.args);
  assert.match(await submit(),/一步完成验收/);
});
