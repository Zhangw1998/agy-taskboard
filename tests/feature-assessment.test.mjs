import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-progress-')));
process.env.TASKBOARD_DATA_DIR = path.join(root, 'db');
const { openBoardDb } = await import('../scripts/lib/db.mjs');
const { createTask, pinWorkspace, savePreferences } = await import('../scripts/lib/state-machine.mjs');
const { assessFeatures, projectInventory } = await import('../scripts/lib/inventory.mjs');
const { listFeatures, saveFeature } = await import('../scripts/lib/features.mjs');
const { handleToolCall, TOOL_DEFINITIONS } = await import('../scripts/mcp-server.mjs');
const { db } = openBoardDb(process.env.TASKBOARD_DATA_DIR);
savePreferences(db, { autoCheckUpdates:false });
test.after(() => { db.close(); fs.rmSync(root, {recursive:true, force:true}); });

const xml = '<testsuite tests="3" failures="1" errors="0" skipped="1"><testcase name="pass"/>' +
  '<testcase name="bad"><failure/></testcase><testcase name="offline"><skipped/></testcase></testsuite>';
function fixture() {
  const workspacePath = fs.mkdtempSync(path.join(root, 'project-'));
  const write = (file, text) => fs.writeFileSync(path.join(workspacePath, file), text);
  write('SPEC.md', '## 功能清单\n1. **订单查询（\x60P1\x60–\x60P3\x60）**\n2. **退款**');
  write('screens.json', JSON.stringify({screens: [1,2,3].map(n => ({id:'order'+n,frame:'P'+n}))}));
  write('Order.ts', 'function query() {}');
  write('Order.test.ts', 'test("Order")');
  write('FakeOrder.ts', 'function fakeQuery() {}');
  write('results.xml', xml);
  write('ui.json', JSON.stringify({screens: [
    {id:'order1',status:'PASS'}, {id:'order2',status:'FAIL'}, {id:'other',status:'PASS'},
  ]}));
  pinWorkspace(db, workspacePath);
  const {id:task} = createTask(db, {workspacePath,title:'退回订单'});
  const { rows } = projectInventory(db,{workspacePath});
  const items = rows.map(r => {
    const {id,version} = saveFeature(db,{workspacePath,sourceRef:r.sourceRef,name:r.name,
      ...(r.name === '订单查询' ? {status:'available',build:'v1',evidence:'已在测试环境查询订单'} :
        {status:'pending',taskIds:[task]})}, 'ui');
    return {id, ifVersion:version, stage:'partial',finding:'缺少失败提示',next:'补充超时处理',
      sources:['Order.ts:1'], reports:['results.xml']};
  });
  assert.equal(items.length, 2);
  const read = () => listFeatures(db,{workspacePath});
  return {write,task,read,input:{workspacePath,items,visualReport:'ui.json'}};
}

test('AI 批量评估按原型编号读结果，保留实际验收、关联和时间', async () => {
  const {read,input} = fixture();
  const before = read();
  assert.ok(TOOL_DEFINITIONS.find(t=>t.name==='taskboard_assess_features'));
  const result = await handleToolCall('taskboard_assess_features',input);
  assert.deepEqual(JSON.parse(result.content[0].text),{assessed:2});
  for (const f of read()) {
    const prev = before.find(b=>b.id===f.id);
    const {assessment,version,...rest} = f;
    assert.equal(version,prev.version+1);
    assert.deepEqual({...rest,version:prev.version,assessment:undefined},prev);
    assert.equal(assessment.outdated,false);
    assert.deepEqual(assessment.tests,{total:3,passed:1,failed:1,skipped:1,older:0});
    if (f.name==='订单查询') {
      assert.equal(f.status,'available');
      assert.deepEqual(assessment.visual,{total:3,passed:1,failed:['order2'],unknown:1});
    } else assert.equal(assessment.visual.total,0);
  }
  assert.throws(()=>assessFeatures(db,input),{code:'FEATURE_CONFLICT'});
});

test('拒绝冒充验收、跨项目引用、用测试或模拟代码代替实现、重复和错误版本，整批不写', () => {
  const {input,read,write} = fixture();
  const before = read();
  fs.symlinkSync(path.join(input.workspacePath,'Order.ts'),path.join(input.workspacePath,'link.ts'));
  for (const change of [{status:'available'},{stage:'done'},{stage:'connected',sources:['SPEC.md']},
    {sources:['FakeOrder.ts']},{sources:['Order.test.ts']},{sources:['Order.ts:99']},{sources:['link.ts']},
    {sources:['../Order.ts']},{sources:['/Order.ts']},{sources:['missing.ts']},{reports:['results.xml','results.xml']},
    {ifVersion:0},{id:input.items[0].id},{id:fixture().input.items[0].id}]) {
    assert.throws(()=>assessFeatures(db,{...input,items:[input.items[0],{...input.items[1],...change}]}));
  }
  write('results.xml',xml.replace('tests="3"','tests="4"'));
  assert.throws(()=>assessFeatures(db,input),{code:'INVALID_ASSESSMENT'});
  write('results.xml',xml);
  write('ui.json','{"screens":[{"id":"a"},{"id":"a"}]}');
  assert.throws(()=>assessFeatures(db,input),{code:'INVALID_ASSESSMENT'});
  assert.deepEqual(read(),before);
});

test('早于实现的报告不计通过，任务或文件变化提示重新评估，不影响人工验收', () => {
  const {input,read,write,task} = fixture();
  for (const file of ['results.xml','ui.json']) fs.utimesSync(path.join(input.workspacePath,file),1,1);
  assessFeatures(db,input);
  const result = read().find(f=>f.name==='订单查询').assessment;
  assert.deepEqual(result.tests,{total:0,passed:0,failed:0,skipped:0,older:3});
  assert.deepEqual(result.visual,{total:3,passed:0,failed:[],unknown:3});
  db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(task);
  assert.deepEqual(read().filter(f=>f.assessment.outdated).map(f=>f.name),['退款']);
  write('Order.ts','function query(changed) {}');
  assert.ok(read().every(f=>f.assessment.outdated));
  fs.unlinkSync(path.join(input.workspacePath,'results.xml'));
  assert.equal(read().find(f=>f.name==='订单查询').status,'available');
});

test('依据不足允许留空，不能以测试通过数猜测功能已实现', () => {
  const {input,read} = fixture();
  assessFeatures(db,{...input,items:input.items.map(i=>({...i,stage:'unknown',sources:[],reports:[]}))});
  assert.ok(read().every(f=>f.assessment.stage==='unknown' && !f.assessment.tests.total));
});

test('同一批用例重排、计时改变和无关画面更新不影响判断，同通过数的失败项互换会被识别', async () => {
  const {input,read,write}=fixture();
  assessFeatures(db,input);
  const {overviewDigest}=await import('../scripts/lib/progress.mjs');
  const {digest}=overviewDigest(db);
  const reorder=xml.replace('<testcase name="pass"/>','').replace('</testsuite>','<testcase time="2" name="pass"/></testsuite>');
  write('results.xml',reorder);
  write('ui.json',JSON.stringify({screens:[{id:'order1',status:'PASS'},{id:'order2',status:'FAIL'},{id:'extra',status:'FAIL'}]}));
  assert.notEqual(overviewDigest(db).digest,digest);
  assert.ok(read().every(f=>!f.assessment.changes.length));
  write('results.xml',xml.replace('name="bad"','name="swap"').replace('name="pass"','name="bad"').replace('name="swap"','name="pass"'));
  const call=await handleToolCall('taskboard_progress_changes',{workspacePath:input.workspacePath});
  const data=JSON.parse(call.content[0].text);
  assert.equal(data.changed.length,2);
  for(const item of data.changed) {
    assert.equal(item.changes[0].kind,'tests');
    assert.match(item.changes[0].detail,/pass 通过 → 失败/);
    assert.deepEqual(item.tests,item.before.tests);
    assert.equal(item.needsReview,false);
  }
  write('results.xml',xml.replace('failures="1"','failures="0"').replace('<failure/>',''));
  assert.equal(read()[0].assessment.tests.passed,2);
  write('results.xml','broken');
  assert.ok(read().every(f=>!f.assessment.tests.total && f.assessment.changes.some(c=>c.kind==='tests')));
});

test('共享文档按功能段落、原型按画面编号判断，触碰源码时间不改变结论',()=>{
  const {input,read,write}=fixture();
  assessFeatures(db,input);
  fs.utimesSync(path.join(input.workspacePath,'Order.ts'),new Date(),new Date());
  assert.ok(read().every(f=>!f.assessment.changes.length));
  const doc=fs.readFileSync(path.join(input.workspacePath,'SPEC.md'),'utf8');
  write('SPEC.md',doc+'\n   - 新增退款限制');
  assert.deepEqual(read().filter(f=>f.assessment.outdated).map(f=>f.name),['退款']);
  write('SPEC.md',doc);
  const manifest=JSON.parse(fs.readFileSync(path.join(input.workspacePath,'screens.json')));
  manifest.screens[1].name='修改第二张画面';
  write('screens.json',JSON.stringify(manifest));
  const changed=read().filter(f=>f.assessment.outdated);
  assert.equal(changed.length,1);
  assert.equal(changed[0].name,'订单查询');
  assert.equal(changed[0].assessment.changes[0].kind,'prototype');
  assert.equal(changed[0].assessment.visual.unknown,3);
  delete manifest.screens[1].name;
  write('screens.json',JSON.stringify(manifest));
  write('ui.json',JSON.stringify({screens:[{id:'order1',status:'FAIL'},{id:'order2',status:'PASS'}]}));
  assert.deepEqual(read().find(f=>f.name==='订单查询').assessment.visual.failed,['order1']);
});

test('无关提交不会让所有功能失效。文件内容修改、任务状态变化及重新评估均给出前后差异',async()=>{
  const {input,read,write,task}=fixture();
  const {execFileSync}=await import('node:child_process');
  const git=(...args)=>execFileSync('git',args,{cwd:input.workspacePath,stdio:'ignore'});
  git('init');
  git('-c','user.name=Test','-c','user.email=demo@example.org','commit','--allow-empty','-m','base');
  assessFeatures(db,input);
  git('-c','user.name=Test','-c','user.email=demo@example.org','commit','--allow-empty','-m','other');
  assert.ok(read().every(f=>!f.assessment.changes.length));
  db.prepare("UPDATE tasks SET status='review',version=version+1 WHERE id=?").run(task);
  const refund=read().find(f=>f.name==='退款');
  assert.equal(refund.assessment.changes[0].from,'pending');
  assert.equal(refund.assessment.changes[0].to,'review');
  const file=path.join(input.workspacePath,'Order.ts'),time=fs.statSync(file).mtime;
  write('Order.ts','function other() {}');
  fs.utimesSync(file,time,time);
  assert.ok(read().every(f=>f.assessment.changes.some(c=>c.kind==='code')));
  const item=input.items.find(i=>i.id===refund.id);
  assessFeatures(db,{...input,items:[{...item,ifVersion:refund.version,stage:'connected',finding:'已有实现'}]});
  const updated=read().find(f=>f.id===refund.id);
  assert.equal(updated.assessment.previous.stage,'partial');
  assert.ok(updated.assessment.previous.changes.some(c=>c.kind==='task'&&c.to==='review'));
  assert.ok(updated.assessment.previous.changes.some(c=>c.kind==='code'));
  assert.equal(updated.assessment.stage,'connected');
  assert.equal(updated.assessment.changes.length,0);
  assert.equal(updated.status,'pending');
  assert.equal(updated.updatedAt,refund.updatedAt);
  assessFeatures(db,{...input,items:[{...item,ifVersion:updated.version,stage:'connected',finding:'已有实现'}]});
  assert.deepEqual(read().find(f=>f.id===refund.id).assessment.previous,updated.assessment.previous);
});

test('兼容只有文件时间的旧版记录，不把相同计数说成逐用例一致',()=>{
  const {input,read,write}=fixture();
  assessFeatures(db,input);
  for(const item of input.items) {
    const prev=JSON.parse(db.prepare('SELECT data FROM feature_records WHERE id=?').get(item.id).data);
    delete prev.assessment.signatures;
    delete prev.assessment.results;
    prev.assessment.inputs=prev.assessment.inputs.map(i=>i.slice(0,2));
    db.prepare('UPDATE feature_records SET data=? WHERE id=?').run(JSON.stringify(prev),item.id);
  }
  write('results.xml',xml.replace('pass','changed'));
  assert.ok(read().every(f=>!f.assessment.outdated&&f.assessment.changes.some(c=>c.kind==='baseline')));
});

test('测试实现或原型图片修改可独立发现，旧报告不冒充新结果',()=>{
  const {input,read,write}=fixture();
  write('OrderTest.ts','test("refund")');
  write('results.xml',xml.replace('<testsuite ','<testsuite name="x.OrderTest" '));
  write('screens.json',JSON.stringify({screens:[{id:'order1',frame:'P1',proto_image:'before.png'}]}));
  write('before.png','v1');
  assessFeatures(db,input);
  assert.ok(read().every(f=>!f.assessment.changes.length));
  write('OrderTest.ts','test("updated assertion")');
  fs.utimesSync(path.join(input.workspacePath,'OrderTest.ts'),Date.now()/1000+2,Date.now()/1000+2);
  assert.ok(read().every(f=>f.assessment.tests.older===3 && !f.assessment.outdated));
  write('before.png','v2');
  assert.deepEqual(read().filter(f=>f.assessment.outdated).map(f=>f.name),['订单查询']);
});

test('关联的源码已删除时，不再显示之前通过的测试或画面',()=>{
  const {input,read}=fixture();
  assessFeatures(db,input);
  fs.unlinkSync(path.join(input.workspacePath,'Order.ts'));
  const a=read().find(f=>f.name==='订单查询').assessment;
  assert.equal(a.outdated,true);
  assert.equal(a.tests.passed,0);
  assert.equal(a.visual.unknown,3);
  assert.ok(a.changes.some(c=>c.kind==='tests'&&c.detail.includes('无法读取')));
});
