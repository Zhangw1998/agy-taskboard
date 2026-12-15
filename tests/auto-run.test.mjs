import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'board-automatic-')));
process.env.TASKBOARD_DATA_DIR=path.join(root,'mcp');
const {openBoardDb}=await import('../scripts/lib/db.mjs');
const {createTask,claimTask,flagHumanOrComment,getTaskDetail,submitPlan,submitExecutionReport,savePreferences,
  pinWorkspace,enqueueTaskDispatch}=await import('../scripts/lib/state-machine.mjs');
const {projectWorkPlan}=await import('../scripts/lib/inventory.mjs');
const {readRun,saveRun,claimWindow}=await import('../scripts/lib/auto-state.mjs');
const {claimAutoTask,processAutoRuns,startAutoRun,stopAutoRun}=await import('../scripts/lib/auto-run.mjs');
const {overviewDigest}=await import('../scripts/lib/progress.mjs');
const {handleToolCall,TOOL_DEFINITIONS}=await import('../scripts/mcp-server.mjs');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));

function setup(t,shared=false) {
  const dir=fs.mkdtempSync(path.join(root,'test-'));
  const ws=path.join(dir,'work');
  fs.mkdirSync(ws);
  const data=shared?process.env.TASKBOARD_DATA_DIR:path.join(dir,'data');
  const {db}=openBoardDb(data);
  t.after(()=>db.close());
  pinWorkspace(db,ws);
  savePreferences(db,{autoCheckUpdates:false,enableAutoCodeReview:false,enableDependencies:true,agentCompletePolicy:'auto_on_pass'});
  const heartbeat=(patch={})=>db.prepare("INSERT OR REPLACE INTO board_settings VALUES('dispatcher_heartbeat',?,?)")
    .run(JSON.stringify({automaticRuns:true,agentApiAvailable:true,updatedAt:Date.now(),...patch}),Date.now());
  heartbeat();
  const scope={workspacePath:ws};
  const add=(title,extra={})=>createTask(db,{...scope,title,track:'fast',isolationMode:'direct',checklist:['逐项检查'],...extra}).id;
  const plan=()=>projectWorkPlan(db,scope);
  const select=ids=>plan().items.filter(i=>ids.includes(i.taskId)).map(({taskId,version,kind,localChanges})=>({taskId,version,kind,localChanges}));
  const start=(...ids)=>startAutoRun(db,{...scope,selection:select(ids)});
  const run=()=>readRun(db,ws);
  const args=id=>({...scope,runId:run().id,taskId:id,conversationId:'test-'+id});
  const claim=id=>claimAutoTask(db,args(id));
  const jobs=[];
  const tick=()=>processAutoRuns(db,async job=>{jobs.push(job)});
  const detail=id=>getTaskDetail(db,id);
  return {dir,data,ws,scope,db,add,plan,heartbeat,start,select,run,args,claim,jobs,tick,detail};
}

test('打开和刷新只预览。旧后台、离线、无执行工具、空选择和跨项目均不能启动',async t=>{
  const f=setup(t);
  const id=f.add('任务');
  f.plan();await f.tick();
  assert.equal(f.run(),null);
  assert.deepEqual(f.jobs,[]);
  for(const fail of [{automaticRuns:false},{updatedAt:1},{agentApiAvailable:false}]) {
    f.heartbeat(fail);
    assert.throws(()=>f.start(id),{code:'AUTO_RUN'});
  }
  f.heartbeat();
  assert.throws(()=>f.start(),{code:'AUTO_RUN'});
  const ids=f.select([id]);
  assert.throws(()=>startAutoRun(f.db,{...f.scope,selection:[...ids,...ids]}),{code:'AUTO_RUN'});
  assert.throws(()=>startAutoRun(f.db,{...f.scope,selection:[{...ids[0],version:0}]}),{code:'AUTO_RUN'});
  const ws=fs.mkdtempSync(path.join(f.dir,'other-'));
  pinWorkspace(f.db,ws);
  assert.throws(()=>startAutoRun(f.db,{workspacePath:ws,selection:ids}),{code:'AUTO_RUN'});
  assert.equal(f.run(),null);
});

test('不领取有依赖、需要协调、已派发、已有执行者、定时或普通待验收任务',t=>{
  const f=setup(t);
  const first=f.add('独立');
  const held=f.add('已领取'),blocked=f.add('有前置',{blockedBy:[first]}),sent=f.add('已派发');
  const scheduled=f.add('定时'),review=f.add('待核对'),waiting=f.add('需后端');
  f.db.prepare("UPDATE tasks SET cron_expr='* * * * *' WHERE id=?").run(scheduled);
  f.db.prepare("UPDATE tasks SET status='review' WHERE id=?").run(review);
  claimTask(f.db,{taskId:held,conversationId:'other'});
  enqueueTaskDispatch(f.db,sent);
  flagHumanOrComment(f.db,{taskId:waiting,waitingForHuman:true,waitingReason:'接口未就绪'});
  assert.deepEqual(f.plan().items.filter(i=>i.automatic).map(i=>i.taskId),[first]);
  for (const id of [held,blocked,sent,scheduled,review,waiting]) assert.throws(()=>f.start(id),{code:'AUTO_RUN'});
});

test('按建议顺序串行领取，两次轮询和重复请求不重复执行，新增任务不进入本轮',async t=>{
  const f=setup(t);
  const second=f.add('准备方案',{track:'slow'});
  const first=f.add('开发',{priority:'urgent'});
  const before=overviewDigest(f.db).digest;
  const run=f.start(second,first);
  assert.notEqual(overviewDigest(f.db).digest,before);
  f.add('未选择的紧急任务',{priority:'urgent'});
  assert.throws(()=>f.start(second),{code:'AUTO_RUN'});
  const other=openBoardDb(f.data).db;
  t.after(()=>other.close());
  await Promise.all([f.tick(),processAutoRuns(other,async j=>{f.jobs.push(j)})]);
  assert.equal(f.jobs.length,1);
  assert.equal(f.jobs[0].task_id,first);
  assert.match(f.jobs[0].prompt,/taskboard_auto_claim/);
  assert.equal(f.detail(first).status,'pending');
  assert.throws(()=>f.claim(second),{code:'AUTO_RUN'});
  assert.throws(()=>claimTask(f.db,{taskId:first}),{code:'AUTO_BUSY'});
  assert.throws(()=>enqueueTaskDispatch(f.db,first),{code:'AUTO_BUSY'});
  assert.equal(f.claim(first).mode,'coding_execution');
  assert.throws(()=>f.claim(first),{code:'AUTO_RUN'});
  await f.tick();
  assert.equal(f.jobs.length,1);
  submitExecutionReport(f.db,{...f.args(first),summary:'实现',verification:'尚缺逐项证据',autoComplete:true});
  await f.tick();
  assert.equal(f.run().steps[0].state,'review');
  assert.equal(f.detail(first).status,'review');
  assert.equal(f.jobs[1].task_id,second);
  assert.equal(f.claim(second).mode,'planning_only');
  assert.throws(()=>submitExecutionReport(f.db,{...f.args(second),summary:'实现',verification:'运行'}),{code:'PLAN_NOT_APPROVED'});
  submitPlan(f.db,{...f.args(second),planMarkdown:'先说明涉及文件和技术方案，确认需求后应补齐单元测试与失败路径。'});
  await f.tick();
  assert.equal(f.run().id,run.id);
  assert.equal(f.run().state,'finished');
  assert.deepEqual(f.run().steps.map(s=>s.state),['review','plan']);
  assert.equal(f.detail(second).planApproved,false);
  assert.equal(f.jobs.length,2);
});

test('技术选型立即转交用户，继续独立任务，用户标记就绪后新一轮只能复验',async t=>{
  const f=setup(t);
  const id=f.add('选型',{priority:'urgent'}),other=f.add('独立');
  f.start(id,other);
  await f.tick();
  const claim=f.claim(id);
  flagHumanOrComment(f.db,{...f.args(id),requestType:'decision',requestKey:'api',waitingForHuman:true,waitingReason:'请确认协议版本'});
  assert.equal(f.run().steps[0].state,'waiting');
  assert.equal(f.detail(id).status,'pending');
  assert.equal(f.db.prepare('SELECT state FROM executions WHERE id=?').get(claim.executionId).state,'canceled');
  assert.equal(f.plan().items.find(i=>i.taskId===id).kind,'decide');
  await f.tick();
  assert.equal(f.jobs[1].task_id,other);
  stopAutoRun(f.db,f.args(other));
  assert.throws(()=>f.claim(other),{code:'AUTO_RUN'});
  flagHumanOrComment(f.db,{taskId:id,requestKey:'api',waitingForHuman:false});
  assert.equal(f.start(id).steps[0].kind,'verify');
  await f.tick();
  assert.match(f.jobs.at(-1).prompt,/仅验证/);
  assert.equal(f.claim(id).automaticKind,'verify');
  assert.equal(f.detail(id).status,'in_progress');
});

test('启动后与领取前两次重查任务，变更后跳过，旧轮次不能领取或停止新轮次',async t=>{
  const f=setup(t);
  const id=f.add('任务');
  const change=()=>f.db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(id);
  f.start(id);
  const old=f.args(id);
  change();await f.tick();
  assert.equal(f.jobs.length,0);
  assert.equal(f.run().steps[0].state,'skipped');
  f.start(id);
  await f.tick();
  assert.throws(()=>claimAutoTask(f.db,old),{code:'AUTO_RUN'});
  assert.throws(()=>stopAutoRun(f.db,old),{code:'AUTO_RUN'});
  change();
  assert.throws(()=>f.claim(id),{code:'AUTO_RUN'});
  await f.tick();
  assert.equal(f.run().steps[0].state,'skipped');
  assert.equal(f.detail(id).status,'pending');
});

test('停止不丢弃当前执行，不再领取后续任务，派发异常和超时不反复启动',async t=>{
  const f=setup(t);
  const id=f.add('任务',{priority:'urgent'}),other=f.add('第二项');
  f.start(id,other); await f.tick(); f.claim(id);
  stopAutoRun(f.db,f.args(id));
  assert.equal(f.detail(id).status,'in_progress');
  submitExecutionReport(f.db,{...f.args(id),summary:'当前结果',verification:'检查已运行'});
  await f.tick();
  assert.equal(f.jobs.length,1);
  assert.deepEqual(f.run().steps.map(s=>s.state),['review','stopped']);
  f.start(other);
  await processAutoRuns(f.db,async()=>{throw new Error('no service')});
  assert.equal(f.run().state,'interrupted');
  await f.tick();
  assert.equal(f.jobs.length,1);
  f.start(other);await f.tick();
  const run=f.run();
  run.steps[0].updatedAt-=claimWindow;
  saveRun(f.db,run);
  assert.throws(()=>f.claim(other),{code:'AUTO_RUN'});
  await f.tick();
  assert.equal(f.run().state,'interrupted');
  assert.equal(f.jobs.length,2);
});

test('通过真实项目检查和逐项证据后才按原策略完成，失败结果仍然待验收',async t=>{
  const f=setup(t);
  const git=(...args)=>execFileSync('git',args,{cwd:f.ws,stdio:'pipe'});
  git('init','-b','main');
  fs.writeFileSync(path.join(f.ws,'verify.js'),"process.exit(require('fs').readFileSync('answer.txt','utf8')==='42'?0:1)");
  fs.writeFileSync(path.join(f.ws,'answer.txt'),'41');
  fs.writeFileSync(path.join(f.ws,'.taskboard.json'),JSON.stringify({acceptance:{requiredGates:['answer']},
    qualityGates:[{id:'answer',command:'node verify.js'}]}));
  git('add','.');git('-c','user.name=Test','-c','user.email=t@example.org','commit','-m','fixture');
  const id=f.add('计算');
  const submit=()=>submitExecutionReport(f.db,{...f.args(id),summary:'执行计算',verification:'node verify.js',autoComplete:true,
    itemEvidence:[{itemId:'chk-1',gateId:'answer',detail:'独立检查结果为 42'}]});
  f.start(id);await f.tick();f.claim(id);submit();await f.tick();
  assert.equal(f.run().steps[0].state,'review');
  assert.equal(f.detail(id).status,'review');
  flagHumanOrComment(f.db,{taskId:id,requestKey:'data',waitingForHuman:true,waitingReason:'请提供正确输入'});
  fs.writeFileSync(path.join(f.ws,'answer.txt'),'42');
  flagHumanOrComment(f.db,{taskId:id,requestKey:'data',waitingForHuman:false});
  f.start(id);await f.tick();f.claim(id);submit();await f.tick();
  assert.equal(f.run().steps[0].state,'done');
  assert.equal(f.detail(id).status,'done');
});


test('本轮选定后又发生人工派发，即使派发已返回也不重复拉起',async t=>{
  const f=setup(t);
  const id=f.add('手动启动');
  f.start(id);
  const {queueId}=enqueueTaskDispatch(f.db,id);
  f.db.prepare("UPDATE dispatch_queue SET status='done' WHERE id=?").run(queueId);
  await f.tick();
  assert.equal(f.run().steps[0].state,'skipped');
  assert.equal(f.jobs.length,0);
});

test('后台进程与 MCP 串行交接。从界面启动，模拟会话调用，协调后继续，等待方案确认',async t=>{
  const f=setup(t,true);
  const api=path.join(f.dir,'demo-agent');
  const out=path.join(f.dir,'launched');
  fs.writeFileSync(api,'#!/usr/bin/env node\nrequire("fs").appendFileSync(process.env.DISPATCH_LOG,JSON.stringify([process.cwd(),...process.argv.slice(2)])+"\\n")\n',{mode:0o700});
  const child=spawn(process.execPath,[fileURLToPath(new URL('../scripts/sidecar-dispatcher.mjs',import.meta.url))],{
    cwd:f.ws,env:{...process.env,AGENTAPI_BIN:api,DISPATCH_LOG:out,TASKBOARD_POLL_MS:'100',TASKBOARD_DATA_DIR:f.data},stdio:['ignore','ignore','pipe']});
  let stderr='';
  child.stderr.on('data',b=>{stderr+=b});
  t.after(async()=>{if (child.exitCode===null && !child.signalCode) await new Promise(resolve=>{child.once('exit',resolve);child.kill('SIGTERM')})});
  const launched=()=>fs.existsSync(out)?fs.readFileSync(out,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[];
  const waitFor=async predicate=>{
    for(let i=0;i<120;i++){
      if(predicate())return;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.fail('未观察到预期进展 '+stderr.slice(-500)+' '+JSON.stringify(f.run()));
  };
  await waitFor(()=>JSON.parse(f.db.prepare("SELECT value_json FROM board_settings WHERE key='dispatcher_heartbeat'").get().value_json).pid===child.pid);
  const call=async(name,args)=>(await handleToolCall(name,args)).content[0].text;
  const first=f.add('接口确认',{priority:'urgent'}),second=f.add('保存方案',{track:'slow'});
  const start=JSON.parse(await call('taskboard_ui_action',{action:'auto_run_start',payload:{...f.scope,selection:f.select([first,second])}}));
  assert.ok(TOOL_DEFINITIONS.find(d=>d.name==='taskboard_auto_claim'));
  const receive=async(index,id)=>{
    await waitFor(()=>launched().length>index);
    const [cwd,action,title,separator,prompt]=launched()[index];
    assert.equal(fs.realpathSync(cwd),f.ws);
    assert.equal(action,'new-conversation');
    assert.equal(separator,'--');
    assert.ok(title.includes(id));
    const args=JSON.parse(prompt.split('\n')[0].match(/(\{.*\})。$/)[1]);
    assert.deepEqual(args,{...f.scope,taskId:id,runId:start.id});
    return call('taskboard_auto_claim',{...args,conversationId:'demo-'+id});
  };
  assert.match(await receive(0,first),/按授权范围开发/);
  await call('taskboard_flag_human',{taskId:first,waitingForHuman:true,waitingReason:'需要接口示例',requestKey:'api',requestType:'resource'});
  assert.match(await receive(1,second),/仅提交方案/);
  await call('taskboard_submit_plan',{taskId:second,planMarkdown:'先确认任务范围，修改订单页，使用单元测试和集成测试验证订单。'});
  await waitFor(()=>f.run().state==='finished');
  const result=JSON.parse(await call('taskboard_work_plan',f.scope));
  assert.deepEqual(result.automatic.run.steps.map(s=>s.state),['waiting','plan']);
  assert.equal(launched().length,2);
  assert.equal(f.detail(first).waitingHuman,true);
  assert.equal(f.detail(second).status,'review');
});

test('用户在原任务写下具体选择后，新一轮可继续开发，答复不会触发派发、批准方案或通过验收',async t=>{
  const f=setup(t,true);
  const call=async(name,args)=>(await handleToolCall(name,args)).content[0].text;
  const id=f.add('存储方案');
  f.start(id);await f.tick();f.claim(id);
  flagHumanOrComment(f.db,{taskId:id,requestType:'decision',requestKey:'storage',waitingForHuman:true,waitingReason:'是否使用本地缓存'});
  await f.tick();
  const payload={taskId:id,requestKey:'storage',ifVersion:f.detail(id).version};
  const answer=decisionText=>call('taskboard_ui_action',{action:'coordination_ready',payload:{...payload,decisionText}});
  await assert.rejects(answer('  '),{code:'INVALID_INPUT'});
  const response=JSON.parse(await answer('仅缓存公开资料，退出时清除'));
  assert.equal(response.task.planApproved,false);
  assert.equal(response.task.status,'pending');
  assert.equal(response.task.acceptance.requests[0].answer,'仅缓存公开资料，退出时清除');
  assert.ok(response.task.comments.at(-1).body.includes('退出时清除'));
  await f.tick();
  assert.equal(f.jobs.length,1);
  const next=f.plan().items.find(i=>i.taskId===id);
  assert.equal(next.kind,'develop');
  f.start(id);await f.tick();
  assert.match(await call('taskboard_auto_claim',f.args(id)),/答复 · 仅缓存公开资料，退出时清除/);
});
