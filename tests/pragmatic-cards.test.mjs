import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-pragmatic-'));
process.env.TASKBOARD_DATA_DIR = path.join(suiteRoot, 'mcp-data');

const { BUILTIN_TEMPLATES, openBoardDb } = await import('../scripts/lib/db.mjs');
const {
  createTask,
  extractCodeAnchors,
  flagHumanOrComment,
  listTasks,
  pinWorkspace,
  savePreferences,
  updateChecklist,
} = await import('../scripts/lib/state-machine.mjs');
const { TOOL_DEFINITIONS, assembleUiHtml, handleToolCall } = await import('../scripts/mcp-server.mjs');

function makeTempDir(name) {
  return fs.realpathSync(fs.mkdtempSync(path.join(suiteRoot, `${name}-`)));
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Taskboard Test'], { cwd: dir, stdio: 'ignore' });
}

test.after(() => {
  try {
    fs.rmSync(suiteRoot, { recursive: true, force: true });
  } catch {}
});

test('1. 内置模板已去除八股空话清单，且出卡支持源码路径锚点自动推导模块与标签', () => {
  for (const tpl of BUILTIN_TEMPLATES) {
    const dod = JSON.parse(tpl.dod_json);
    assert.equal(dod.length, 0, `Template ${tpl.id} should not prefill boilerplate checklist items`);
    assert.ok(!tpl.description.includes('不在本次范围'), `Template ${tpl.id} should drop verbose boilerplate headings`);
  }

  const anchors = extractCodeAnchors('修复 scripts/ui/app.html 与 src/billing/checkout.tsx 弹窗竞态', [
    'src/billing/api.ts',
  ]);
  assert.deepEqual(anchors.slice(0, 3), [
    'src/billing/api.ts',
    'scripts/ui/app.html',
    'src/billing/checkout.tsx',
  ]);

  const dataDir = makeTempDir('data-1');
  const ws = makeTempDir('ws-1');
  const { db } = openBoardDb(dataDir);
  pinWorkspace(db, ws);

  // 一句话快速出卡：未显式传 module 与 tags，自动从标题/文件路径推导 module='billing' 且打上 UI + 缺陷修复 标签
  const quickCard = createTask(db, {
    workspacePath: ws,
    title: '修复 src/billing/CheckoutModal.tsx 支付按钮重复点击异常',
  });
  assert.equal(quickCard.module, 'billing');
  assert.ok(quickCard.tags.includes('UI'), 'Should auto-infer UI tag from .tsx path');
  assert.ok(quickCard.tags.includes('缺陷修复'), 'Should auto-infer bugfix tag from title');

  // 显式传入 files 参数时自动写入顶部「> 涉及文件」代码锚点
  const anchoredCard = createTask(db, {
    workspacePath: ws,
    title: '重构鉴权令牌刷新队列',
    files: ['src/auth/token-refresh.ts', 'tests/auth/token.test.ts'],
    description: '合并并发 401 请求的刷新 Promise。',
  });
  assert.equal(anchoredCard.module, 'auth');
  assert.ok(anchoredCard.description.includes('> 涉及文件：`src/auth/token-refresh.ts` · `tests/auth/token.test.ts`'));
  assert.ok(anchoredCard.tags.includes('测试/验收'));
  db.close();
});

test('2. MCP 两步极简闭环：taskboard_claim 一步返回完整详情/清单/留言，taskboard_submit_report 提供逐项证据并自动完成', async () => {
  const ws = makeTempDir('mcp-ws');
  initGitRepo(ws);
  fs.writeFileSync(path.join(ws, '.gitignore'), '.worktrees/\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# Test Spec\n- 运行 node --check 验证\n', 'utf8');
  fs.writeFileSync(path.join(ws,'.taskboard.json'), JSON.stringify({qualityGates:[
    { id: 'syntax', command: 'node --check math.js' },
    { id: 'sub', command: "node --input-type=module -e \"import {sub} from './math.js'; if (sub(4,1)!==3) process.exit(1)\"" },
  ]}));
  fs.writeFileSync(path.join(ws, 'math.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: ws, stdio: 'ignore' });

  await handleToolCall('taskboard_ui_action', {
    action: 'pin_workspace',
    payload: { workspacePath: ws },
  });
  await handleToolCall('taskboard_ui_action', {
    action: 'save_preferences',
    payload: {
      agentCompletePolicy: 'auto_on_pass',
      allowAgentMergeWorktree: true,
    },
  });

  // Create a non-UI backend task with 2 concrete checklist items
  const createRes = await handleToolCall('taskboard_create', {
    workspacePath: ws,
    title: '新增减法工具函数并补充校验',
    files: ['math.js'],
    description: '在 `math.js` 中导出 `sub(a, b)`。',
    checklist: ['math.js 导出 sub 函数', 'node --check math.js 零报错'],
    tags: ['业务逻辑'],
  });
  const idMatch = createRes.content[0].text.match(/已创建任务\s+([A-Z0-9-]+)：/);
  assert.ok(idMatch, 'Should return created task ID');
  const taskId = idMatch[1];

  await handleToolCall('taskboard_flag_human', {
    taskId,
    comment: '注意保持 ESM 具名导出格式',
  });

  // Step 1 of 2: taskboard_claim returns description, checklist IDs, comments, worktree dir & AGENTS.md in ONE call!
  const claimText = (
    await handleToolCall('taskboard_claim', {
      taskId,
      workspacePath: ws,
      conversationId: 'conv-fast-loop',
    })
  ).content[0].text;

  assert.ok(claimText.includes('在 `math.js` 中导出 `sub(a, b)`'), 'Claim must include full description');
  assert.ok(claimText.includes('chk-1: math.js 导出 sub 函数'), 'Claim must include checklist item 1');
  assert.ok(claimText.includes('chk-2: node --check math.js 零报错'), 'Claim must include checklist item 2');
  assert.ok(claimText.includes('注意保持 ESM 具名导出格式'), 'Claim must include recent comments');
  assert.ok(claimText.includes('# Test Spec'), 'Claim must include AGENTS.md spec preview');

  // Modify file & commit inside worktree
  const wtDir = path.join(ws, '.worktrees', taskId);
  assert.ok(fs.existsSync(wtDir), 'Worktree directory should exist');
  fs.writeFileSync(
    path.join(wtDir, 'math.js'),
    'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n',
    'utf8'
  );
  execFileSync('git', ['add', 'math.js'], { cwd: wtDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', `feat: add sub [${taskId}]`], { cwd: wtDir, stdio: 'ignore' });

  // Step 2 of 2: taskboard_submit_report checks all items AND merges/completes in ONE call!
  const reportText = (
    await handleToolCall('taskboard_submit_report', {
      taskId,
      conversationId: 'conv-fast-loop',
      summary: '已在 math.js 新增 sub 具名导出函数。',
      files: ['math.js'],
      verification: 'node --check math.js 通过',
      itemEvidence: [
        { itemId:'chk-1', gateId:'sub', detail:'具名导入 sub，调用 sub(4,1) 返回 3' },
        { itemId:'chk-2', gateId:'syntax', detail:'node --check math.js 退出码为 0' },
      ],
      autoComplete: true,
    })
  ).content[0].text;

  assert.ok(reportText.includes('一步完成验收'), `Expected one-step completion message, got: ${reportText}`);
  assert.ok(fs.readFileSync(path.join(ws, 'math.js'), 'utf8').includes('export const sub'), 'Worktree branch merged');
});

test('3. listTasks 返回卡面高信噪比摘要（targetFiles、briefExcerpt、diffSummary）且支持批量清单勾选', () => {
  const dataDir = makeTempDir('data-3');
  const ws = makeTempDir('ws-3');
  initGitRepo(ws);
  fs.writeFileSync(path.join(ws, 'service.js'), 'export const run = () => 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });

  const { db } = openBoardDb(dataDir);
  pinWorkspace(db, ws);

  const t = createTask(db, {
    workspacePath: ws,
    title: '优化 service.js 重试退避耗时',
    files: ['src/core/service.js'],
    description: '将固定 2s 轮询调整为指数退避（200ms -> 1.6s）。',
    checklist: ['断言 1', '断言 2', '断言 3'],
  });

  // Batch check via itemIds
  const afterBatch = updateChecklist(db, {
    taskId: t.id,
    action: 'check',
    itemIds: ['chk-1', 'chk-2'],
    evidence: '单测验证通过',
  });
  assert.equal(afterBatch.filter((x) => x.checked).length, 2);

  // Simulate a review execution with git diffStat & report summary
  const now = Date.now();
  db.prepare("UPDATE tasks SET status = 'review', updated_at = ? WHERE id = ?").run(now, t.id);
  db.prepare(
    `INSERT INTO executions (id, task_id, conversation_id, state, report_json, git_stats_json, started_at, finished_at)
     VALUES ('ex-stat-1', ?, 'conv-1', 'succeeded', ?, ?, ?, ?)`
  ).run(
    t.id,
    JSON.stringify({
      summary: '已完成指数退避改造，平均恢复耗时降低 65%。',
      files: ['src/core/service.js', 'tests/service.test.js'],
      verification: '24 项单测通过',
      artifacts: [{ label: '耗时对比图', path: 'bench.png', kind: 'image' }],
    }),
    JSON.stringify([
      {
        relPath: '.',
        diffStat: ' 2 files changed, 38 insertions(+), 11 deletions(-)',
        commits: [{ sha: '1234567890ab', subject: 'perf: backoff' }],
      },
    ]),
    now,
    now
  );

  const items = listTasks(db, { workspacePath: ws });
  const card = items.find((x) => x.id === t.id);
  assert.ok(card);
  assert.deepEqual(card.targetFiles, ['src/core/service.js', 'tests/service.test.js']);
  assert.equal(card.briefExcerpt, '已完成指数退避改造，平均恢复耗时降低 65%。');
  assert.deepEqual(card.diffSummary, {
    filesChanged: 2,
    insertions: 38,
    deletions: 11,
    commitsCount: 1,
  });
  assert.equal(card.artifactCount, 1);
  db.close();
});

test('4. 前端 app.html 组装脚本语法零报错且全部 callUiAction 与 MCP Schema 完全一致', () => {
  const rawHtml = fs.readFileSync(new URL('../scripts/ui/app.html', import.meta.url), 'utf8');
  const scriptMatch = rawHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'app.html should contain main inline script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'Main inline script in app.html must parse cleanly');

  const assembled = assembleUiHtml();
  assert.ok(assembled.includes('quickAddTaskInput'), 'Kanban pending column should include quick-add input');
  assert.ok(assembled.includes('composer-checklist-card'), 'Create modal should feature prominent acceptance criteria card');
  assert.ok(assembled.includes('submitCreateAndRunBtn'), 'Create modal should provide direct create-and-run button');

  const uiTool = TOOL_DEFINITIONS.find((t) => t.name === 'taskboard_ui_action');
  const enumSet = new Set(uiTool.inputSchema.properties.action.enum);
  const calledActions = [...rawHtml.matchAll(/callUiAction\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(calledActions.length >= 20);
  for (const act of calledActions) {
    assert.ok(enumSet.has(act), `Action '${act}' called in app.html must exist in MCP Schema enum`);
  }
});
