import { randomUUID } from 'node:crypto';
import { BoardError, withTransaction } from './db.mjs';
import { acceptanceDetail } from './acceptance.mjs';
import { projectWorkPlan } from './inventory.mjs';
import { claimTask } from './state-machine.mjs';
import { conversationExistsLocally, normalizeWorkspaceUri } from './workspace-discovery.mjs';
import { claimWindow, dispatcherState, readRun, saveRun, stepState } from './auto-state.mjs';

function check(ok, message) {
  if (!ok) throw new BoardError('AUTO_RUN', message);
}

function workspace(input) {
  const ws = normalizeWorkspaceUri(input.workspacePath);
  check(ws, '请指定一个项目。');
  return ws;
}

function scopeMatches(item, step, db) {
  if (db && db.prepare('SELECT 1 FROM dispatch_queue WHERE task_id=? AND id>? LIMIT 1')
    .get(step.taskId,step.dispatchId || 0)) return false;
  return item?.automatic && item.version === step.version && item.kind === step.kind &&
    JSON.stringify(item.localChanges || []) === JSON.stringify(step.localChanges || []);
}

function selected(db, ws, selection) {
  check(Array.isArray(selection) && selection.length && selection.every(s => s && typeof s.taskId === 'string'),
    '请选择要自动推进的任务。');
  const ids = new Set(selection.map(s => s.taskId));
  check(ids.size === selection.length, '请勿重复选择同一个任务。');
  const choices = projectWorkPlan(db,{workspacePath:ws}).items.filter(i => ids.has(i.taskId));
  check(choices.length === ids.size, '有任务已离开当前项目或已经结束，请刷新。');
  return choices.map(item => {
    const {taskId,title,kind,version,status,localChanges} = item;
    check(scopeMatches(item,selection.find(s => s.taskId === taskId)), taskId+' 的范围、版本或执行条件变化，请重新选择。');
    const dispatch = db.prepare('SELECT MAX(id) AS last FROM dispatch_queue WHERE task_id=?').get(taskId);
    return {taskId,title,kind,version,origin:status,localChanges,dispatchId:dispatch.last,state:'pending'};
  });
}

export function startAutoRun(db, input) {
  const ws = workspace(input);
  return withTransaction(db, () => {
    const previous = readRun(db,ws);
    check(previous?.state !== 'active' && !previous?.steps.some(s => s.state === 'running'),
      '本项目已有一轮自动推进或仍有未结束的执行，请先查看进展。');
    const unavailable = dispatcherState(db);
    check(!unavailable,unavailable);
    const steps = selected(db,ws,input.selection);
    const targetConv = input.targetConversationId && conversationExistsLocally(input.targetConversationId)
      ? String(input.targetConversationId).trim()
      : '';
    const runRecord = {id:randomUUID(),workspacePath:ws,state:'active',startedAt:Date.now(),revision:0,steps};
    if (targetConv) runRecord.targetConversationId = targetConv;
    return saveRun(db,runRecord);
  });
}

export function stopAutoRun(db, input) {
  const ws = workspace(input);
  return withTransaction(db, () => {
    const run = readRun(db,ws);
    check(run && run.id === input.runId,'推进记录已变化，请刷新。');
    if (run.state !== 'active') return run;
    run.state = 'stopped';
    for (const s of run.steps) {
      if (['pending','sent'].includes(s.state)) stepState(s,'stopped','用户停止了后续领取。');
    }
    return saveRun(db,run);
  });
}

function prompt(run, step) {
  const request = {workspacePath:run.workspacePath,runId:run.id,taskId:step.taskId};
  const action = {
    plan:'仅只读调研并通过 taskboard_submit_plan 提交方案（方案确认前不改源码）',
    verify:'仅验证或复验原任务：先核实已就绪条件并实跑检查；若需改代码先说明原因另行确认',
    develop:'先核对并保留工作区已有改动，在指定目录完成开发、测试与修复',
  }[step.kind];
  return [
    `本轮自动推进仅处理 ${step.taskId}，第一步调用 taskboard_auto_claim，参数为 ${JSON.stringify(request)}。`,
    `项目：${run.workspacePath}${step.title ? `\n任务：${step.title}` : ''}`,
    '',
    '执行要求：',
    '1. 领取失败、轮次停止或范围不符则立即结束（不改用普通领取，不处理下一项）',
    `2. ${action}`,
    '3. 遇技术选型、需求冲突或外部条件缺失时立即停止并求助：',
    '   - 说明影响、建议与恢复条件',
    '   - 调用 taskboard_flag_human（waitingForHuman=true、稳定 requestKey、具体 waitingReason，选型用 requestType=decision，外部条件用 resource）',
    '4. 完成后调用 taskboard_submit_report 提交真实结果、文件与逐项 itemEvidence',
    '   - 仅在原策略允许且证据齐备时传 autoComplete=true，提交后结束',
  ].join('\n');
}

function currentItem(db, ws, step) {
  const plan = projectWorkPlan(db,{workspacePath:ws});
  return plan.items.find(i => i.taskId === step.taskId);
}

export function claimAutoTask(db, input) {
  const ws = workspace(input);
  return withTransaction(db, () => {
    const run = readRun(db,ws);
    check(run?.state === 'active' && run.id === input.runId, '本轮已停止或已失效，请结束本次执行。');
    const step = run.steps.find(s => s.state === 'sent');
    check(step && step.taskId === input.taskId && Date.now()-step.updatedAt < claimWindow,
      '此任务未派发、已被领取或已超时。');
    check(scopeMatches(currentItem(db,ws,step),step,db), '任务或前置条件已变化，停止本次领取。');
    const result = claimTask(db,{taskId:step.taskId,ifVersion:step.version,workspacePath:ws,
      conversationId:input.conversationId},run.id);
    step.executionId = result.executionId;
    stepState(step,'running');
    saveRun(db,run);
    return {...result,automaticKind:step.kind};
  });
}

function settle(db, run, step) {
  const task = db.prepare('SELECT * FROM tasks WHERE id=? AND workspace_path=?')
    .get(step.taskId,run.workspacePath);
  const execution = db.prepare('SELECT state,report_json IS NOT NULL AS reported FROM executions WHERE id=? AND task_id=?')
    .get(step.executionId,step.taskId);
  if (execution?.state === 'running' && task?.status === 'in_progress') return false;
  if (!task || execution?.state !== 'succeeded') stepState(step,'skipped','执行已中断或任务状态已变化。');
  else if (task.status === 'done') stepState(step,'done','任务已通过原有验收流程。');
  else if (step.kind === 'plan') stepState(step,'plan','已提交方案，等待确认。');
  else if (execution.reported) {
    const proof = acceptanceDetail(db,task);
    const reasons = [...proof.reasons,...proof.holds,...(proof.automaticReasons || [])];
    const note = reasons.length ? reasons.slice(0,3).join('。').slice(0,500) :
      task.quality_gate_status === 'failed' ? '检查未通过，需要核对并修复。' : '报告已提交，仍待验收。';
    stepState(step,'review',note);
  }
  else stepState(step,'skipped','未找到本次执行的报告，请核对任务。');
  return true;
}

function interrupt(db, run, step, message) {
  stepState(step,'error',message);
  for (const other of run.steps) if (other.state === 'pending') stepState(other,'stopped','本轮已中断，未派发。');
  run.state = 'interrupted';
  saveRun(db,run);
}

// Reserve in SQLite before starting a conversation. A successful launch is not an execution or a report.
function reserve(db, ws) {
  return withTransaction(db, () => {
    const run = readRun(db,ws);
    if (!run) return;
    const running = run.steps.find(s => s.state === 'running');
    if (running && !settle(db,run,running)) return;
    if (run.state !== 'active') {
      if (running) saveRun(db,run);
      return;
    }
    const sent = run.steps.find(s => s.state === 'sent');
    if (sent) {
      if (Date.now()-sent.updatedAt >= claimWindow) {
        interrupt(db,run,sent,'派发后五分钟内未领取，已停止后续派发。请先检查会话。');
      } else if (!scopeMatches(currentItem(db,ws,sent),sent,db)) {
        stepState(sent,'skipped','派发后执行条件变化，已取消领取。');
        saveRun(db,run);
      }
      return;
    }
    const queue = run.steps.filter(s => s.state === 'pending');
    const items = queue.length ? projectWorkPlan(db,{workspacePath:ws}).items : [];
    for (const step of queue) {
      const item = items.find(i => i.taskId === step.taskId);
      if (!scopeMatches(item,step,db)) {
        stepState(step,'skipped','版本或执行条件已变化，请重新核对。');
        continue;
      }
      stepState(step,'sent');
      saveRun(db,run);
      const reuseConv = run.targetConversationId && conversationExistsLocally(run.targetConversationId)
        ? String(run.targetConversationId)
        : '';
      const job = reuseConv
        ? {action:'send_message',task_id:step.taskId,workspace_path:ws,target_conversation_id:reuseConv,prompt:prompt(run,step)}
        : {action:'new_conversation',task_id:step.taskId,workspace_path:ws,prompt:prompt(run,step)};
      return {runId:run.id,step,job};
    }
    run.state = 'finished';
    saveRun(db,run);
  });
}

export async function processAutoRuns(db, launch) {
  const list = db.prepare("SELECT value_json FROM board_settings WHERE key LIKE 'automatic-run:%'").all();
  for (const record of list) {
    const snapshot = JSON.parse(record.value_json);
    if (snapshot.state !== 'active' && !snapshot.steps.some(s => s.state === 'running')) continue;
    const ws = snapshot.workspacePath;
    let pending;
    try {
      pending = reserve(db,ws);
      if (pending) {
        const taskRow =
          db
            .prepare('SELECT id, title, model_name, model_tier, reasoning_effort FROM tasks WHERE id = ?')
            .get(pending.step.taskId) || { id: pending.step.taskId, title: pending.step.title };
        await launch(pending.job, taskRow);
      }
    } catch {
      withTransaction(db, () => {
        const run = readRun(db,ws);
        if (run?.id !== snapshot.id || run.state !== 'active') return;
        const step = run.steps.find(s => s.state === 'sent' || s.state === 'running' || s.state === 'pending');
        if (step && (!pending || (step.state === 'sent' && step.taskId === pending.step.taskId)))
          interrupt(db,run,step,pending ? '无法确认会话启动结果，请检查后台服务与会话后重新选择。' : '无法核对本轮执行条件，请检查项目与任务。');
      });
    }
  }
}
