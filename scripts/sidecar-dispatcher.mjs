#!/usr/bin/env node
import { processAutoRuns } from './lib/auto-run.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { probeAgentApiBinary } from './lib/config-service.mjs';
import {
  createProjectConversationViaApi,
  hasConversationServiceEnv,
  listLiveConversationsViaApi,
} from './lib/conversation-api.mjs';
import { runDueConnectorSyncs } from './lib/connectors.mjs';
import { openBoardDb, resolveDataDir, withTransaction } from './lib/db.mjs';
import { watchCodeChanges } from './lib/hot-reload.mjs';
import { getCachedCliModels, resolveAgentApiModelArg } from './lib/model-utils.mjs';
import { loadProjectConfig } from './lib/project-config.mjs';
import { checkDependenciesMet, enqueueTaskDispatch, getPreferences } from './lib/state-machine.mjs';
import {
  conversationExistsLocally,
  discoverProjectsAndSessions,
  resolveOfficialProjectId,
  writeLiveConversationsCache,
} from './lib/workspace-discovery.mjs';

const execFileAsync = promisify(execFile);

export function matchesCron(expr, date) {
  const cleaned = String(expr || '')
    .trim()
    .replace(/^CRON_TZ=\S+\s+/, '');
  const parts = cleaned.split(/\s+/);
  if (parts.length !== 5) return false;

  const fields = [
    { val: date.getMinutes(), min: 0, max: 59 },
    { val: date.getHours(), min: 0, max: 23 },
    { val: date.getDate(), min: 1, max: 31 },
    { val: date.getMonth() + 1, min: 1, max: 12 },
    { val: date.getDay(), min: 0, max: 7 },
  ];

  return parts.every((part, idx) => {
    const { val, min, max } = fields[idx];
    return part.split(',').some((token) => {
      const [rangePart, stepStr] = token.split('/');
      const step = stepStr ? Number(stepStr) : 1;
      if (!Number.isInteger(step) || step <= 0) return false;

      let start = min;
      let end = max;
      if (rangePart !== '*') {
        if (rangePart.includes('-')) {
          const [a, b] = rangePart.split('-').map(Number);
          start = a;
          end = b;
        } else {
          const exact = Number(rangePart);
          if (idx === 4 && exact === 7) {
            return val === 0;
          }
          return stepStr ? val >= exact && (val - exact) % step === 0 : val === exact;
        }
      }

      const normalizedVal = idx === 4 && val === 0 && start > 0 && end === 7 ? 7 : val;
      if (normalizedVal < start || normalizedVal > end) return false;
      return (normalizedVal - start) % step === 0;
    });
  });
}

export function isCodeReviewPrompt(prompt) {
  return /code-reviewer|taskboard_submit_review|独立只读代码复审/.test(String(prompt || ''));
}

export function buildConversationTitle(taskRow, prompt = '') {
  if (!taskRow) return '';
  const id = String(taskRow.id || '').trim();
  const rawTitle = String(taskRow.title || '').replace(/\s+/g, ' ').trim();
  const reviewPrefix = isCodeReviewPrompt(prompt) ? '[复审]' : '';
  const base = id && rawTitle ? `[${id}] ${rawTitle}` : id || rawTitle;
  const combined = reviewPrefix && base ? `${reviewPrefix}${base}` : base;
  return combined.length > 80 ? `${combined.slice(0, 77)}...` : combined;
}

export function buildAgentApiArgs(item, taskRow = null, options = {}) {
  const modelArg =
    options.omitModel
      ? ''
      : options.modelArg !== undefined
        ? String(options.modelArg || '').trim()
        : resolveAgentApiModelArg(taskRow || {}, options.availableModels || []);

  const canSendToExisting =
    item.action === 'send_message' &&
    item.target_conversation_id &&
    conversationExistsLocally(item.target_conversation_id);
  if (canSendToExisting) {
    const asUser = options.asUser !== false;
    if (!asUser) {
      return ['send-message', String(item.target_conversation_id), String(item.prompt)];
    }
    const args = ['send-message', '--as-user'];
    if (modelArg) args.push(`--model=${modelArg}`);
    args.push(String(item.target_conversation_id), String(item.prompt));
    return args;
  }
  const title = buildConversationTitle(taskRow, item.prompt);
  const args = ['new-conversation'];
  if (modelArg) args.push(`--model=${modelArg}`);
  if (title) args.push(`--title=${title}`);
  args.push('--', String(item.prompt));
  return args;
}

async function executeAgentApi(item, taskRow = null, options = {}) {
  const wantsProjectNew =
    item.action === 'new_conversation' && String(item.target_conversation_id || '').trim() === '__PROJECT_NEW__';
  if (wantsProjectNew && hasConversationServiceEnv()) {
    const projectId = resolveOfficialProjectId(String(item.workspace_path || ''));
    if (projectId) {
      const modelArg = resolveAgentApiModelArg(taskRow || {}, options.availableModels || []);
      await createProjectConversationViaApi({
        projectId,
        title: buildConversationTitle(taskRow, item.prompt),
        model: modelArg,
        prompt: String(item.prompt || ''),
      });
      return;
    }
  }

  const probe = probeAgentApiBinary();
  if (!probe.available) {
    throw new Error(`未检测到后台派发命令行工具 (${probe.binary})，无法在后台静默拉起会话。`);
  }
  const baseOpts = { asUser: true, availableModels: options.availableModels || [] };
  const args = buildAgentApiArgs(item, taskRow, baseOpts);
  const hasModelFlag = args.some((a) => typeof a === 'string' && a.startsWith('--model='));
  const cwd = fs.existsSync(String(item.workspace_path)) ? String(item.workspace_path) : process.cwd();

  try {
    await execFileAsync(probe.binary, args, { cwd, timeout: 30_000 });
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err);
    if (
      hasModelFlag &&
      /model|unknown flag|unrecognized|invalid|not found|unsupported/i.test(msg)
    ) {
      const noModelArgs = buildAgentApiArgs(item, taskRow, { ...baseOpts, omitModel: true });
      try {
        await execFileAsync(probe.binary, noModelArgs, { cwd, timeout: 30_000 });
        return;
      } catch (err2) {
        const msg2 = String(err2?.stderr || err2?.message || err2);
        if (noModelArgs[0] === 'send-message' && noModelArgs[1] === '--as-user' && /as-user|sidecar|unknown flag|unrecognized/i.test(msg2)) {
          const fallbackArgs = buildAgentApiArgs(item, taskRow, { asUser: false, omitModel: true });
          await execFileAsync(probe.binary, fallbackArgs, { cwd, timeout: 30_000 });
          return;
        }
        throw err2;
      }
    }
    if (args[0] === 'send-message' && args[1] === '--as-user' && /as-user|sidecar|unknown flag|unrecognized/i.test(msg)) {
      const fallbackArgs = buildAgentApiArgs(item, taskRow, { asUser: false, omitModel: true });
      await execFileAsync(probe.binary, fallbackArgs, { cwd, timeout: 30_000 });
      return;
    }
    throw err;
  }
}

export async function processPendingDispatches(db) {
  const claimed = withTransaction(db, () => {
    const rows = db
      .prepare("SELECT * FROM dispatch_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 5")
      .all();
    if (rows.length === 0) return [];
    const now = Date.now();
    const upd = db.prepare("UPDATE dispatch_queue SET status = 'processing', updated_at = ? WHERE id = ?");
    for (const r of rows) {
      upd.run(now, r.id);
    }
    return rows;
  });

  let dispatchedAny = false;
  const availableModels = claimed.length > 0 ? getCachedCliModels(db) : [];
  for (const item of claimed) {
    try {
      const taskRow =
        db
          .prepare('SELECT id, title, model_name, model_tier, reasoning_effort FROM tasks WHERE id = ?')
          .get(item.task_id) || null;
      await executeAgentApi(item, taskRow, { availableModels });
      dispatchedAny = true;
      const now = Date.now();
      withTransaction(db, () => {
        db.prepare("UPDATE dispatch_queue SET status = 'done', error = NULL, updated_at = ? WHERE id = ?").run(
          now,
          item.id
        );
        db.prepare('UPDATE comments SET delivered = 1 WHERE task_id = ? AND delivered = 0').run(
          item.task_id
        );
      });
    } catch (err) {
      const now = Date.now();
      const errMsg = err instanceof Error ? err.message : String(err);
      db.prepare("UPDATE dispatch_queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(
        errMsg,
        now,
        item.id
      );
    }
  }
  if (dispatchedAny) {
    await syncLiveConversationsCache(db, { force: true });
  }
}

export async function processStandaloneDispatches(db) {
  let claimed = [];
  try {
    claimed = withTransaction(db, () => {
      const rows = db
        .prepare("SELECT * FROM standalone_dispatch_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 5")
        .all();
      if (rows.length === 0) return [];
      const now = Date.now();
      const upd = db.prepare("UPDATE standalone_dispatch_queue SET status = 'processing', updated_at = ? WHERE id = ?");
      for (const r of rows) {
        upd.run(now, r.id);
      }
      return rows;
    });
  } catch {
    return;
  }

  for (const item of claimed) {
    try {
      const fakeTaskRow = item.title ? { id: '', title: item.title } : null;
      await executeAgentApi(item, fakeTaskRow);
      db.prepare("UPDATE standalone_dispatch_queue SET status = 'done', error = NULL, updated_at = ? WHERE id = ?").run(
        Date.now(),
        item.id
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      db.prepare("UPDATE standalone_dispatch_queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(
        errMsg,
        Date.now(),
        item.id
      );
    }
  }
}

export function evaluateCronSchedules(db, nowDate = new Date()) {
  const epochMinute = Math.floor(nowDate.getTime() / 60_000);
  const candidates = db
    .prepare(
      `SELECT id, title, workspace_path, target_conversation_id, cron_expr, last_cron_minute
       FROM tasks
       WHERE status = 'pending' AND cron_expr IS NOT NULL AND cron_expr != ''`
    )
    .all();
  const prefs = candidates.length > 0 ? getPreferences(db) : null;
  let discoveredProjects = null;

  for (const row of candidates) {
    if (row.last_cron_minute !== null && Number(row.last_cron_minute) >= epochMinute) {
      continue;
    }
    if (!matchesCron(String(row.cron_expr), nowDate)) {
      continue;
    }

    withTransaction(db, () => {
      db.prepare('UPDATE tasks SET last_cron_minute = ? WHERE id = ?').run(epochMinute, row.id);
      const depCheck = checkDependenciesMet(db, String(row.id));
      if (!depCheck.met) {
        db.prepare(
          `INSERT INTO comments (id, task_id, author, body, delivered, created_at)
           VALUES (?, ?, 'system', ?, 1, ?)`
        ).run(
          `c-cron-${epochMinute}`,
          row.id,
          `定时执行跳过：前置依赖任务尚未完成 (${depCheck.blockers.map((b) => b.id).join(', ')})`,
          nowDate.getTime()
        );
        return;
      }
      let cronTargetConv =
        row.target_conversation_id && conversationExistsLocally(row.target_conversation_id)
          ? String(row.target_conversation_id)
          : null;
      if (!cronTargetConv && row.target_conversation_id !== '__DISPATCHER__') {
        const projCfg = loadProjectConfig(String(row.workspace_path || ''));
        const effTarget = projCfg.defaultDispatchTarget || prefs?.defaultDispatchTarget || 'project';
        if (effTarget === 'project') {
          if (projCfg.defaultConversationId && conversationExistsLocally(projCfg.defaultConversationId)) {
            cronTargetConv = projCfg.defaultConversationId;
          } else if (prefs?.projectGlobalFallback === 'reuse_recent') {
            if (!discoveredProjects) discoveredProjects = discoverProjectsAndSessions(db);
            const matchedProj = discoveredProjects.find(
              (p) => p.path === path.resolve(String(row.workspace_path || ''))
            );
            const latestConv = matchedProj?.recentSessions?.[0]?.id;
            if (latestConv && conversationExistsLocally(latestConv)) {
              cronTargetConv = latestConv;
            }
          }
        }
      }
      enqueueTaskDispatch(
        db,
        String(row.id),
        cronTargetConv ? 'send_message' : 'new_conversation',
        cronTargetConv || (row.target_conversation_id !== '__DISPATCHER__' ? '__PROJECT_NEW__' : null)
      );
    });
  }
}

export async function syncLiveConversationsCache(
  db,
  { force = true, env = process.env, fetchImpl = globalThis.fetch } = {}
) {
  if (!hasConversationServiceEnv(env)) return false;
  try {
    const live = await listLiveConversationsViaApi({ pageSize: 100, force }, env, fetchImpl);
    if (!Array.isArray(live)) return false;
    return writeLiveConversationsCache(db, live);
  } catch {
    return false;
  }
}

function recordDispatcherHeartbeat(db) {
  try {
    const now = Date.now();
    const probe = probeAgentApiBinary();
    const payload = {
      pid: process.pid,
      updatedAt: now,
      agentApiAvailable: probe.available,
      conversationApiAvailable: hasConversationServiceEnv(),
      automaticRuns: true,
      agentApiBin: probe.binary,
    };
    db.prepare(
      `INSERT INTO board_settings (key, value_json, updated_at)
       VALUES ('dispatcher_heartbeat', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(JSON.stringify(payload), now);
  } catch {}
}

async function startDaemon() {
  const dataDir = resolveDataDir();
  const heartbeatIntervalMs = Number(process.env.TASKBOARD_POLL_MS || 15_000);
  let lastCronMinuteChecked = -1;
  let lastHeartbeatAt = 0;
  let persistentDb = null;
  let tickRunning = false;
  let reloadRequested = false;
  let watchDebounceTimer = null;
  let codeWatcher = null;
  const sidecarDir = path.dirname(fileURLToPath(import.meta.url));

  const ensureDb = () => {
    const dbPath = path.join(dataDir, 'taskboard.db');
    if (!fs.existsSync(dbPath)) {
      if (persistentDb) {
        try {
          persistentDb.close();
        } catch {}
        persistentDb = null;
      }
      return null;
    }
    if (!persistentDb) {
      persistentDb = openBoardDb(dataDir).db;
    }
    return persistentDb;
  };

  const tick = async (writeHeartbeat = false) => {
    if (tickRunning) return;
    const db = ensureDb();
    if (!db) return;
    tickRunning = true;
    try {
      const nowMs = Date.now();
      if (writeHeartbeat || nowMs - lastHeartbeatAt >= 15_000) {
        lastHeartbeatAt = nowMs;
        recordDispatcherHeartbeat(db);
        await syncLiveConversationsCache(db, { force: true });
      }
      await processPendingDispatches(db);
      await processStandaloneDispatches(db);
      const availableModels = getCachedCliModels(db);
      await processAutoRuns(db, (job, taskRow) => executeAgentApi(job, taskRow, { availableModels }));
      const now = new Date();
      const currentMinute = Math.floor(now.getTime() / 60_000);
      if (currentMinute !== lastCronMinuteChecked) {
        lastCronMinuteChecked = currentMinute;
        evaluateCronSchedules(db, now);
        await runDueConnectorSyncs(db, dataDir, now.getTime());
      }
    } catch (err) {
      process.stderr.write(`[taskboard-sidecar] tick error: ${err}\n`);
    } finally {
      tickRunning = false;
      if (reloadRequested) {
        process.stderr.write('[taskboard-sidecar] code updated, restarting for hot-reload...\n');
        shutdown();
      }
    }
  };

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const watcher = fs.watch(dataDir, (_eventType, filename) => {
      const name = String(filename || '');
      if (!name || name.startsWith('taskboard.db')) {
        clearTimeout(watchDebounceTimer);
        watchDebounceTimer = setTimeout(() => {
          tick(false).catch(() => {});
        }, 250);
      }
    });
    watcher.on('error', () => {});
  } catch {}

  const shutdown = () => {
    clearTimeout(watchDebounceTimer);
    codeWatcher?.close();
    if (persistentDb) {
      try {
        persistentDb.close();
      } catch {}
      persistentDb = null;
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  codeWatcher = watchCodeChanges({
    targets: [path.join(sidecarDir, 'sidecar-dispatcher.mjs'), path.join(sidecarDir, 'lib')],
    debounceMs: 1500,
    pollIntervalMs: 5000,
    minUptimeMs: 3000,
    onChange: () => {
      reloadRequested = true;
      if (!tickRunning) {
        process.stderr.write('[taskboard-sidecar] code updated, restarting for hot-reload...\n');
        shutdown();
      }
    },
  });

  await tick(true);
  setInterval(() => {
    tick(true).catch(() => {});
  }, heartbeatIntervalMs);
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();

if (isDirectEntry) {
  startDaemon();
}
