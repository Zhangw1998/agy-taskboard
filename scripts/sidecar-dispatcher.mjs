#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openBoardDb, resolveDataDir, withTransaction } from './lib/db.mjs';
import { checkDependenciesMet, enqueueTaskDispatch } from './lib/state-machine.mjs';
import { conversationExistsLocally } from './lib/workspace-discovery.mjs';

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

export function buildConversationTitle(taskRow) {
  if (!taskRow) return '';
  const id = String(taskRow.id || '').trim();
  const rawTitle = String(taskRow.title || '').replace(/\s+/g, ' ').trim();
  const combined = id && rawTitle ? `[${id}] ${rawTitle}` : id || rawTitle;
  return combined.length > 80 ? `${combined.slice(0, 77)}...` : combined;
}

export function buildAgentApiArgs(item, taskRow = null) {
  const canSendToExisting =
    item.action === 'send_message' &&
    item.target_conversation_id &&
    conversationExistsLocally(item.target_conversation_id);
  if (canSendToExisting) {
    return ['send-message', String(item.target_conversation_id), String(item.prompt)];
  }
  const title = buildConversationTitle(taskRow);
  const args = ['new-conversation'];
  if (title) args.push(`--title=${title}`);
  args.push('--', String(item.prompt));
  return args;
}

async function executeAgentApi(item, taskRow = null) {
  const binary = process.env.AGENTAPI_BIN || 'agentapi';
  const args = buildAgentApiArgs(item, taskRow);

  await execFileAsync(binary, args, {
    cwd: fs.existsSync(String(item.workspace_path)) ? String(item.workspace_path) : process.cwd(),
    timeout: 30_000,
  });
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

  for (const item of claimed) {
    try {
      const taskRow = db.prepare('SELECT id, title FROM tasks WHERE id = ?').get(item.task_id) || null;
      await executeAgentApi(item, taskRow);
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
}

export function evaluateCronSchedules(db, nowDate = new Date()) {
  const epochMinute = Math.floor(nowDate.getTime() / 60_000);
  const candidates = db
    .prepare(
      `SELECT id, title, cron_expr, last_cron_minute
       FROM tasks
       WHERE status = 'pending' AND cron_expr IS NOT NULL AND cron_expr != ''`
    )
    .all();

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
      enqueueTaskDispatch(db, String(row.id), 'new_conversation');
    });
  }
}

async function startDaemon() {
  const dataDir = resolveDataDir();
  const pollIntervalMs = Number(process.env.TASKBOARD_POLL_MS || 3000);
  let lastCronMinuteChecked = -1;

  const tick = async () => {
    const dbPath = path.join(dataDir, 'taskboard.db');
    if (!fs.existsSync(dbPath)) return;

    const { db } = openBoardDb(dataDir);
    try {
      await processPendingDispatches(db);
      const now = new Date();
      const currentMinute = Math.floor(now.getTime() / 60_000);
      if (currentMinute !== lastCronMinuteChecked) {
        lastCronMinuteChecked = currentMinute;
        evaluateCronSchedules(db, now);
      }
    } catch (err) {
      process.stderr.write(`[taskboard-sidecar] tick error: ${err}\n`);
    } finally {
      db.close();
    }
  };

  await tick();
  setInterval(tick, pollIntervalMs);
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
