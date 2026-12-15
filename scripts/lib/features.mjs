import { assessmentReader } from './feature-assessment.mjs';
import { consolidateFeatureRows } from './feature-migration.mjs';
import { acceptanceDetail } from './acceptance.mjs';
import { randomUUID } from 'node:crypto';
import { BoardError, withTransaction } from './db.mjs';
import { normalizeWorkspaceUri } from './workspace-discovery.mjs';

export const FEATURE_STATES = ['unavailable', 'blocked', 'pending', 'planned', 'available'];

function check(ok, message, code = 'INVALID_FEATURE') {
  if (!ok) throw new BoardError(code, message);
}

function workspace(value) {
  const ws = normalizeWorkspaceUri(value);
  check(ws, '请选择一个具体项目。');
  return ws;
}

function fields(input) {
  const text = (key, max, required = false) => {
    check(input[key] == null || typeof input[key] === 'string', '记录字段需要填写文本。');
    const value = (input[key] ?? '').trim();
    check((!required || value.length) && value.length <= max, '请检查功能名称、模块、版本和说明长度。');
    return value;
  };
  const status = input.status;
  check(FEATURE_STATES.includes(status), '未知功能状态。');
  const name = text('name', 120, true);
  const module = text('module', 80);
  const build = text('build', 120);
  const evidence = text('evidence', 2000);
  if (status === 'available' || status === 'unavailable') {
    check(build && evidence, '确认可用或不可用时，需填写验证版本和验证依据。');
  }
  if (status === 'blocked') check(evidence, '请说明缺少的外部条件和需要协调的事项。');
  const ids = input.taskIds ?? [];
  check(Array.isArray(ids) && ids.every(i => typeof i === 'string' && i.trim()), '请检查关联任务编号。');
  const prototypeRefs = input.prototypeRefs ?? [];
  check(Array.isArray(prototypeRefs) && prototypeRefs.length <= 100 &&
    prototypeRefs.every(ref => typeof ref === 'string' && ref.length > 0 && ref.length <= 1024), '请检查原型来源。');
  return { name, module, build, status, evidence, prototypeRefs: [...new Set(prototypeRefs)], sourceRef: text('sourceRef', 1024), taskIds: [...new Set(ids.map(i => i.trim()))] };
}

function linkedTasks(db, ws, ids) {
  if (!ids.length) return new Map();
  const tasks = db.prepare(`SELECT *
    FROM tasks WHERE workspace_path=? AND status <> 'archived' AND id IN (SELECT value FROM json_each(?))`).all(ws, JSON.stringify(ids));
  return new Map(tasks.map(t => [t.id, t]));
}

function decode(row, tasks, readAssessment) {
  const data = JSON.parse(row.data);
  const assessment = readAssessment(row.workspace_path, data.assessment);
  if (assessment) {
    for (const id of data.taskIds) {
      const task = tasks.get(id);
      const version = assessment.linkedVersions?.[id];
      if (task && version === task.version && task.workspace_path === row.workspace_path) continue;
      assessment.outdated = true;
      assessment.changes.push({kind:'task',file:id,from:assessment.linkedStates?.[id],to:task?.status,
        detail:task ? '版本 '+(version ?? '未知')+' → '+task.version : '任务已移除或归档'});
    }
  }
  const stale = data.status === 'available' && data.taskIds.some(id => {
    const task = tasks.get(id);
    return !task || task.status !== 'done' || task.workspace_path !== row.workspace_path || task.version !== data.versions[id];
  });
  return { id: row.id, workspacePath: row.workspace_path, version: row.version, updatedAt: row.updated_at,
    ...data, assessment, checks: data.taskIds.flatMap(taskId => {
      const task = tasks.get(taskId);
      if (!task || task.workspace_path !== row.workspace_path) return [];
      return JSON.parse(task.dod_json).map(item => ({ taskId, text: item.text, checked: !!item.checked }));
    }), stale, status: stale ? 'pending' : data.status };
}

export function listFeatures(db, filter = {}) {
  const ws = filter.workspacePath && filter.workspacePath !== '__ALL__' ? workspace(filter.workspacePath) : '';
  const rows = db.prepare(`SELECT * FROM feature_records ${ws ? 'WHERE workspace_path=?' : ''}
    ORDER BY updated_at DESC, id`).all(...(ws ? [ws] : []));
  if (!rows.length) return [];
  const tasks = db.prepare(`SELECT id, version, workspace_path, status, dod_json FROM tasks
    WHERE status <> 'archived' AND id IN (
      SELECT j.value FROM feature_records f, json_each(f.data, '$.taskIds') j
      ${ws ? 'WHERE f.workspace_path=?' : ''}
    )`).all(...(ws ? [ws] : []));
  const index = new Map(tasks.map(t => [t.id, t]));
  const readAssessment = assessmentReader();
  return rows.map(r => decode(r, index, readAssessment)).filter(f =>
    (!filter.module || f.module === filter.module) && (!filter.status || f.status === filter.status));
}

export function saveFeature(db, input, origin = 'agent') {
  const ws = workspace(input.workspacePath);
  const next = fields(input);
  return withTransaction(db, () => {
    const current = input.id && db.prepare('SELECT * FROM feature_records WHERE id=? AND workspace_path=?').get(input.id, ws);
    check(!input.id || (current && current.version === input.ifVersion), '记录已变化，请刷新后重新打开。', 'FEATURE_CONFLICT');
    const previous = current && JSON.parse(current.data);
    const organizing = origin === 'organize';
    check(!organizing || (!current && next.status === 'pending' && next.sourceRef), '自动整理只可新增待验证的功能。');
    next.sourceRef = previous?.sourceRef || (origin === 'ui' || organizing ? next.sourceRef : '');
    next.prototypeRefs = previous?.prototypeRefs || (organizing ? next.prototypeRefs : []);
    const confirmed = status => ['available', 'unavailable'].includes(status);
    if (next.sourceRef && !current) {
      const linked = db.prepare(`SELECT id FROM feature_records WHERE workspace_path=?
        AND json_extract(data,'$.sourceRef')=?`).get(ws, next.sourceRef);
      check(!linked, '该来源已有对应功能，请刷新后查看。', 'FEATURE_DUPLICATE');
    }
    if (origin === 'agent') {
      check(!confirmed(next.status) && !confirmed(previous?.status), '请在总览核对验证记录后确认可用性。');
    }
    const duplicate = db.prepare(`SELECT id FROM feature_records WHERE workspace_path=? AND module=?
      AND name=?`).get(ws, next.module, next.name);
    check(!duplicate || duplicate.id === current?.id, '该项目的同一模块已有此功能，请编辑原记录。', 'FEATURE_DUPLICATE');
    const tasks = linkedTasks(db, ws, next.taskIds);
    check(tasks.size === next.taskIds.length, '关联任务不存在、已归档或属于其他项目。');
    if (next.status === 'available') {
      for (const t of tasks.values()) {
        const result = acceptanceDetail(db, t);
        check(t.status === 'done' && !t.waiting_human && !result.holds.length &&
          (!result.applicable || result.verdict === 'passed') &&
          !JSON.parse(t.tags_json).includes('功能不可用') && !JSON.parse(t.dod_json).some(i => !i.checked) &&
          t.quality_gate_status !== 'failed' && t.review_verdict !== 'request_changes',
          t.id + ' 尚未完成验收或仍标有不可用，请先处理。');
      }
    }
    const id = current?.id || randomUUID();
    const version = (current?.version || 0) + 1;
    const at = Date.now();
    const versions = Object.fromEntries([...tasks].map(([key, task]) => [key, task.version]));
    if (previous && confirmed(next.status) && next.evidence === previous.evidence) {
      const sameScope = ['name', 'module', 'build', 'status'].every(k => next[k] === previous[k]);
      const sameTasks = next.taskIds.length === previous.taskIds.length &&
        next.taskIds.every(key => versions[key] === previous.versions[key]);
      check(sameScope && sameTasks, '状态、范围或关联任务有变化，请补充本次实测依据。');
    }
    const history = previous ? [{ ...fields(previous), at: current.updated_at, origin: previous.origin },
      ...previous.history].slice(0, 10) : [];
    const assessment = previous && previous.module === next.module && previous.name === next.name &&
      previous.taskIds.length === next.taskIds.length && previous.taskIds.every(id => next.taskIds.includes(id))
      ? previous.assessment : undefined;
    const data = JSON.stringify({ ...next, assessment, versions, origin, history, priorChecks: previous?.priorChecks || [] });
    const values = [next.module, next.name, data, at, version, id, ws];
    if (current) {
      const result = db.prepare(`UPDATE feature_records SET module=?, name=?, data=?, updated_at=?,
        version=? WHERE id=? AND workspace_path=? AND version=?`).run(...values, current.version);
      check(result.changes, '记录已变化，请刷新后重试。', 'FEATURE_CONFLICT');
    } else {
      db.prepare(`INSERT INTO feature_records(module,name,data,updated_at,version,id,workspace_path)
        VALUES(?,?,?,?,?,?,?)`).run(...values);
    }
    return { id, version };
  });
}

export function restoreFeatures(db, records) {
  const restoredIds = new Map();
  for (const row of consolidateFeatureRows(records)) {
    const data = JSON.parse(row.data);
    const record = fields(data);
    const ws = workspace(row.workspace_path);
    const existing = db.prepare('SELECT * FROM feature_records WHERE workspace_path=? AND module=? AND name=?')
      .get(ws, record.module, record.name);
    const id = existing?.id || randomUUID();
    restoredIds.set(row.id, id);
    if (existing) continue;
    const history = [{ ...record, at: Number(row.updated_at), origin: 'backup' },
      ...(Array.isArray(data.history) ? data.history : []).slice(0, 9).map(h => ({ ...fields(h), at: Number(h.at), origin: 'backup' }))];
    if (record.status === 'available') {
      record.status = 'pending';
      record.evidence = '从备份恢复，请重新验证。原依据见历史记录。';
    }
    const priorChecks = (data.priorChecks || []).map(h => ({
      ...fields(h), context: String(h.context || ''), at: Number(h.at), origin: 'backup',
    }));
    const restored = { ...record, history, priorChecks, origin: 'backup', versions: {} };
    db.prepare(`INSERT INTO feature_records(id,workspace_path,module,name,data,updated_at,version)
      VALUES(?,?,?,?,?,?,1)`).run(id, ws, record.module, record.name, JSON.stringify(restored), Date.now());
  }
  return restoredIds;
}
