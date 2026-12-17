#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PREFERENCES, openBoardDb, resolveDataDir } from './lib/db.mjs';
import { allocateNextTaskId } from './lib/state-machine.mjs';
import { normalizeWorkspaceUri } from './lib/workspace-discovery.mjs';
import { isPathInsideDir } from './lib/worktree.mjs';

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function reply(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

const MUTATING_GIT_OR_FS_RE =
  /\b(git\s+(commit|checkout|switch|merge|rebase|reset|clean|cherry-pick|stash\s+pop)|rm\s+-rf?)\b/;

function loadPreferences(db) {
  try {
    const row = db.prepare("SELECT value_json FROM board_settings WHERE key = 'preferences'").get();
    if (row?.value_json) {
      return { ...DEFAULT_PREFERENCES, ...JSON.parse(String(row.value_json)) };
    }
  } catch {}
  return { ...DEFAULT_PREFERENCES };
}

function isSubagentHookInput(input) {
  if (!input || typeof input !== 'object') return false;
  if (input.isSubagent === true || input.is_subagent === true) return true;
  if (String(input.parentConversationId || input.parent_conversation_id || '').trim()) return true;
  if (Number(input.nestingDepth ?? input.nesting_depth ?? 0) > 0) return true;
  if (String(input.agentName || input.agent_name || input.subagentType || '').trim()) return true;
  return false;
}

function recordSessionBinding(db, input) {
  const convId = input.conversationId ? String(input.conversationId).trim() : '';
  const wsFromList =
    Array.isArray(input.workspacePaths) && input.workspacePaths.length > 0
      ? normalizeWorkspaceUri(String(input.workspacePaths[0]))
      : null;
  const cwdPath = input.cwd ? normalizeWorkspaceUri(String(input.cwd)) : null;
  const effectiveWs = wsFromList || cwdPath || '';
  const modelName = String(input.modelName || input.model || '').trim();

  if (convId && (effectiveWs || modelName) && !isSubagentHookInput(input)) {
    const storedWs = effectiveWs || '__GLOBAL__';
    const snippetTitle = input.lastUserInput
      ? String(input.lastUserInput).replace(/\s+/g, ' ').trim().slice(0, 60)
      : '';
    try {
      db.prepare(
        `INSERT INTO session_bindings (conversation_id, workspace_path, title, model_name, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           workspace_path = CASE WHEN excluded.workspace_path != '__GLOBAL__' THEN excluded.workspace_path ELSE session_bindings.workspace_path END,
           title = CASE WHEN session_bindings.title = '' AND excluded.title != '' THEN excluded.title ELSE session_bindings.title END,
           model_name = CASE WHEN excluded.model_name != '' THEN excluded.model_name ELSE session_bindings.model_name END,
           updated_at = excluded.updated_at`
      ).run(convId, storedWs, snippetTitle, modelName, Date.now());
    } catch {}
  }

  return effectiveWs;
}

function handleSessionStart(db, input, prefs) {
  const ws = recordSessionBinding(db, input);
  if (!ws) return reply({});

  const convId = input.conversationId ? String(input.conversationId).trim() : '';
  if (prefs.autoCaptureSessions && convId && input.lastUserInput) {
    const existing = db
      .prepare('SELECT id FROM tasks WHERE active_conversation_id = ? OR target_conversation_id = ? LIMIT 1')
      .get(convId, convId);
    if (!existing) {
      const title =
        String(input.lastUserInput).replace(/\s+/g, ' ').trim().slice(0, 72) || `对话 ${convId.slice(0, 8)}`;
      const now = Date.now();
      const tid = allocateNextTaskId(db, ws);
      db.prepare(
        `INSERT INTO tasks (
          id, workspace_path, title, description, track, model_tier, model_name, status, priority, isolation_mode,
          active_conversation_id, target_conversation_id, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'fast', 'inherit', '', 'in_progress', 'normal', 'direct', ?, ?, 1, ?, ?)`
      ).run(tid, ws, title, String(input.lastUserInput), convId, convId, now, now);
    }
  }

  const counts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_cnt,
         SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS progress_cnt,
         SUM(CASE WHEN status = 'review' THEN 1 ELSE 0 END) AS review_cnt,
         SUM(CASE WHEN waiting_human = 1 AND status NOT IN ('done', 'archived') THEN 1 ELSE 0 END) AS human_cnt
       FROM tasks
       WHERE workspace_path = ?`
    )
    .get(ws);

  const totalRelevant =
    Number(counts?.pending_cnt || 0) +
    Number(counts?.progress_cnt || 0) +
    Number(counts?.review_cnt || 0) +
    Number(counts?.human_cnt || 0);

  if (totalRelevant === 0) {
    return reply({});
  }

  const msg =
    `[Taskboard] 当前项目 (${path.basename(ws)})：待处理 ${counts.pending_cnt || 0} · 进行中 ${counts.progress_cnt || 0} · 待确认 ${counts.review_cnt || 0} · 需人工协助 ${counts.human_cnt || 0}。` +
    ' 可使用 /task 或 taskboard_create 创建任务，用 taskboard_claim 认领执行。';

  return reply({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: msg,
          metadata: { source: 'taskboard' },
        },
      },
    ],
  });
}

function handlePreToolUse(db, input, prefs) {
  recordSessionBinding(db, input);
  const toolName = String(input.toolCall?.name || '');
  if (toolName.includes('taskboard_')) {
    return reply({ decision: 'allow' });
  }

  const convId = input.conversationId ? String(input.conversationId) : '';
  if (!convId) return reply({ decision: 'allow' });

  const heldTask = db
    .prepare("SELECT * FROM tasks WHERE active_conversation_id = ? AND status = 'in_progress' LIMIT 1")
    .get(convId);

  if (!heldTask) {
    return reply({ decision: 'allow' });
  }

  const args = input.toolCall?.args || {};
  const workspaceRoot = path.resolve(String(heldTask.workspace_path));

  if (heldTask.track === 'slow' && !heldTask.plan_approved) {
    if (toolName === 'write_file' || toolName === 'edit_file') {
      return reply({
        decision: 'deny',
        reason: `任务 ${heldTask.id} 要求编码前先确认方案（当前尚未确认），暂不允许修改文件。请先调用 taskboard_submit_plan 提交方案等待用户确认。`,
      });
    }
    if (toolName === 'run_command' && MUTATING_GIT_OR_FS_RE.test(String(args.CommandLine || ''))) {
      return reply({
        decision: 'deny',
        reason: `任务 ${heldTask.id} 的修改方案尚未确认，暂不允许执行变更仓库状态的命令。`,
      });
    }
    return reply({ decision: 'allow' });
  }

  if (prefs.enableWorktreeFence && heldTask.isolation_mode === 'worktree' && heldTask.worktree_map_json) {
    const mirrorMap = JSON.parse(String(heldTask.worktree_map_json));
    if (mirrorMap.mode === 'single' || mirrorMap.mode === 'mirror') {
      const wtRoot = path.resolve(String(mirrorMap.rootWorktreeDir));

      if (toolName === 'write_file' || toolName === 'edit_file') {
        const rawTarget = String(args.Path || args.TargetFile || '').trim();
        if (rawTarget) {
          const resolvedTarget = path.isAbsolute(rawTarget)
            ? path.resolve(rawTarget)
            : path.resolve(String(input.cwd || workspaceRoot), rawTarget);

          const inMainWorkspace = isPathInsideDir(resolvedTarget, workspaceRoot);
          const inWorktree = isPathInsideDir(resolvedTarget, wtRoot);

          if (inMainWorkspace && !inWorktree) {
            const relFromMain = path.relative(workspaceRoot, resolvedTarget);
            const suggestedPath = path.join(wtRoot, relFromMain);
            return reply({
              decision: 'deny',
              reason: `目录保护拦截：当前对话正在独立分支目录处理任务 ${heldTask.id}，不允许直接修改主项目目录文件 (${resolvedTarget})。请改为编辑对应分支路径：${suggestedPath}`,
            });
          }
        }
      }

      if (toolName === 'run_command') {
        const cmdLine = String(args.CommandLine || '');
        const cmdCwd = path.resolve(String(args.Cwd || input.cwd || workspaceRoot));
        const mentionsWorktree = cmdLine.includes(wtRoot) || cmdLine.includes(`.worktrees/${heldTask.id}`);

        if (
          MUTATING_GIT_OR_FS_RE.test(cmdLine) &&
          isPathInsideDir(cmdCwd, workspaceRoot) &&
          !isPathInsideDir(cmdCwd, wtRoot) &&
          !mentionsWorktree
        ) {
          return reply({
            decision: 'deny',
            reason: `目录保护拦截：当前对话正在独立分支目录处理任务 ${heldTask.id}，不允许在主项目根目录执行变更命令。请切换到分支目录执行：${wtRoot}`,
          });
        }
      }
    }
  }

  return reply({ decision: 'allow' });
}

function handleStopGate(db, input, prefs) {
  recordSessionBinding(db, input);
  if (!prefs.enableStopGate) {
    return reply({ decision: 'allow' });
  }
  if (
    input.continuationActive ||
    input.fullyIdle === false ||
    input.terminationReason === 'USER_CANCELED' ||
    input.terminationReason === 'ERROR' ||
    input.terminationReason === 'MAX_TOKEN_BUDGET_EXCEEDED'
  ) {
    return reply({ decision: 'allow' });
  }

  const convId = input.conversationId ? String(input.conversationId) : '';
  if (!convId) return reply({ decision: 'allow' });

  const heldTask = db
    .prepare("SELECT * FROM tasks WHERE active_conversation_id = ? AND status = 'in_progress' LIMIT 1")
    .get(convId);

  if (!heldTask || Number(heldTask.waiting_human) === 1) {
    return reply({ decision: 'allow' });
  }

  if (prefs.autoCaptureSessions && heldTask.target_conversation_id === convId && !heldTask.worktree_map_json) {
    db.prepare(
      "UPDATE tasks SET status = 'review', active_conversation_id = NULL, version = version + 1, updated_at = ? WHERE id = ?"
    ).run(Date.now(), heldTask.id);
    return reply({ decision: 'allow' });
  }

  if (heldTask.track === 'slow' && !heldTask.plan_approved) {
    return reply({
      decision: 'continue',
      reason: `[Taskboard 提醒] 你认领的任务 ${heldTask.id}（「${heldTask.title}」）尚未提交修改方案。请调用 taskboard_submit_plan 提交方案，或调用 taskboard_flag_human 说明需要用户协助处理的事项。`,
    });
  }

  const checklist = JSON.parse(String(heldTask.dod_json || '[]'));
  const unchecked = checklist.filter((d) => !d.checked);
  const chkHint =
    unchecked.length > 0
      ? `（仍有 ${unchecked.length} 项验收清单未勾选：${unchecked.map((d) => d.id).join(', ')}）`
      : '';

  return reply({
    decision: 'continue',
    reason: `[Taskboard 提醒] 你正在处理的任务 ${heldTask.id}（「${heldTask.title}」）尚未提交执行报告${chkHint}。请在完成验证后调用 taskboard_submit_report 提交验收；如遇阻塞需用户协助，请调用 taskboard_flag_human 说明原因。`,
  });
}

async function main() {
  const mode = process.argv[2] || '';
  try {
    const input = await readStdinJson();
    const dataDir = resolveDataDir();
    const dbFile = path.join(dataDir, 'taskboard.db');
    const isTaskboardTool = String(input.toolCall?.name || '').includes('taskboard_');
    if (mode !== 'session-start' && !isTaskboardTool && !fs.existsSync(dbFile)) {
      return reply({ decision: 'allow' });
    }

    const { db } = openBoardDb(dataDir);
    try {
      const prefs = loadPreferences(db);
      if (mode === 'session-start') return handleSessionStart(db, input, prefs);
      if (mode === 'pre-tool') return handlePreToolUse(db, input, prefs);
      if (mode === 'stop-gate') return handleStopGate(db, input, prefs);
      return reply({});
    } finally {
      db.close();
    }
  } catch {
    return mode === 'session-start' ? reply({}) : reply({ decision: 'allow' });
  }
}

main();
