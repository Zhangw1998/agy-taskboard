import { readRun } from './auto-state.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BoardError } from './db.mjs';
import { loadProjectConfig } from './project-config.mjs';

export function readAcceptance(db, id) {
  const record = db.prepare('SELECT data FROM task_acceptance WHERE task_id = ?').get(id);
  return record ? JSON.parse(record.data) : { strict: false, requests: [], run: null };
}

function save(db, id, state) {
  db.prepare('INSERT OR REPLACE INTO task_acceptance(task_id, data) VALUES (?, ?)').run(id, JSON.stringify(state));
  const open = state.requests.filter(r => r.state === 'open');
  if (state.requests.length) {
    db.prepare('UPDATE tasks SET waiting_human = ?, waiting_reason = ? WHERE id = ?')
      .run(open.length ? 1 : 0, open.map(r => r.reason).join('；') || null, id);
  }
}

function policy(row) {
  const map = JSON.parse(row.worktree_map_json || 'null');
  const root = map?.repos?.length ? map.rootWorktreeDir : '';
  const config = loadProjectConfig(row.workspace_path, root);
  const tags = JSON.parse(row.tags_json || '[]').map(t => t.toLowerCase());
  const active = def => !def.whenTags?.length || def.whenTags.some(t => tags.includes(t));
  const rules = config.acceptance;
  const strict = Boolean(rules && active(rules));
  const required = config.qualityGates.filter(g => g.required && active(g)).map(g => g.id);
  if (strict) required.push(...rules.requiredGates);
  const issues = [];
  if (config.parseError) issues.push('项目配置解析失败');
  if (strict && !rules.requiredGates.length) issues.push('未声明必需门禁');
  if (config.qualityGates.length !== new Set(config.qualityGates.map(g => g.id)).size) issues.push('门禁编号重复');
  if (root && !fs.existsSync(root)) issues.push('工作目录缺失');
  return { config, map, required: [...new Set(required)], issues, strict };
}

export function startCycle(db, row) {
  const state = readAcceptance(db, row.id);
  const p = policy(row);
  state.strict ||= p.strict;
  if (!state.run && !state.strict && !state.requests.length && !p.required.length) return;
  state.run = null;
  save(db, row.id, state);
}

export function coordinate(db, row, input) {
  const state = readAcceptance(db, row.id);
  const key = String(input.requestKey || 'default').trim();
  if (!key || key.length > 100) throw new BoardError('INVALID_INPUT', '协调编号须为 1–100 个字符。');
  let request = state.requests.find(r => r.key === key && r.state !== 'closed');
  if (input.waitingForHuman === true) {
    const reason = String(input.waitingReason || '').trim();
    if (!reason) throw new BoardError('INVALID_INPUT', '请说明需协调的条件。');
    if (!request) {
      request = { key, openedAt: Date.now() };
      state.requests.push(request);
    }
    if (input.requestType !== undefined) {
      if (!['resource','decision'].includes(input.requestType))
        throw new BoardError('INVALID_INPUT', '请选择需要确认的决定或需要提供的条件。');
      request.type = input.requestType;
    }
    const step = readRun(db,row.workspace_path)?.steps.find(s => s.taskId === row.id && s.state === 'running');
    if (step) request.originalAction = step.kind;
    delete request.answer;
    Object.assign(request, { reason, state: 'open', updatedAt: Date.now() });
  } else if (input.waitingForHuman === false && request) {
    if (request.type === 'decision' && input.decisionText !== undefined) {
      const answer = String(input.decisionText || '').trim();
      if (!answer || answer.length > 2000) throw new BoardError('INVALID_INPUT','请填写实际决定，最多 2000 字。');
      request.answer = answer;
    }
    request.state = 'ready';
    request.updatedAt = Date.now();
    state.run = null;
  } else if (state.requests.some(r => r.state !== 'closed')) {
    throw new BoardError('REQUEST_OPEN', '请指定待复验的 requestKey，不能直接清除未解决的协调请求。');
  } else return;
  save(db, row.id, state);
}

// HEAD alone misses staged edits, local changes and new files.
function gitStamp(cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, stdio: ['ignore','pipe','pipe'], maxBuffer: 64 * 1024 * 1024 });
  const head = git('rev-parse', '--verify', 'HEAD').toString().trim();
  const hash = createHash('sha256');
  hash.update(git('diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--', '.'));
  const files = git('ls-files', '--others', '--exclude-standard', '-z', '--', '.').toString().split('\0');
  for (const name of files) {
    if (!name || name.startsWith('.worktrees/')) continue;
    const file = path.resolve(cwd, name);
    const stat = fs.lstatSync(file);
    const digest = createHash('sha256');
    if (stat.isSymbolicLink()) digest.update(fs.readlinkSync(file));
    else if (stat.isFile()) {
      const fd = fs.openSync(file, 'r');
      try {
        const buffer = Buffer.allocUnsafe(65536);
        let n;
        while ((n = fs.readSync(fd, buffer)) > 0) digest.update(buffer.subarray(0, n));
      } finally { fs.closeSync(fd); }
    } else throw new Error('unsupported file');
    hash.update(JSON.stringify([name, stat.mode, digest.digest('hex')]));
  }
  return { head, tree: hash.digest('hex') };
}

function stamp(row, p) {
  try {
    const roots = p.map?.repos?.length ? p.map.repos.map(r => r.worktreePath) : [row.workspace_path];
    const items = JSON.parse(row.dod_json).map(d => [d.id, d.text]);
    const contract = [row.id, row.title, row.prompt, row.description, row.spec_path, row.tags_json,
      row.plan_markdown, row.track, items, p.config.acceptance, p.config.qualityGates];
    const requirements = createHash('sha256').update(JSON.stringify(contract)).digest('hex');
    return JSON.stringify({ repos: roots.map(gitStamp), requirements });
  } catch { return null; }
}

export function beforeChecks(db, row) {
  const p = policy(row);
  const strict = p.strict || readAcceptance(db, row.id).strict;
  return { strict, stamp: strict || p.required.length ? stamp(row, p) : null, runId: randomUUID() };
}

export function collectProof(db, row, checklist, input, gates, before, at) {
  const p = policy(row);
  const state = readAcceptance(db, row.id);
  state.strict ||= before.strict || p.strict;
  const items = [];
  if (state.strict || p.required.length) {
    const evidence = Array.isArray(input.itemEvidence) ? input.itemEvidence : [];
    const unique = new Set();
    for (const item of checklist) {
      const supplied = evidence.filter(e => e?.itemId === item.id);
      const proof = supplied.length === 1 ? supplied[0] : null;
      const gate = gates.results.find(g => g.id === proof?.gateId);
      const detail = typeof proof?.detail === 'string' ? proof.detail.trim().slice(0, 1500) : '';
      const valid = !!detail && !unique.has(detail) && p.required.includes(gate?.id) && gate.passed && gate.exitCode === 0;
      if (valid) unique.add(detail);
      // Ordinary bulk checks remain useful for manual review, but aren't machine evidence.
      if (valid || state.strict) {
        item.checked = valid;
        item.evidence = valid ? detail : undefined;
        item.checkedAt = valid ? at : undefined;
        item.checkedBy = valid ? 'agent' : undefined;
      }
      items.push({ id: item.id, text: item.text, gateId: gate?.id, detail, passed: valid });
    }
  } else {
    for (const item of checklist) items.push({ id: item.id, text: item.text, detail: item.evidence, passed: item.checked });
  }
  // A command that edits the checkout did not validate a stable revision.
  const stableStamp = before.stamp && before.stamp === stamp(row, p) ? before.stamp : null;
  const run = { runId: before.runId, stamp: stableStamp, at, items, gates: gates.results.map(
    ({ id, name, required, passed, exitCode, timedOut, command, durationMs }) =>
      ({ id, name, required, passed, exitCode, timedOut, command, durationMs })) };
  state.run = run;
  const result = evaluate(row, state, p, checklist);
  run.verdict = result.verdict;
  run.required = result.required;
  if (result.verdict === 'passed' && checklist.every(c => c.checked)) {
    for (const req of state.requests) {
      if (req.state === 'ready') Object.assign(req, { state: 'closed', closedAt: at, runId: run.runId });
    }
  }
  save(db, row.id, state);
  return run;
}

function evaluate(row, state, p, checklist) {
  const { run, requests } = state;
  const strict = state.strict || p.strict;
  const missing = [];
  const failed = [];
  const automaticReasons = [];
  if (!strict && !p.required.length) automaticReasons.push('缺少适用的必需门禁，请配置验证后重试或在看板人工验收。');
  if (strict || p.required.length) {
    const proofIssues = strict ? missing : automaticReasons;
    missing.push(...p.issues);
    if (strict && !p.strict) missing.push('原有验收配置或标签缺失');
    if (!run?.stamp || stamp(row, p) !== run.stamp) proofIssues.push('缺少当前 Git 版本与需求对应的验证记录');
    if (new Set(checklist.map(i => i.id)).size !== checklist.length) missing.push('清单编号重复');
    for (const item of checklist) {
      if (!item.checked || !run?.items.some(x => x.id === item.id && x.passed && x.text === item.text))
        proofIssues.push('缺少逐项证据：' + item.text);
    }
  }
  const required = new Set([...p.required, ...(run?.gates || []).filter(g => g.required).map(g => g.id)]);
  for (const id of required) {
    const gate = run?.gates.find(g => g.id === id);
    if (!gate || gate.timedOut || !Number.isInteger(gate.exitCode)) missing.push('门禁未有效执行：' + id);
    else if (!gate.passed || gate.exitCode !== 0) failed.push('门禁失败：' + id);
  }
  if (!strict && !p.required.length && p.config.parseError) missing.push('项目配置解析失败，请修复后重新验证');
  const applicable = strict || required.size > 0 || !!p.config.parseError;

  const verified = run && !missing.length && checklist.every(i => i.checked);
  const verdict = failed.length ? 'failed' : verified ? 'passed' : 'pending';
  return { strict, applicable, automaticReasons, required: [...required], run, requests, verdict, reasons: [...failed, ...missing] };
}

export function acceptanceDetail(db, row) {
  const state = readAcceptance(db, row.id);
  if (row.status === 'done' && state.run) {
    return { ...state, applicable: state.strict || state.run.required.length > 0,
      required: state.run.required, verdict: state.run.verdict, reasons: [], holds: [] };
  }
  const p = policy(row);
  const checklist = JSON.parse(row.dod_json || '[]');
  const result = evaluate(row, state, p, checklist);
  const holds = state.requests.filter(r => r.state !== 'closed').map(r =>
    (r.state === 'ready' ? '待复验：' : '待协调：') + r.reason);
  if (result.strict) {
    if (row.track === 'slow' && !row.plan_approved) holds.push('方案待确认');
    if (row.review_verdict === 'request_changes') holds.push('复审要求修改');
    const deps = db.prepare("SELECT t.id FROM task_dependencies d JOIN tasks t ON t.id=d.depends_on_id WHERE d.task_id=? AND t.status <> 'done'").all(row.id);
    if (deps.length) holds.push('前置未完成：' + deps.map(d => d.id).join('、'));
  }
  return { ...result, holds };
}

export function assertCompletion(db, row, { automatic = false } = {}) {
  const result = acceptanceDetail(db, row);
  const reasons = [...result.holds, ...result.reasons];
  if (automatic) {
    reasons.push(...(result.automaticReasons || []));
    if (row.waiting_human) reasons.push('仍有待协调事项');
  }
  if (result.applicable && row.status !== 'review') reasons.push('请先提交执行报告进入待确认');
  if (reasons.length) throw new BoardError('ACCEPTANCE_BLOCKED', reasons.join('；'), { reasons });
  if (!result.strict && !automatic) return undefined;
  return JSON.parse(result.run.stamp).repos.map(repo => repo.head);
}
