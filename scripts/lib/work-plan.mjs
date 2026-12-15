import { autoInfo } from './auto-state.mjs';
import { runGit } from './worktree.mjs';

// Recommendations never claim work or replace the task's own approval and acceptance checks.
const unique = values => [...new Set(values)];
const gap = f => ['partial', 'missing'].includes(f.assessment?.stage);
const stale = f => f.stale || f.assessment?.outdated;
const current = f => !stale(f) && f.assessment?.stage !== 'hidden' && f.status !== 'available';
const intersects = (a, b) => a.some(id => b.includes(id));
const actionable = new Set(['develop', 'verify', 'plan', 'recheck']);
const priority = { urgent: 0, normal: 1, low: 2 };
const order = { develop: 0, verify: 1, plan: 2, recheck: 3, decide: 4, wait: 5, active: 6 };
const decisionOwner = owner => /^(你来决定|你|用户|产品|产品负责人|业务负责人|技术选型|产品经理|owner|product)$/i.test(owner.trim());

function evidenceIssues(features) {
  const failed = features.filter(f => f.assessment?.tests?.failed).map(f => f.name);
  const screens = unique(features.flatMap(f => f.assessment?.visual?.failed || []));
  return [
    failed.length && '相关测试失败 · ' + failed.join('、'),
    screens.length && '画面对比未达标 · ' + screens.slice(0, 5).join('、') + (screens.length > 5 ? ' 等 ' + screens.length + ' 项' : ''),
  ].filter(Boolean);
}

function taskStep(t, features, work, needs, needsCheck) {
  const step = (kind, reason, next) => ({ kind, reason, next });
  const first = t.firstUnchecked;
  const check = features.find(f => f.assessment?.next)?.assessment.next;
  const issues = evidenceIssues(features);
  const direct = needs.filter(n => n.taskId === t.id);
  if (t.awaitingPlanApproval)
    return step('decide', '方案已提交，等待确认', '核对方案的影响、选型和验收要求，确认后再开发。');
  if (direct.some(n => n.type === 'decision')) return blockedStep(direct);
  if (t.waitingHuman || direct.length)
    return step('wait', direct[0]?.request || t.waitingReason || '等待人工协调', '条件满足后在原任务标记就绪，再复验相关步骤。');
  if (!t.dependenciesMet)
    return step('wait', '前置任务未完成 · ' + t.dependencyIds.join('、'), '先推进前置任务，条件满足后重新检查。');
  if (t.assigned || t.status === 'in_progress')
    return step('active', t.assigned ? '已绑定执行会话' : '任务已在进行中', '查看当前执行记录，避免重复领取。');
  if (t.needsPlan)
    return step('plan', '这项工作需要先确认方案', '整理涉及文件、技术选择、待确认条件和验证方法，提交方案后等待确认。');
  if (features.some(f => f.status === 'blocked') && needs.length) return blockedStep(needs);
  if (t.needsRetest) {
    const decisions = t.requests?.filter(r => r.state === 'ready' && r.type === 'decision' && r.answer &&
      r.originalAction === 'develop') || [];
    if (decisions.length && t.status === 'pending') {
      if (needs.length) return blockedStep(needs);
      if (needsCheck || features.some(stale)) return step('recheck', '已有答复，任务依据发生变化', '先核对答复和最新实现。');
      return step('develop','已记录决定，核实后继续原开发任务','按已确认内容继续并重新验证 · '+decisions.map(r=>r.answer).join('、'));
    }
    const ready = t.requests?.filter(r => r.state === 'ready').map(r => r.reason).join('、');
    return { ...step('verify', '原任务已标记条件就绪，尚未复验',
      '核实原请求中的条件，复验相关步骤并记录结果。'), readyRequest:ready };
  }
  if (needs.length) return blockedStep(needs);
  if (features.some(stale) || needsCheck)
    return step('recheck', '依据或关联任务已变化', '先核对最新代码、任务范围与测试结果，再决定是否继续开发。');
  if (t.failedCheck || t.unavailable || features.some(f => f.status === 'unavailable'))
    return step('develop', t.failedCheck ? '检查失败或复审要求修改' : '已报告功能不可用', '先复现问题，核实原因后修复并重跑相关检查。');
  if (issues.length) return step('recheck', issues.join('。'), '先核实差异与本任务的关系。' + (check || first || '确认原因后再决定是否修改。'));
  if (t.status === 'review' && (work.length || features.some(gap) || first))
    return step('recheck', work[0]?.reason || '提交后仍有未核实的要求', work[0]?.acceptance || first || check || '逐项核对实现与验收要求。');
  if (t.status === 'review' || t.tags.includes('待验证') || t.tags.includes('测试/验收'))
    return step('verify', '待核对本次实现和验收证据', first || check || '核对当前版本和原任务的验收要求，补做缺少的验证。');
  if (features.some(f => f.assessment?.stage === 'connected') && !features.some(gap) && !t.externalBug)
    return step('recheck', '已有主流程实现，任务范围可能有重叠', first || check || '先确认尚缺的行为，避免重复开发。');
  return step('develop', t.externalBug ? '已登记外部缺陷' : '前置条件已满足，暂无已知阻碍',
    first || work[0]?.acceptance || check || '先检查现有实现与验收要求，再按原任务推进。');
}

function blockedStep(needs) {
  const decision = needs.find(n => n.type === 'decision');
  const n = decision || needs[0];
  return { kind: decision ? 'decide' : 'wait', reason: n.owner + ' · ' + n.request,
    next: decision ? '确认范围或方案后再推进受影响的部分。' : '协调所需条件，取得依据后复验。' };
}

function featureStep(f, pending, needs) {
  const a = f.assessment;
  if (needs.length) return blockedStep(needs);
  if (stale(f) || pending.has(f.id)) {
    const refs = unique((a?.changes || []).map(c => c.file?.split('/').pop()).filter(Boolean));
    return {kind:'recheck',reason:pending.get(f.id)?.reason || '功能依据发生变化',
      next:'重新核对' + (refs.slice(0,3).join('、') || '关联任务、源码和验证结果') + '，保留仍然有效的判断。'};
  }
  const issues = evidenceIssues([f]);
  if (f.status === 'unavailable') return {kind:'recheck',reason:f.evidence || '曾确认不可用',
    next:'按记录版本复现并核对已有修复任务。'};
  if (issues.length) return {kind:'recheck',reason:issues.join('。'),next:a.next};
  if (a?.stage === 'connected' && f.status === 'pending')
    return {kind:'verify',reason:a.tests?.total ? '主流程已有实现，需核对实际可用性' : '主流程已有实现，缺少当前测试报告',next:a.next};
  return {kind:'recheck',reason:gap(f) ? '需要先核对现有任务' : f.evidence || '现有资料不足以确定开发范围',
    next:gap(f) ? '核对已有任务和历史结果，合并重复工作后再安排。' : a?.next || '先从需求、原型和代码确认当前进度。'};
}

function compare(a, b) {
  const rank = item => !actionable.has(item.kind) ? 9 :
    !item.taskId ? 5 : item.urgentIssue ? 0 : item.retest ? 1 : item.kind === 'recheck' ? 3 : 2;
  return rank(a) - rank(b) || priority[a.priority] - priority[b.priority] ||
    b.unblocks.length - a.unblocks.length || order[a.kind] - order[b.kind] ||
    a.title.localeCompare(b.title, 'zh') || (a.taskId || '').localeCompare(b.taskId || '');
}

export function projectPlan(db, context, module) {
  const { ws, tasks, features, check } = context;
  const plan = buildWorkPlan(tasks, features, check, module);
  plan.automatic = autoInfo(db,ws);
  const conflicts = new Set(db.prepare("SELECT task_id FROM dispatch_queue WHERE workspace_path=? AND status IN ('pending','processing')")
    .all(ws).map(r => r.task_id));
  const scheduled = new Set(db.prepare("SELECT id FROM tasks WHERE workspace_path=? AND cron_expr IS NOT NULL AND cron_expr <> ''").all(ws).map(r=>r.id));
  const versions = new Map(tasks.map(t=>[t.id,t.version]));
  for (const item of plan.items.filter(i => i.taskId)) {
    item.version = versions.get(item.taskId);
    item.automatic = item.canStart && ['plan','develop','verify'].includes(item.kind) &&
      (item.status === 'pending' || (item.status === 'review' && item.kind === 'verify' && item.retest)) &&
      !scheduled.has(item.taskId) && !conflicts.has(item.taskId);
  }
  const coding = plan.items.filter(item => item.taskId && item.kind === 'develop');
  if (!coding.length) return plan;
  const diff = runGit(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--relative', '--no-renames', '-z', 'HEAD', '--'], ws);
  if (!diff.ok || !diff.stdout) return plan;
  const changed = new Set(diff.stdout.split('\0').filter(Boolean));
  const descriptions = new Map(db.prepare("SELECT id,description FROM tasks WHERE workspace_path=? AND status IN ('pending','review')")
    .all(ws).map(r => [r.id, r.description]));
  for (const item of coding) {
    const body = descriptions.get(item.taskId) || '';
    const paths = [...body.matchAll(/\x60([^\x60\r\n]+)\x60/g)].map(m => m[1].replace(/^\.\//,''));
    const overlap = unique(paths.filter(p => changed.has(p)));
    if (overlap.length) {
      item.localChanges = overlap;
      item.reason = '涉及的文件已有本地修改，先核对范围并保留现有改动。';
    }
  }
  return plan;
}

export function buildWorkPlan(tasks, features, report, module) {
  const open = tasks.filter(t => t.status !== 'done' && t.status !== 'archived');
  const work = report?.outdated ? [] : report?.work || [];
  const pending = new Map((report?.pending || []).map(r => [r.id, r]));
  const affectedTasks = new Set([...pending.values()].flatMap(r => (r.tasks || []).map(t => t.id)));
  const byId = new Map(features.map(f => [f.id, f]));
  const represented = new Set();
  const items = [], needs = [];
  const add = (owner, request, type, featureIds, taskId) => {
    if (!request) return;
    const existing = needs.find(n => n.request === request && n.taskId === taskId);
    if (existing) {
      existing.featureIds = unique([...existing.featureIds, ...featureIds]);
      if (type === 'decision') existing.type = type;
      return;
    }
    needs.push({id:needs.length, owner, request, type, featureIds, taskId});
  };
  for (const c of report?.outdated ? [] : report?.coordination || []) {
    const ids = c.features.filter(id => byId.has(id) && current(byId.get(id)));
    if (ids.length) add(c.owner, c.request, c.type || (decisionOwner(c.owner) ? 'decision' : 'resource'), ids);
  }
  for (const f of features) {
    if (f.status === 'blocked') add('需协调', f.evidence, 'resource', [f.id]);
    if (current(f) && f.assessment?.stage === 'scope') add('你来决定', f.assessment.next, 'decision', [f.id]);
  }
  for (const w of work.filter(w => w.kind === 'decision')) {
    if (!needs.some(n => n.type === 'decision' && intersects(n.featureIds, w.features)))
      add('你来决定', w.reason, 'decision', w.features);
  }
  // A separate scope decision must not block unrelated work on the same settings screen.
  const choices = new Set(work.filter(w => w.kind === 'decision').flatMap(w => w.features));
  const otherWork = new Set(work.filter(w => w.kind !== 'decision').flatMap(w => w.features));
  const related = (ids, taskId, decision = false) => needs.filter(n => {
    if (n.taskId) return n.taskId === taskId;
    return ids.some(id => n.featureIds.includes(id) && (!choices.has(id) || !otherWork.has(id) ||
      (n.type === 'decision') === decision));
  });
  function entry(base, ids, requests, step) {
    const modules = unique([...(base.taskId ? [base.module] : []), ...ids.map(id => byId.get(id)?.module)].map(s => s || '__UNASSIGNED__'));
    if (module && !modules.some(m => m.toLowerCase() === module.toLowerCase())) return;
    items.push({priority:'normal', unblocks:[], ...base, ...step, modules, featureIds:ids,
      needIds:requests.map(n => n.id), canStart:actionable.has(step.kind)});
  }
  const dependents = new Map();
  for (const task of open) for (const id of task.dependencyIds) {
    if (!dependents.has(id)) dependents.set(id, []);
    dependents.get(id).push(task.id);
  }
  for (const t of open) {
    // A task named in a missing-work proposal only describes adjacent scope.
    const linked = work.filter(w => ['reuse','extend'].includes(w.kind) && w.tasks.includes(t.id));
    const ids = unique([...features.filter(f => f.taskIds.includes(t.id) || (t.inventoryRef &&
      (t.inventoryRef === f.sourceRef || t.inventoryRef === 'feature:' + f.id))).map(f => f.id),
      ...linked.flatMap(w => w.features)]);
    ids.forEach(id => represented.add(id));
    const contacts = t.requests?.filter(r => r.state === 'open') || [];
    for (const req of contacts) add('任务协调', req.reason, req.type || 'resource', ids, t.id);
    if (t.waitingHuman && !contacts.length) add('任务协调', t.waitingReason || '请核对任务中的协调请求。', 'resource', ids, t.id);
    if (t.awaitingPlanApproval) add('你来决定', '确认方案 · ' + t.title, 'decision', ids, t.id);
    const requests = related(ids, t.id);
    const matched = ids.map(id => byId.get(id)).filter(Boolean);
    const needsCheck = affectedTasks.has(t.id) || ids.some(id => pending.has(id));
    const step = taskStep(t, matched, linked, requests, needsCheck);
    const unblocks = dependents.get(t.id) || [];
    entry({source:'task', taskId:t.id, title:t.title, module:t.module, status:t.status, priority:t.priority,
      dependencies:t.dependencyIds, unblocks, retest:t.needsRetest, urgentIssue:t.unavailable || t.failedCheck ||
        (t.externalBug && t.priority === 'urgent'), assigned:t.assigned, planApproval:t.awaitingPlanApproval}, ids, requests, step);
  }
  for (const w of work.filter(w => ['missing','decision'].includes(w.kind))) {
    const ids = w.features.filter(id => byId.has(id) && current(byId.get(id)));
    if (!ids.length) continue;
    ids.forEach(id => represented.add(id));
    const requests = related(ids, undefined, w.kind === 'decision');
    const step = requests.length ? blockedStep(requests) :
      {kind:'recheck',reason:w.reason,next:'先核对是否已有任务覆盖，再按授权补充任务。' + w.acceptance};
    entry({source:'proposal',title:w.title,relatedTasks:w.tasks,acceptance:w.acceptance},ids,requests,step);
  }
  for (const f of features) {
    if (represented.has(f.id) || (!stale(f) && (f.assessment?.stage === 'hidden' ||
        (f.status === 'available' && !evidenceIssues([f]).length)))) continue;
    const requests = related([f.id]);
    entry({source:'feature',title:f.name},[f.id],requests,featureStep(f,pending,requests));
  }
  items.sort(compare);
  const used = new Set(items.flatMap(i => i.needIds));
  return {items,needs:needs.filter(n => used.has(n.id)),first:items.find(i => i.canStart) || null};
}
