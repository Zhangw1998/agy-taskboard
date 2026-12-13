import { createHash } from 'node:crypto';

const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');

export function taskHint(t) {
  if (t.waitingHuman) return [t.waitingReason || '等待人工协调', t.dependencyIds?.length && '前置任务 ' + t.dependencyIds.join('、')].filter(Boolean).join(' · ');
  if (t.awaitingPlanApproval) return '等待方案确认';
  if (t.dependencyIds?.length) return '前置任务 ' + t.dependencyIds.join('、');
  if (t.failedCheck) return '检查未通过，核对失败记录';
  if (t.externalBug || t.unavailable) return '核对缺陷并复测';
  if (t.needsRetest) return '条件已就绪，需要复验';
  if (t.needsVerification || t.status === 'review') return '核对验收证据';
  return t.status === 'in_progress' ? '进行中' : '待处理';
}

const plans = {
  fix: ['修复', '已登记不可用，按原验证条件复现并修复。',
    '记录原版本的复现步骤、预期与实际结果', '相同条件下复测通过，并附回归结果'],
  build: ['实现', '已登记尚未开发，先核实范围和现有实现。',
    '按需求验证核心操作和失败分支', '记录实测版本、操作结果和报告位置'],
  mock: ['核查模拟实现', '仅命中模拟代码，需核实实际入口使用的实现。',
    '追踪入口到实际调用，列出模拟与真实实现的切换条件', '给出实际运行证据或具体缺口，不以模拟结果代替实测'],
  inspect: ['核查实现', '未找到直接源码线索，可能存在别名、复用或扫描遗漏。',
    '核对规格、入口、别名及跨模块复用路径', '列出实现位置或未找到的范围，证据不足时记录待确认项'],
  verify: ['验证', '已有实现线索，仍需可核对的验证依据。',
    '从实际入口执行核心操作，逐项对照预期结果', '记录版本、运行条件、结果和可复查的证据位置'],
};

export function analyzeGap(root, row, feature, matches, body) {
  const fromDraft = t => t.inventoryRef === row.sourceRef || (feature && t.inventoryRef === 'feature:' + feature.id);
  const linked = t => fromDraft(t) || feature?.taskIds.includes(t.id);
  const open = matches.filter(t => t.status !== 'done');
  const confirmed = open.filter(linked);
  const active = confirmed.length ? confirmed : open;
  const related = active.map(t => ({ id: t.id, title: t.title, linked: !!linked(t), hint: taskHint(t) }));
  const blocked = feature?.status === 'blocked';
  const attention = active.some(t => t.needsAttention);
  if (blocked || attention) {
    return { kind: 'coordinate', reason: blocked ? feature.evidence :
      (confirmed.length ? '先处理原任务的协调事项。' : '可能相关的任务需要协调，请先核对关联。'), related };
  }
  if (active.length) {
    return { kind: confirmed.length ? 'continue' : 'review',
      reason: confirmed.length ? '已有未完成任务，继续处理原卡。' : '可能已有未完成任务，请核对范围后再关联。', related };
  }
  if (feature?.status === 'available') {
    return { kind: 'clear', reason: '已验证可用，结论仅覆盖登记版本和范围。' };
  }
  const completed = matches.filter(linked);
  const priorDraft = completed.some(t => fromDraft(t) && !(feature?.updatedAt > t.updatedAt));
  if (priorDraft || (matches.length && !['unavailable','planned'].includes(feature?.status))) {
    const tasks = completed.length ? completed : matches;
    return { kind: 'evidence', reason: feature?.stale ? '原记录已失效，需重新核对验收依据。' :
      '先核对已完成任务的报告与当前范围，缺少实测依据时保持待验证。',
      related: tasks.map(t => ({id:t.id, title:t.title, linked:!!linked(t), hint:'已完成'})) };
  }
  const kind = feature?.status === 'unavailable' ? 'fix' : feature?.status === 'planned' ? 'build' :
    row.flags.includes('mock') ? 'mock' : row.flags.includes('noMatch') && row.refs.length ? 'inspect' : 'verify';
  const [verb, defaultReason, ...checks] = plans[kind];
  const reason = feature?.stale ? '原关联已变化，需要重新验证。' :
    kind === 'verify' && !row.sourceFiles.length ? '登记记录缺少有效的验证依据。' : defaultReason;
  const name = feature?.name || row.name;
  const spec = body.trim().split('\n')[0].replace(/^(?:#+|[-*+]|\d+[.)])\s*/, '').replace(/[*`]/g, '').trim();
  const remaining = (feature?.checks || []).filter(c => !c.checked).map(c => c.text);
  const scope = [...new Set(remaining)].filter(s => s && s.length <= 500 && !/[\r\n]/.test(s)).slice(0, 2);
  const draft = {
    title: verb + '「' + name + '」',
    description: [reason, feature?.build && '登记版本 · ' + feature.build,
      feature?.evidence && '原记录 · ' + feature.evidence,
      spec && spec !== name && '需求摘录（供核对） · ' + spec.slice(0, 360),
      row.refs.length && '需求来源 · ' + row.refs.join('、'),
      row.sourceFiles.length && '源码线索 · ' + row.sourceFiles.join('、'),
      row.mockFiles.length && '模拟线索 · ' + row.mockFiles.join('、'),
      row.testFiles.length && '相关测试（未执行） · ' + row.testFiles.join('、'),
      row.apiFiles.length && '接口线索 · ' + row.apiFiles.join('、'),
      row.frames.length && '原型线索 · ' + row.frames.join('、'),
      '遇到技术选型、依据不足或需求冲突时，说明影响与建议并请求确认。'].filter(Boolean).join('\n\n'),
    checklist: [...scope, ...checks.map(text => name + ' · ' + text)],
  };
  return { kind, reason, draft, token: hash([root, row, feature?.version, body, draft]) };
}
