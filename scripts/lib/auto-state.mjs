import { BoardError } from './db.mjs';

const key = ws => 'automatic-run:' + ws;
export const claimWindow = 5 * 60_000;

export function readRun(db, ws) {
  const row = db.prepare('SELECT value_json FROM board_settings WHERE key=?').get(key(ws));
  return row ? JSON.parse(row.value_json) : null;
}

export function saveRun(db, run) {
  run.updatedAt = Date.now();
  run.revision++;
  db.prepare('INSERT OR REPLACE INTO board_settings(key,value_json,updated_at) VALUES(?,?,?)')
    .run(key(run.workspacePath), JSON.stringify(run), run.updatedAt);
  return run;
}

export function dispatcherState(db) {
  const heartbeat = db.prepare("SELECT value_json FROM board_settings WHERE key='dispatcher_heartbeat'").get();
  const info = JSON.parse(heartbeat?.value_json || '{}');
  if (!info.updatedAt || Date.now() - info.updatedAt >= 60_000) return '后台服务未连接，请重新加载插件。';
  if (!info.automaticRuns) return '后台服务尚未加载新版本，请重新加载插件。';
  if (!info.agentApiAvailable) return '后台服务未找到 agentapi，无法启动 AI 会话。';
  return '';
}

export function autoInfo(db, ws) {
  const run = readRun(db,ws);
  const draining = run?.state === 'stopped' && run.steps.some(s => s.state === 'running');
  return { unavailable:dispatcherState(db) || (draining ? '当前执行尚未结束，请等待提交结果后再开启新一轮。' : ''), run };
}

export function isReserved(db, row) {
  const run = readRun(db, row.workspace_path);
  return run?.state === 'active' && run.steps.some(s => s.taskId === row.id && ['sent','running'].includes(s.state));
}

export function guardManualClaim(db, row, automaticRunId) {
  if (automaticRunId) {
    const run = readRun(db,row.workspace_path);
    if (run?.id === automaticRunId && run.state === 'active' &&
        run.steps.some(s => s.taskId === row.id && s.state === 'sent')) return;
    throw new BoardError('AUTO_RUN', '该任务没有待领取的派发记录。');
  }
  if (isReserved(db, row)) throw new BoardError('AUTO_BUSY', '该任务正在自动推进，请勿重复派发或领取。');
}

export function stepState(step, state, note = '') {
  Object.assign(step, {state, note, updatedAt:Date.now()});
}

// A request ends only the execution owned by this run. Preserve its branch, checks and request keys.
export function handOff(db, row, reason) {
  const run = readRun(db, row.workspace_path);
  const step = run?.steps.find(s => s.taskId === row.id && s.state === 'running');
  if (!step || row.status !== 'in_progress') return;
  const end = db.prepare("UPDATE executions SET state='canceled',finished_at=? WHERE id=? AND task_id=? AND conversation_id=? AND state='running'")
    .run(Date.now(), step.executionId, row.id, row.active_conversation_id);
  if (!end.changes) return;
  db.prepare('UPDATE tasks SET status=?,active_conversation_id=NULL WHERE id=?').run(step.origin,row.id);
  stepState(step,'waiting',reason);
  saveRun(db,run);
}
