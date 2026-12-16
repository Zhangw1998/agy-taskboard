import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-redesign-')));
process.env.TASKBOARD_DATA_DIR = path.join(root, 'mcp-data');

const { DEFAULT_PREFERENCES, openBoardDb, withTransaction } = await import('../scripts/lib/db.mjs');
const { createProjectConversationViaApi, hasConversationServiceEnv } = await import('../scripts/lib/conversation-api.mjs');
const { normalizeModelSelection, resolveAgentApiModelArg } = await import('../scripts/lib/model-utils.mjs');
const {
  DEFAULT_DISPATCH_PROMPT_TEMPLATES,
  buildTaskDispatchPrompt,
  claimTask,
  createTask,
  enqueueCodeReviewDispatch,
  enqueueTaskDispatch,
  getPreferences,
  pinWorkspace,
  savePreferences,
  submitExecutionReport,
} = await import('../scripts/lib/state-machine.mjs');
const { buildAgentApiArgs, buildConversationTitle } = await import('../scripts/sidecar-dispatcher.mjs');
const { buildPolicyOverrideMatrix, getRuntimeHealth, inspectProjectConfig, saveProjectConfig } =
  await import('../scripts/lib/config-service.mjs');
const { composeAppHtml } = await import('../scripts/build-ui.mjs');
const { assembleUiHtml, handleToolCall } = await import('../scripts/mcp-server.mjs');

test.after(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {}
});

test('1. 默认打开视图恢复为清爽看板 (kanban)，且 savePreferences 支持 branchPrefix 自定义分支前缀净化', () => {
  assert.equal(DEFAULT_PREFERENCES.defaultLayout, 'kanban');
  const dbDir = fs.mkdtempSync(path.join(root, 'prefs-'));
  const { db } = openBoardDb(dbDir);
  try {
    const saved = savePreferences(db, {
      branchPreset: 'prefix/slug-id',
      branchPrefix: '  hotfix/auth@#  ',
    });
    assert.equal(saved.branchPreset, 'prefix/slug-id');
    assert.equal(saved.branchPrefix, 'hotfix-auth');
    assert.equal(getPreferences(db).branchPrefix, 'hotfix-auth');
  } finally {
    db.close();
  }
});

test('2. config-service 支持可视化读写 .taskboard.json、计算全局/项目覆盖矩阵与一键清除项目覆盖', async () => {
  const ws = fs.mkdtempSync(path.join(root, 'proj-cfg-'));
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# Project Rules\n- Run npm test\n', 'utf8');

  const callUi = async (action, payload = {}) => {
    const res = await handleToolCall('taskboard_ui_action', { action, payload });
    assert.ok(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };

  await callUi('pin_workspace', { workspacePath: ws });

  const initial = (await callUi('get_project_config', { workspacePath: ws })).projectConfigInfo;
  assert.equal(initial.exists, false);
  assert.equal(initial.hasAgentsMd, true);
  assert.deepEqual(initial.overrideMatrix.overriddenKeys, []);

  const saved = (
    await callUi('save_project_config', {
      workspacePath: ws,
      defaultIsolation: 'direct',
      defaultTrack: 'slow',
      allowAgentMergeWorktree: true,
      uiVerificationPrompt: 'npx playwright test',
      qualityGates: [
        { id: 'unit', name: '单元测试', command: 'node --test', timeoutSec: 90, required: true, whenTags: ['业务逻辑'] },
      ],
      diffRisk: { maxFiles: 8, maxChangedLines: 300 },
    })
  ).projectConfigInfo;

  assert.equal(saved.exists, true);
  assert.equal(saved.config.defaultIsolation, 'direct');
  assert.equal(saved.config.defaultTrack, 'slow');
  assert.equal(saved.config.allowAgentMergeWorktree, true);
  assert.equal(saved.config.qualityGates.length, 1);
  assert.equal(saved.config.qualityGates[0].id, 'unit');
  assert.ok(saved.overrideMatrix.overriddenKeys.includes('defaultIsolation'));
  assert.ok(saved.overrideMatrix.overriddenKeys.includes('defaultTrack'));
  assert.ok(saved.overrideMatrix.overriddenKeys.includes('allowAgentMergeWorktree'));
  assert.ok(saved.overrideMatrix.overriddenKeys.includes('uiVerificationPrompt'));

  const reset = (await callUi('save_project_config', { workspacePath: ws, resetAll: true })).projectConfigInfo;
  assert.equal(reset.exists, false);
  assert.equal(fs.existsSync(path.join(ws, '.taskboard.json')), false);
});

test('3. get_runtime_health 返回数据库驱动、Sidecar 心跳与派发队列健康度', async () => {
  const res = await handleToolCall('taskboard_ui_action', { action: 'get_runtime_health', payload: {} });
  assert.ok(!res.isError);
  const { runtimeHealth } = JSON.parse(res.content[0].text);
  assert.ok(runtimeHealth.sqliteEngine === 'node:sqlite' || runtimeHealth.sqliteEngine === 'sqlite3-cli');
  assert.equal(typeof runtimeHealth.agentApi.available, 'boolean');
  assert.equal(typeof runtimeHealth.queue.pending, 'number');
});

test('4. 模块化 UI 产物与 scripts/ui/app.html 严格同步，且包含四分页设置、筛选浮层与独立模板标签库', () => {
  const built = composeAppHtml();
  const disk = fs.readFileSync(new URL('../scripts/ui/app.html', import.meta.url), 'utf8');
  assert.equal(disk, built, 'scripts/ui/app.html must match modular scripts/build-ui.mjs output');

  const assembled = assembleUiHtml();
  assert.ok(assembled.includes('--ag-accent:'), 'CSS must define --ag-accent token');
  assert.ok(assembled.includes('data-tab="general"'), 'Settings must include general tab');
  assert.ok(assembled.includes('data-tab="execution"'), 'Settings must include execution tab');
  assert.ok(assembled.includes('data-tab="automation"'), 'Settings must include automation tab');
  assert.ok(assembled.includes('data-tab="project"'), 'Settings must include project tab');
  assert.ok(assembled.includes('id="filterPopover"'), 'Topbar must include collapsible filter popover');
  assert.ok(assembled.includes('id="catalogModal"'), 'App must include standalone Template & Tag Studio modal');
  assert.ok(assembled.includes('id="prefBranchPrefixInput"'), 'Execution settings must expose branchPrefix input');
});

test('配置损坏、编辑期间变化或验收引用失效时原文件保持不变', t=>{
  const {db}=openBoardDb(fs.mkdtempSync(path.join(root,'preserve-')));
  t.after(()=>db.close());
  const workspacePath=fs.mkdtempSync(path.join(root,'project-'));
  const file=path.join(workspacePath,'.taskboard.json');
  for (const bad of ['{"acceptance":', '[]', 'null']) {
    fs.writeFileSync(file,bad);
    assert.throws(()=>saveProjectConfig(db,{workspacePath,defaultTrack:'fast'}),{code:'INVALID_PROJECT_CONFIG'});
    assert.equal(fs.readFileSync(file,'utf8'),bad);
  }
  const original=JSON.stringify({qualityGates:[{id:'unit',command:'npm test',cwd:'client',extra:42}],acceptance:{requiredGates:['unit']}});
  fs.writeFileSync(file,original);
  const {revision}=inspectProjectConfig(db,workspacePath);
  assert.ok(revision);
  assert.throws(()=>saveProjectConfig(db,{workspacePath,qualityGates:[]}),{code:'INVALID_PROJECT_CONFIG'});
  assert.equal(fs.readFileSync(file,'utf8'),original);
  fs.writeFileSync(file,original+'\n');
  for(const resetAll of [false,true]) assert.throws(()=>saveProjectConfig(db,{workspacePath,revision,resetAll}),{code:'CONFIG_CHANGED'});
  assert.equal(fs.readFileSync(file,'utf8'),original+'\n');
  saveProjectConfig(db,{workspacePath,qualityGates:[{id:'unit',command:'npm run unit'}]});
  const [gate]=JSON.parse(fs.readFileSync(file,'utf8')).qualityGates;
  assert.equal(gate.cwd,'client');
  assert.equal(gate.extra,42);
});

test('全局与项目策略交叉组合下，设置页与执行侧使用相同的审批和合并规则', async t=>{
  const {getAgentPolicy}=await import('../scripts/lib/state-machine.mjs');
  const {db}=openBoardDb(fs.mkdtempSync(path.join(root,'matrix-')));
  t.after(()=>db.close());
  const workspacePath=fs.mkdtempSync(path.join(root,'workspace-'));
  const modes=['auto_on_pass','chat_confirmed','ui_only'];
  for (const global of modes) for (const merge of [false,true]) {
    savePreferences(db,{agentCompletePolicy:global,allowAgentMergeWorktree:merge});
    for (const local of [...modes,'']) for (const override of [true,false,null]) {
      const info=saveProjectConfig(db,{workspacePath,agentCompletePolicy:local,allowAgentMergeWorktree:override});
      const rules=getAgentPolicy(db,workspacePath);
      assert.equal(rules.agentCompletePolicy,local||global);
      assert.equal(rules.allowAgentMergeWorktree,override??merge);
      for (const [k,v] of Object.entries(rules)) assert.equal(info.overrideMatrix.fields[k].effectiveValue,v);
    }
  }
  fs.writeFileSync(path.join(workspacePath,'.taskboard.json'),'{');
  assert.deepEqual(getAgentPolicy(db,workspacePath),{agentCompletePolicy:'ui_only',allowAgentMergeWorktree:false});
});

test('项目门禁在指定目录执行，目录缺失时报告失败且不在根目录执行',async ()=>{
  const {runProjectQualityGates}=await import('../scripts/lib/project-config.mjs');
  const ws=fs.mkdtempSync(path.join(root,'gate-'));
  fs.mkdirSync(path.join(ws,'client'));
  const result=runProjectQualityGates({qualityGates:[
    {id:'ok',name:'client',command:'pwd',cwd:'client',timeoutSec:15,required:true},
    {id:'bad',name:'missing',command:'printf fallback',cwd:'missing',timeoutSec:15,required:true},
  ]},ws);
  assert.equal(result.results[0].passed,true);
  assert.match(result.results[0].output,/client/);
  assert.equal(result.requiredPassed,false);
  assert.match(result.results[1].output,/工作目录无效/);
});

test('项目级人工验收策略同步到 MCP，并保留方案确认要求', async ()=>{
  const workspacePath=fs.mkdtempSync(path.join(root,'policy-mcp-'));
  const ui=async (action,payload)=>handleToolCall('taskboard_ui_action',{action,payload});
  await ui('pin_workspace',{workspacePath});
  await ui('save_preferences',{agentCompletePolicy:'auto_on_pass'});
  await ui('save_project_config',{workspacePath,agentCompletePolicy:'ui_only'});
  const result=await ui('create_task',{workspacePath,title:'审查方案',track:'slow',isolationMode:'direct'});
  const taskId=JSON.parse(result.content[0].text).task.id;
  const plan=await handleToolCall('taskboard_submit_plan',{taskId,planMarkdown:'引入新数据格式，评估兼容方案，确认前等待人工决策并保留旧格式。'});
  assert.match(plan.content[0].text,/在 Taskboard 看板中确认方案/);
  await assert.rejects(handleToolCall('taskboard_approve_plan',{taskId,confirmationNote:'已批准'}),{code:'AGENT_APPROVE_DISABLED'});
});

test('默认派发会话位置为「优先在对应项目中执行」(project)，支持项目级覆盖、哨兵值过滤与 skipQueue 无重复入队', async ()=>{
  assert.equal(DEFAULT_PREFERENCES.defaultDispatchTarget, 'project');
  assert.equal(DEFAULT_PREFERENCES.projectGlobalFallback, 'ask');

  const ws=fs.mkdtempSync(path.join(root,'dispatch-routing-'));
  const callUi=async (action,payload={})=>{
    const res=await handleToolCall('taskboard_ui_action',{action,payload});
    assert.ok(!res.isError,res.content[0].text);
    return JSON.parse(res.content[0].text);
  };

  await callUi('pin_workspace',{workspacePath:ws});
  await callUi('save_preferences',{defaultDispatchTarget:'project',projectGlobalFallback:'reuse_recent'});

  const cfgSaved=(await callUi('save_project_config',{
    workspacePath:ws,
    defaultDispatchTarget:'dispatcher',
    defaultConversationId:'proj-conv-001',
  })).projectConfigInfo;
  assert.equal(cfgSaved.config.defaultDispatchTarget,'dispatcher');
  assert.equal(cfgSaved.config.defaultConversationId,'proj-conv-001');
  assert.ok(cfgSaved.overrideMatrix.overriddenKeys.includes('defaultDispatchTarget'));
  assert.equal(cfgSaved.overrideMatrix.fields.defaultDispatchTarget.effectiveValue,'dispatcher');

  // 清除覆盖后回到全局默认 project
  const cfgCleared=(await callUi('save_project_config',{
    workspacePath:ws,
    defaultDispatchTarget:'',
    defaultConversationId:'',
  })).projectConfigInfo;
  assert.equal(cfgCleared.overrideMatrix.fields.defaultDispatchTarget.effectiveValue,'project');

  // 创建携带 __PROJECT_NEW__ 哨兵值的任务，验证宿主直发 (skipQueue: true) 不会向 Sidecar 队列重复入队
  const created=await callUi('create_task',{
    workspacePath:ws,
    title:'在对应项目中执行且不重复入队',
    track:'fast',
    isolationMode:'direct',
    targetConversationId:'__PROJECT_NEW__',
  });
  const taskId=created.task.id;
  const healthBefore=(await callUi('get_runtime_health')).runtimeHealth;
  const dispatched=await callUi('dispatch_now',{
    taskId,
    targetConversationId:'__PROJECT_NEW__',
    skipQueue:true,
  });
  assert.equal(dispatched.queued,false);
  assert.equal(dispatched.action,'host_new_conversation');
  assert.equal(dispatched.targetConversationId,null);
  assert.ok(dispatched.dispatchPrompt.includes(ws),'dispatchPrompt must carry explicit project workspacePath');

  const healthAfter=(await callUi('get_runtime_health')).runtimeHealth;
  assert.equal(healthAfter.queue.pending,healthBefore.queue.pending,'skipQueue:true must not enqueue duplicate Sidecar job');
});

test('默认内置模板支持就地编辑且重启不被覆盖，并可单条或一键恢复默认', async ()=>{
  const { openBoardDb, BUILTIN_TEMPLATES } = await import('../scripts/lib/db.mjs');
  const callUi=async (action,payload={})=>{
    const res=await handleToolCall('taskboard_ui_action',{action,payload});
    assert.ok(!res.isError,res.content[0].text);
    return JSON.parse(res.content[0].text);
  };

  const builtinOrig=BUILTIN_TEMPLATES[0];
  // 1. 新建自定义模板确保恢复默认不会误删自定义模板
  const withCustom=await callUi('save_template',{name:'团队自定义模板',category:'团队',track:'fast',description:'自定义说明'});
  const customTpl=withCustom.templates.find(t=>t.name==='团队自定义模板');
  assert.ok(customTpl && !customTpl.builtin);

  // 2. 就地修改内置默认模板
  const edited=await callUi('save_template',{
    id:builtinOrig.id,
    name:'新功能（团队版）',
    summary:'自定义简介',
    category:builtinOrig.category,
    track:'fast',
    description:'自定义提纲',
    prompt:'自定义提示词',
    checklist:['自测项 A'],
  });
  const updated=edited.templates.find(t=>t.id===builtinOrig.id);
  assert.ok(updated);
  assert.equal(updated.builtin,true);
  assert.equal(updated.customized,true);
  assert.equal(updated.name,'新功能（团队版）');
  assert.deepEqual(updated.checklist,['自测项 A']);

  // 3. 重新打开数据库（模拟插件重启升级），已修改的内置模板不得被覆盖
  const reopened=openBoardDb(process.env.TASKBOARD_DATA_DIR);
  const persistedRow=reopened.db.prepare('SELECT name, builtin, customized FROM task_templates WHERE id = ?').get(builtinOrig.id);
  reopened.db.close();
  assert.equal(persistedRow.name,'新功能（团队版）');
  assert.equal(persistedRow.builtin,1);
  assert.equal(persistedRow.customized,1);

  // 4. 单条恢复默认，恢复原始内容且保留自定义模板
  const afterResetOne=await callUi('reset_template',{templateId:builtinOrig.id});
  const restored=afterResetOne.templates.find(t=>t.id===builtinOrig.id);
  assert.equal(restored.name,builtinOrig.name);
  assert.equal(restored.customized,false);
  assert.ok(afterResetOne.templates.some(t=>t.id===customTpl.id),'custom template must survive reset');

  // 5. 批量恢复全部默认模板
  await callUi('save_template',{id:BUILTIN_TEMPLATES[1].id,name:'改过的缺陷修复',category:'缺陷修复',track:'fast'});
  const afterResetAll=await callUi('reset_template',{});
  assert.equal(afterResetAll.templates.find(t=>t.id===BUILTIN_TEMPLATES[1].id).name,BUILTIN_TEMPLATES[1].name);
  assert.equal(afterResetAll.templates.filter(t=>t.builtin && t.customized).length,0);
  assert.ok(afterResetAll.templates.some(t=>t.id===customTpl.id),'custom template must survive reset all');

  // 6. 校验 UI：总览默认聚焦 plan 分区、.ag-input 具备水平内边距、包含模板恢复默认按钮
  const html=fs.readFileSync(new URL('../scripts/ui/app.html',import.meta.url),'utf8');
  assert.match(html,/overviewSection:\s*'plan'/);
  assert.match(html,/\.ag-input\s*\{[^}]*padding:\s*0 10px/);
  assert.match(html,/data-reset-tpl=/);
  assert.match(html,/btnResetAllTemplates/);
  assert.match(html,/id="bootLoader"/);
});

test('bootstrap 与模型列表查询为非阻塞冷启动，不在首屏同步等待 CLI 探测', async ()=>{
  const t0 = performance.now();
  const res = await handleToolCall('taskboard_ui_action', { action: 'bootstrap', payload: {} });
  const elapsed = performance.now() - t0;
  assert.ok(!res.isError, res.content[0].text);
  const data = JSON.parse(res.content[0].text);
  assert.ok(Array.isArray(data.modelCatalog?.models));
  assert.ok(elapsed < 1000, `bootstrap cold path should not block on CLI probe, took ${elapsed.toFixed(1)}ms`);
});

test('默认视图支持工单 (triage) 且前端消除失效弹窗引用并集成总览工单闭环与窄屏主从切换', () => {
  const dbDir = fs.mkdtempSync(path.join(root, 'triage-pref-'));
  const { db } = openBoardDb(dbDir);
  try {
    assert.equal(DEFAULT_PREFERENCES.defaultLayout, 'kanban');
    const saved = savePreferences(db, { defaultLayout: 'triage' });
    assert.equal(saved.defaultLayout, 'triage');
    assert.equal(getPreferences(db).defaultLayout, 'triage');
  } finally {
    db.close();
  }

  const html = composeAppHtml();
  assert.doesNotMatch(html, /openDetailModal\(/, 'must not call nonexistent openDetailModal');
  assert.doesNotMatch(html, /renderLightboxImage\(/, 'must not call nonexistent renderLightboxImage');
  assert.match(html, /renderLightboxCurrent\(\)/);
  assert.match(html, /data-triage-action="cancel_diagnose"/);
  assert.match(html, /data-triage-action="back_to_list"/);
  assert.match(html, /\.btn-sm\s*\{/);
  assert.match(html, /@keyframes\s+tbPulse/);
  assert.match(html, /\.compact-cards\s+\.task-card\s*\{/);
  assert.match(html, /Bug 根因分析与回写/);
  assert.match(html, /<option value="triage"/);
});

test('精确模型透传：修复 model_tier 历史残留并在 agentapi 命令中传递 --model=<model_id>', () => {
  const norm = normalizeModelSelection('gemini-4-neon', 'flash', '', 'flash', 'high', 'auto');
  assert.equal(norm.modelName, 'gemini-4-neon');
  assert.equal(norm.reasoningEffort, 'high');
  assert.equal(norm.modelTier, 'pro', 'concrete model should re-infer tier instead of staying stuck on flash');

  const catalog = [
    { id: 'gemini-4-neon', rawIds: ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'] },
    { id: 'gemini-pro-orchestrator', rawIds: ['gemini-pro-orchestrator'] },
  ];
  assert.equal(
    resolveAgentApiModelArg({ model_name: 'gemini-4-neon', reasoning_effort: 'high', model_tier: 'flash' }, catalog),
    'gemini-4-neon-high'
  );
  assert.equal(
    resolveAgentApiModelArg({ model_name: 'gemini-pro-orchestrator', reasoning_effort: 'high' }, catalog),
    'gemini-pro-orchestrator'
  );
  assert.equal(resolveAgentApiModelArg({ model_name: '', reasoning_effort: 'high', model_tier: 'inherit' }), 'pro');
  assert.equal(resolveAgentApiModelArg({ model_name: '', reasoning_effort: 'auto', model_tier: 'inherit' }), '');

  const newConvArgs = buildAgentApiArgs(
    { action: 'new_conversation', prompt: 'hello' },
    { id: 'TASK-6', title: 'Fix bug', model_name: 'gemini-4-neon', reasoning_effort: 'high', model_tier: 'pro' },
    { availableModels: catalog }
  );
  assert.deepEqual(newConvArgs, [
    'new-conversation',
    '--model=gemini-4-neon-high',
    '--title=[TASK-6] Fix bug',
    '--',
    'hello',
  ]);

  const noModelArgs = buildAgentApiArgs(
    { action: 'new_conversation', prompt: 'hello' },
    { id: 'TASK-6', title: 'Fix bug', model_name: 'gemini-4-neon', reasoning_effort: 'high' },
    { omitModel: true }
  );
  assert.equal(noModelArgs.some((a) => a.startsWith('--model=')), false);
});

test('派发提示词默认直达主代理、支持按轨道/严格验收切换、支持整段模板自定义与恢复默认', async () => {
  const row = {
    id: 'TASK-9',
    workspace_path: '/tmp/demo-proj',
    title: '修复状态同步',
    spec_path: 'AGENTS.md',
    tags_json: '[]',
    track: 'fast',
    plan_approved: 0,
    model_name: 'gemini-4-neon',
    model_tier: 'pro',
    reasoning_effort: 'high',
  };

  const directPrompt = buildTaskDispatchPrompt(row, '', { executionMode: 'direct', isReusingSession: true });
  assert.doesNotMatch(directPrompt, /invoke_subagent/, 'direct mode must not force subagent delegation');
  assert.match(directPrompt, /taskboard_claim\(\{"taskId":"TASK-9","workspacePath":"\/tmp\/demo-proj"\}\)|taskboard_claim\(\{ taskId: "TASK-9", workspacePath: "\/tmp\/demo-proj" \}\)/);
  assert.match(directPrompt, /checkAll: true/);

  const strictPrompt = buildTaskDispatchPrompt(row, '', { executionMode: 'direct', strictAcceptance: true });
  assert.match(strictPrompt, /itemEvidence/);
  assert.doesNotMatch(strictPrompt, /checkAll: true/);

  const planPrompt = buildTaskDispatchPrompt({ ...row, track: 'slow', plan_approved: 0 });
  assert.match(planPrompt, /taskboard_submit_plan/);
  assert.doesNotMatch(planPrompt, /invoke_subagent/);

  const subagentOnReuse = buildTaskDispatchPrompt(row, '', {
    executionMode: 'subagent_on_reuse',
    isReusingSession: true,
  });
  assert.match(subagentOnReuse, /invoke_subagent/);
  assert.match(subagentOnReuse, /task-worker/);

  const subagentNewConv = buildTaskDispatchPrompt(row, '', {
    executionMode: 'subagent_on_reuse',
    isReusingSession: false,
  });
  assert.doesNotMatch(subagentNewConv, /invoke_subagent/);

  const customPrompt = buildTaskDispatchPrompt(row, '', {
    dispatchPromptFast: '【自定义】{{taskId}} / {{title}} -> {{claimCall}} ({{modelLabel}})',
  });
  assert.equal(
    customPrompt,
    '【自定义】TASK-9 / 修复状态同步 -> taskboard_claim({ taskId: "TASK-9", workspacePath: "/tmp/demo-proj" }) (Gemini 4 Neon · 思考强度 高 (High))'
  );

  const dbDir = fs.mkdtempSync(path.join(root, 'prompt-prefs-'));
  const { db } = openBoardDb(dbDir);
  try {
    assert.equal(DEFAULT_PREFERENCES.dispatchExecutionMode, 'direct');
    const saved = savePreferences(db, {
      action: 'save_preferences',
      payload: { ignored: true },
      defaultModelSelect: 'gemini-4-neon',
      defaultReasoningEffort: 'high',
      defaultModelTier: 'flash',
      dispatchExecutionMode: 'subagent_on_reuse',
      dispatchPromptFast: '自定义 {{taskId}} {{claimCall}}',
    });
    assert.equal(saved.defaultModelTier, 'pro');
    assert.equal(saved.dispatchExecutionMode, 'subagent_on_reuse');
    assert.equal(saved.dispatchPromptFast, '自定义 {{taskId}} {{claimCall}}');
    assert.equal('action' in saved, false);
    assert.equal('payload' in saved, false);

    const reset = savePreferences(db, { dispatchPromptFast: '' });
    assert.equal(reset.dispatchPromptFast, '');
  } finally {
    db.close();
  }

  const bootRes = await handleToolCall('taskboard_ui_action', { action: 'bootstrap', payload: {} });
  const boot = JSON.parse(bootRes.content[0].text);
  assert.equal(boot.defaultDispatchPrompts?.fast, DEFAULT_DISPATCH_PROMPT_TEMPLATES.fast);
  assert.ok(Array.isArray(boot.dispatchPromptPlaceholders) && boot.dispatchPromptPlaceholders.length >= 6);

  const html = composeAppHtml();
  assert.match(html, /data-tab="prompts"/);
  assert.match(html, /id="settingsNavPromptBadge"/);
  assert.match(html, /id="btnResetAllDispatchPrompts"/);
  assert.match(html, /data-pref-select="dispatchExecutionMode"/);
  assert.match(html, /promptEditorTriage/);
  assert.match(html, /promptEditorCodeReview/);
  assert.match(html, /tryCreateProjectNewConversation/);
});

test('跨项目直接新建会话：ConversationService/CreateConversation 传参、模型降级重试与 __PROJECT_NEW__ 哨兵保留', async () => {
  assert.equal(hasConversationServiceEnv({}), false);
  assert.equal(hasConversationServiceEnv({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), true);

  const calls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (calls.length === 1 && body.model === 'bad-model') {
      return { ok: false, status: 400, text: async () => '{"message":"invalid model"}' };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ conversation: { id: 'conv-new-123' } }) };
  };

  const created = await createProjectConversationViaApi(
    { projectId: 'proj-uuid-1', title: '[TASK-1] Demo', model: 'bad-model', prompt: 'Hello' },
    { ANTIGRAVITY_LS_ADDRESS: 'localhost:55000', ANTIGRAVITY_CSRF_TOKEN: 'csrf-abc' },
    mockFetch
  );
  assert.equal(created.ok, true);
  assert.equal(created.conversationId, 'conv-new-123');
  assert.equal(calls.length, 2, 'should retry once without model on invalid model error');
  assert.equal(calls[0].url, 'http://localhost:55000/product.v1.ConversationService/CreateConversation');
  assert.equal(calls[0].headers['x-antigravity-csrf-token'], 'csrf-abc');
  assert.equal(calls[0].body.projectId, 'proj-uuid-1');
  assert.equal(calls[0].body.model, 'bad-model');
  assert.equal(calls[1].body.model, undefined);
  assert.deepEqual(calls[1].body.prompt, [{ text: 'Hello' }]);

  const dbDir = fs.mkdtempSync(path.join(root, 'proj-new-sentinel-'));
  const wsDir = fs.mkdtempSync(path.join(root, 'proj-ws-'));
  const { db } = openBoardDb(dbDir);
  try {
    const task = createTask(db, { workspacePath: wsDir, title: '验证项目内新开会话' });
    const enq = enqueueTaskDispatch(db, task.id, 'new_conversation', '__PROJECT_NEW__');
    assert.equal(enq.action, 'new_conversation');
    assert.equal(enq.targetConversationId, '__PROJECT_NEW__');
    assert.match(enq.dispatchPrompt, /^任务：/m);
    assert.match(enq.dispatchPrompt, /^项目：/m);

    savePreferences(db, { dispatchPromptCodeReview: '复审 {{taskId}} · {{title}} -> taskboard_submit_review' });
    const rev = enqueueCodeReviewDispatch(db, task.id, { skipQueue: true });
    assert.equal(rev.dispatchPrompt, `复审 ${task.id} · 验证项目内新开会话 -> taskboard_submit_review`);
  } finally {
    db.close();
  }
});

test('自动代码复审：默认同会话委派子代理不开新会话，独立会话按项目路由并带 [复审] 前缀，已自动完结不重复触发', () => {
  assert.equal(DEFAULT_PREFERENCES.autoCodeReviewMode, 'same_session_subagent');
  assert.equal(
    buildConversationTitle({ id: 'COME-1', title: '修复标题显示' }, '请调用 invoke_subagent 委派 code-reviewer'),
    '[复审][COME-1] 修复标题显示'
  );
  assert.equal(
    buildConversationTitle({ id: 'COME-1', title: '修复标题显示' }, '请按以下步骤完成'),
    '[COME-1] 修复标题显示'
  );

  const dbDir = fs.mkdtempSync(path.join(root, 'auto-review-'));
  const wsDir = fs.mkdtempSync(path.join(root, 'auto-review-ws-'));
  const { db } = openBoardDb(dbDir);
  try {
    // 1. Default same_session_subagent mode: returns inline review prompt and enqueues 0 new sessions
    savePreferences(db, {
      enableAutoCodeReview: true,
      autoCodeReviewMode: 'same_session_subagent',
      agentCompletePolicy: 'chat_confirmed',
    });
    const t1 = createTask(db, { workspacePath: wsDir, title: '同会话子代理复审', isolationMode: 'direct' });
    claimTask(db, { taskId: t1.id, workspacePath: wsDir });
    const rep1 = submitExecutionReport(db, {
      taskId: t1.id,
      summary: '已修复逻辑',
      files: ['a.js'],
      verification: 'ok',
      checkAll: true,
    });
    assert.equal(rep1.task.status, 'review');
    assert.equal(rep1.autoReviewMode, 'same_session_subagent');
    assert.equal(rep1.autoReviewQueued, false);
    assert.match(rep1.autoReviewPrompt, /code-reviewer/);
    const q1 = db.prepare('SELECT COUNT(*) AS cnt FROM dispatch_queue WHERE task_id = ?').get(t1.id);
    assert.equal(Number(q1.cnt), 0, 'same_session_subagent must not enqueue a second conversation');

    // 2. new_conversation mode: routes to __PROJECT_NEW__ (target project) instead of null (dispatcher)
    savePreferences(db, {
      enableAutoCodeReview: true,
      autoCodeReviewMode: 'new_conversation',
      defaultDispatchTarget: 'project',
    });
    const t2 = createTask(db, { workspacePath: wsDir, title: '独立会话复审按项目路由', isolationMode: 'direct' });
    claimTask(db, { taskId: t2.id, workspacePath: wsDir });
    const rep2 = submitExecutionReport(db, {
      taskId: t2.id,
      summary: '已修复逻辑',
      files: ['b.js'],
      verification: 'ok',
      checkAll: true,
    });
    assert.equal(rep2.autoReviewMode, 'new_conversation');
    assert.equal(rep2.autoReviewQueued, true);
    const q2 = db.prepare('SELECT action, target_conversation_id, prompt FROM dispatch_queue WHERE task_id = ?').get(t2.id);
    assert.equal(q2.action, 'new_conversation');
    assert.equal(q2.target_conversation_id, '__PROJECT_NEW__');
    assert.equal(buildConversationTitle({ id: t2.id, title: t2.title }, q2.prompt), `[复审][${t2.id}] 独立会话复审按项目路由`);

    // 3. Explicit dispatcher preference still routes to null (dispatcher)
    savePreferences(db, { defaultDispatchTarget: 'dispatcher' });
    const revDisp = enqueueCodeReviewDispatch(db, t2.id);
    assert.equal(revDisp.targetConversationId, null);

    // 4. When autoComplete moves task to done, auto code review must NOT be triggered
    execFileSync('git', ['init'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wsDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(wsDir, 'c.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(
      path.join(wsDir, '.taskboard.json'),
      JSON.stringify({
        agentCompletePolicy: 'auto_on_pass',
        qualityGates: [{ id: 'pass-gate', name: 'Pass', command: 'node -e "process.exit(0)"', required: true }],
      }),
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, stdio: 'ignore' });
    savePreferences(db, {
      enableAutoCodeReview: true,
      autoCodeReviewMode: 'new_conversation',
      agentCompletePolicy: 'auto_on_pass',
      defaultDispatchTarget: 'project',
    });
    const t3 = createTask(db, {
      workspacePath: wsDir,
      title: '自动完结不重复复审',
      isolationMode: 'direct',
      checklist: ['验证通过'],
    });
    const claimed3 = claimTask(db, { taskId: t3.id, workspacePath: wsDir });
    const chkId = claimed3.task.checklist[0].id;
    const rep3 = submitExecutionReport(db, {
      taskId: t3.id,
      summary: '已完成',
      files: ['c.js'],
      verification: 'pass-gate passed',
      autoComplete: true,
      itemEvidence: [{ itemId: chkId, gateId: 'pass-gate', detail: 'pass-gate exit 0' }],
    });
    assert.equal(rep3.autoCompleted, true);
    assert.equal(rep3.task.status, 'done');
    assert.equal(rep3.autoReviewQueued, false);
    assert.equal(rep3.autoReviewMode, null);
    const q3 = db.prepare('SELECT COUNT(*) AS cnt FROM dispatch_queue WHERE task_id = ?').get(t3.id);
    assert.equal(Number(q3.cnt), 0, 'autoCompleted task must not enqueue redundant code review');
  } finally {
    db.close();
  }

  const html = composeAppHtml();
  assert.match(html, /data-pref-select="autoCodeReviewMode"/);
});




