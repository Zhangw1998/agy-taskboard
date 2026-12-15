import { parseSpec, tokens } from './inventory-spec.mjs';
import { projectPlan } from './work-plan.mjs';
import { savedTaskCheck } from './task-check.mjs';
import { assessmentBuilder, assessmentReader, source, mock } from './feature-assessment.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeGap, taskHint } from './inventory-gaps.mjs';
import { BoardError, withTransaction } from './db.mjs';
import { listFeatures, saveFeature } from './features.mjs';
import { listOverviewTasks, createTask, getBoardDigest } from './state-machine.mjs';
import { discoverProjectsAndSessions, normalizeWorkspaceUri } from './workspace-discovery.mjs';

const ignored = /^(?:node_modules|vendor|dist|build|out|coverage|target|Pods|DerivedData|__pycache__|generated|venv|bin|obj)$/i;
const norm = s => String(s || '').trim().toLowerCase();
const key = (mod, name) => JSON.stringify([norm(mod), norm(name)]);
const unique = items => [...new Set(items)];
const words = s => unique(s.match(/[A-Za-z][A-Za-z0-9_]*/g) || []);
const endpoints = s => unique([...s.matchAll(/(?:^|[`"'\s(])((?:\/[\w.-]+){2,})(?=[`"'\s)?,，]|$)/gm)]
  .map(m => m[1]).filter(v => !/\.\w+$/.test(v)));
const stem = file => path.basename(file, path.extname(file));
const maxItems = 500;

function collect(root, stats, testFiles) {
  const files = [];
  let visits = 0;
  function walk(dir, depth) {
    if (depth > 18) { stats.truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); }
    catch { stats.skipped++; return; }
    for (const e of entries.sort((a,b) => a.name.localeCompare(b.name))) {
      if (++visits > 30000) { stats.truncated = true; return; }
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const file = dir ? dir + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (!ignored.test(e.name)) walk(file, depth + 1);
      } else if (e.isFile() && !e.name.startsWith('_')) {
        if (/\.md$/i.test(file) && /(^|\/)(api|apis|openapi)\//i.test(file)) files.push([file,'api']);
        else if (/\.md$/i.test(file) && /^(?:(?:docs\/)?(?:specs?|requirements|features|openspec)\/|(?:docs\/)?(?:spec|requirements|features|readme|prd|需求文档|产品需求|功能列表)\.md$)/i.test(file))
          files.push([file, 'spec']);
        else if (/(?:^|\/)(?:manifest|screens|prototypes|features)\.json$/i.test(file)) files.push([file,'manifest']);
        else if (source.test(file) && !/(?:^|\/)(?:specs?|docs|examples?|fixtures?)(?:\/|$)/i.test(file)) {
          const base = stem(file);
          const target = base.replace(/^test_/i, '').replace(/(?:[._](?:tests?|spec)|Tests?)$/i, '');
          if (target !== base || /(?:^|\/)(?:tests?|androidTest|__tests__|test[A-Z]\w*)(?:\/|$)/i.test(file)) {
            testFiles(norm(target), file);
          } else files.push([file,'code']);
        }
      }
    }
  }
  walk('', 0);
  return files.sort((a,b) => Number(a[1] === 'code') - Number(b[1] === 'code'));
}

function scan(root, stats) {
  const specs = [], screens = [], symbols = new Map(), api = new Map(), routes = new Map(), apiDocs = new Set();
  function index(map, k, file) {
    if (!map.has(k)) map.set(k, new Set());
    if (map.get(k).size < 12) map.get(k).add(file);
  }
  const tests = new Map(), pages = [];
  let remaining = 32 * 1024 * 1024;
  for (const [file, kind] of collect(root, stats, (name, file) => index(tests, name, file))) {
    let text;
    try {
      const abs = path.join(root, file);
      const size = fs.statSync(abs).size;
      if (size > 1024 * 1024 || size > remaining) { stats.skipped++; stats.truncated = true; continue; }
      text = fs.readFileSync(abs, 'utf8');
      remaining -= size;
    } catch { stats.skipped++; continue; }
    if (kind === 'spec') {
      stats.documents++;
      if (specs.length >= 2000) { stats.truncated = true; continue; }
      for (const entry of parseSpec(file, text)) {
        if (specs.length >= 2000) { stats.truncated = true; break; }
        specs.push(entry);
      }
    } else if (kind === 'manifest') {
      try {
        const data = JSON.parse(text);
        const entries = Array.isArray(data) && /(?:screens|prototypes)\.json$/i.test(file) ? data : data?.screens;
        if (!Array.isArray(entries)) continue;
        for (const row of entries) {
          if (screens.length >= 3000) { stats.truncated = true; break; }
          if (!row || typeof row.id !== 'string' || !row.id.trim()) continue;
          const module = String(row.module || '').split(/[:/]/).pop();
          const frame = String(row.capture?.frame_code || row.frame || tokens(String(row.name || ''))[0] || row.id);
          const name = row.feature || row.name || row.id;
          if (typeof name === 'string' && name.trim()) screens.push({ module, frame, file, name, id: row.id,
            symbol: typeof row.component === 'string' ? row.component :
              String(row.roborazzi_glob || '').match(/([A-Za-z_]\w*)Kt\./)?.[1] || '' });
        }
      } catch { stats.skipped++; }
    } else if (kind === 'api') {
      stats.apiDocuments++;
      apiDocs.add(file);
      for (const route of endpoints(text)) index(api, route, file);
    } else {
      stats.sourceFiles++;
      index(symbols, stem(file), file);
      if (/^[A-Z][\w-]+(?:Screen|Page)$/.test(stem(file)) && !mock.test(file) &&
          !/(?:^|\/)(?:common|components|shared|base|previews?)(?:\/|$)/i.test(file) &&
          !/^(?:Base|Abstract|Default|Example|Demo|Preview|Empty|Error|Loading)(?:Screen|Page)$/.test(stem(file))) {
        pages.push(file);
      }
      for (const m of text.matchAll(/\b(?:class|function|struct|func|fun|def|interface|object|enum|trait|fn|const)\s+([A-Za-z_]\w*)/g))
        index(symbols, m[1], file);
      for (const route of endpoints(text)) index(routes, route, file);
    }
  }
  // A screen filename is a fallback clue when there is no product description.
  if (!specs.length && !screens.length) {
    for (const file of pages.slice(0, maxItems)) {
      const module = file.match(/(?:^|\/)(?:features?|modules)\/([^/]+)\//i)?.[1] || '';
      const name = stem(file).replace(/(?:Screen|Page)$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
      if (name.length <= 120) specs.push({ module, name, ref: file, codes: [], body: stem(file) });
    }
    if (pages.length > maxItems) stats.truncated = true;
  }
  stats.screens = screens.length;
  return { specs, screens, symbols, api, routes, apiDocs, tests };
}

// Absence of a textual match does not prove absence of implementation.
export function scanInventory(root, tasks = [], features = []) {
  const stats = { documents: 0, apiDocuments: 0, sourceFiles: 0, screens: 0, skipped: 0, truncated: false };
  const { specs, screens, symbols, api, routes, apiDocs, tests } = scan(root, stats);
  const groups = new Map();
  const known = new Map(features.map(f => [key(f.module, f.name), f]));
  const bySource = new Map(features.filter(f => f.sourceRef).map(f => [f.sourceRef, f]));
  const seenScreens = new Set();
  function candidate(mod, name, ref) {
    const id = key(mod, name);
    if (!groups.has(id)) {
      if (groups.size >= maxItems) { stats.truncated = true; return; }
      groups.set(id, { module: mod, name, refs: [], body: '', frames: [], codes: new Set() });
    }
    const item = groups.get(id);
    item.refs.push(ref);
    return item;
  }
  for (const spec of specs) {
    const item = candidate(spec.module, spec.name, spec.ref);
    if (item) {
      item.body += '\n' + spec.body;
      for (const code of spec.codes) item.codes.add(code);
    }
  }
  for (const item of groups.values()) {
    item.codeKeys = new Set([...item.codes].map(norm));
    item.literals = new Set([...item.body.matchAll(/`([^`\n]+)`/g)].map(m => m[1]));
  }
  const specModules = new Set([...groups.values()].map(item => norm(item.module)));
  for (const frame of screens) {
    let matched = false;
    for (const item of groups.values()) {
      if (frame.module && norm(item.module) !== norm(frame.module)) continue;
      if (norm(frame.name) === norm(item.name) || (item.body && (
        item.codeKeys.has(norm(frame.frame)) || item.literals.has(frame.id) || item.literals.has('#' + frame.id)))) {
        item.frames.push(frame); matched = true;
      }
    }
    if (!matched && !specModules.has(norm(frame.module)) && frame.name.length <= 120) {
      const item = candidate(frame.module, frame.name, frame.file + '#' + frame.id);
      if (item) { item.frames.push(frame); matched = true; }
    }
    if (matched) seenScreens.add(frame);
  }
  const resolved = new Set();
  for (const item of groups.values()) {
    item.sourceRef = item.refs[0].replace(/:\d+$/, '') + ' · ' + item.name;
    item.feature = bySource.get(item.sourceRef) || known.get(key(item.module, item.name));
    if (item.feature) resolved.add(item.feature.id);
  }
  for (const f of features) {
    if (resolved.has(f.id)) continue;
    if (groups.has(key(f.module, f.name))) continue;
    const item = candidate(f.module, f.name, '');
    if (item) Object.assign(item, { refs: [], sourceRef: f.sourceRef || 'feature:' + f.id, feature: f });
  }
  const unmatchedByRef = new Map(screens.filter(f => !seenScreens.has(f)).map(f => [f.file + '#' + f.id, f]));
  for (const item of groups.values()) {
    for (const ref of item.feature?.prototypeRefs || []) {
      const frame = unmatchedByRef.get(ref);
      if (!frame) continue;
      item.frames.push(frame);
      seenScreens.add(frame);
      unmatchedByRef.delete(ref);
    }
  }
  stats.unmatchedScreens = screens.length - seenScreens.size;
  const rows = [];
  const filesFor = (map, names) => unique(names.flatMap(s => [...(map.get(s) || [])]));
  const taskIndex = tasks.map(t => ({ ...t, tokens: tokens(t.title) }));
  for (const item of groups.values()) {
    const { module, name, body, refs, frames } = item;
    const { sourceRef, feature } = item;
    const hints = words(name + ' ' + body).filter(w => w.length >= 5 && (/[a-z][A-Z]|_/.test(w) || w === name));
    const anchors = [...body.matchAll(/#([A-Za-z][A-Za-z0-9_]{2,})/g)].map(m => m[1]);
    for (const anchor of anchors) {
      const base = anchor[0].toUpperCase() + anchor.slice(1);
      for (const suffix of ['Page','View','Route','Screen','Controller','ViewModel']) hints.push(base + suffix);
    }
    const paths = endpoints(body);
    const sourceFiles = unique([...filesFor(symbols, frames.map(f => f.symbol).filter(Boolean)),
      ...filesFor(symbols, hints), ...filesFor(routes, paths), ...refs.filter(r => source.test(r))]);
    const local = file => module && file.toLowerCase().split('/').includes(norm(module)) ? 1 : 0;
    const real = sourceFiles.filter(f => !mock.test(f)).sort((a,b) => local(b) - local(a));
    const simulated = sourceFiles.filter(f => mock.test(f));
    const codes = new Set([...item.codes, ...frames.map(f => f.frame)]);
    const matches = taskIndex.filter(t => t.inventoryRef === sourceRef ||
      (feature && t.inventoryRef === 'feature:' + feature.id) || feature?.taskIds.includes(t.id) ||
      ((!module || norm(t.module) === norm(module)) &&
        (norm(t.title).includes(norm(name)) || t.tokens.some(code => codes.has(code)) ||
          body.includes('`' + t.id + '`'))));
    // Use weaker title hints only to suggest a review, never as confirmed links.
    if (!matches.length && module) {
      const code = name.match(/^(\d{3,8})\s/)?.[1];
      const prefix = name.match(/^\p{Script=Han}{3}/u)?.[0];
      const secondary = prefix && name.slice(3).match(/\p{Script=Han}{2}/gu);
      for (const t of taskIndex) {
        if (norm(t.module) !== norm(module)) continue;
        if ((code && t.title.split(/\D+/).includes(code)) ||
            (secondary && t.title.includes(prefix) && secondary.some(s => t.title.includes(s)))) matches.push(t);
      }
    }
    const open = matches.filter(t => t.status !== 'done');
    const flags = [];
    if (!feature) flags.push('unregistered');
    if (!['available', 'unavailable'].includes(feature?.status)) flags.push('unverified');
    if (refs.length && !real.length) flags.push(simulated.length ? 'mock' : 'noMatch');
    if (open.some(t => t.externalBug || t.unavailable || t.failedCheck) || feature?.status === 'unavailable') flags.push('issue');
    if (open.some(t => t.needsAttention) || feature?.status === 'blocked') flags.push('attention');
    if (!matches.length) flags.push('noTask');
    const row = {
      name, module, sourceRef, savedName: feature?.name || null, refs: unique(refs).slice(0, 5), flags, featureId: feature?.id || null,
      status: feature?.status || null, sourceFiles: real.slice(0, 4), mockFiles: simulated.slice(0, 3),
      testFiles: filesFor(tests, real.map(file => norm(stem(file)))).slice(0, 3),
      apiFiles: unique([...filesFor(api, paths), ...[...apiDocs].filter(file => body.includes(file))]).slice(0, 3),
      frameIds: frames.map(f => f.id), frameFiles: unique(frames.map(f=>f.file)),
      frames: frames.slice(0, 5).map(f => f.file + '#' + f.id), frameCount: frames.length,
      taskIds: matches.map(t => t.id), attentionIds: open.filter(t => t.needsAttention).map(t => t.id),
    };
    row.gap = analyzeGap(root, row, feature, matches, body);
    rows.push(row);
  }
  const rank = row => row.flags.includes('issue') ? 0 : row.flags.includes('attention') ? 1 :
    row.flags.includes('mock') ? 2 : row.flags.includes('noMatch') ? 3 : 4;
  rows.sort((a,b) => rank(a) - rank(b));
  stats.tasks = tasks.length;
  stats.registered = features.length;
  const unmatched = screens.filter(f => !seenScreens.has(f)).map(f => ({
    name: f.name, module: f.module, ref: f.file + '#' + f.id,
  }));
  const outstanding = tasks.filter(t => t.status !== 'done').map(t => ({
    id: t.id, title: t.title, module: t.module, status: t.status, attention: !!t.needsAttention,
    hint: taskHint(t), dependencyIds: t.dependencyIds || [],
  }));
  return { stats, rows, unmatched, outstanding };
}

function projectContext(db, input) {
  const ws = normalizeWorkspaceUri(input.workspacePath);
  if (!ws || !discoverProjectsAndSessions(db).some(p => p.path === ws) || !fs.existsSync(ws) || !fs.statSync(ws).isDirectory())
    throw new BoardError('INVALID_WORKSPACE', '请选择已登记且可访问的项目目录。');
  const filter = { workspacePath: ws };
  const features = listFeatures(db, filter);
  const tasks = listOverviewTasks(db, filter);
  return { ws, tasks, features, check:savedTaskCheck(db, ws, features) };
}

export function projectWorkPlan(db, input) {
  return projectPlan(db, projectContext(db, input), input.module);
}

export function projectInventory(db, input, includePlan = false) {
  const { ws, tasks, features, check } = projectContext(db, input);
  const report = scanInventory(ws, tasks, features);
  if (includePlan) report.workPlan = projectPlan(db, {ws,tasks,features,check}, input.module);
  if (check) {
    if (input.module && !check.outdated) {
      const ids = new Set(features.filter(f=>norm(f.module)===norm(input.module)).map(f=>f.id));
      const relevant = entry=>entry.features.some(id=>ids.has(id));
      const work = check.work.filter(relevant);
      report.taskCheck = {...check,work,pending:check.pending?.filter(p=>ids.has(p.id)),coordination:check.coordination.filter(relevant),
        featureCount:new Set(work.flatMap(w=>w.features.filter(id=>ids.has(id)))).size};
    } else report.taskCheck = check;
    const byId = new Map(tasks.map(t=>[t.id,t]));
    for (const row of report.rows) {
      if (!row.featureId) continue;
      const work = check.work?.filter(item=>item.features.includes(row.featureId));
      if (!work?.length) {
        if ((check.outdated || check.pending?.some(p=>p.id===row.featureId)) && features.some(f=>f.id===row.featureId && ['partial','missing'].includes(f.assessment?.stage)))
          row.gap = {kind:'review',reason:'任务或依据已变化，请重新核对已有工作。'};
        continue;
      }
      const related = unique(work.flatMap(item=>item.tasks)).map(id=>byId.get(id)).filter(Boolean);
      const needs = check.coordination.filter(c=>c.features.includes(row.featureId));
      row.gap = {
        kind:needs.length ? 'coordinate' : work.every(w=>w.kind==='reuse') ? 'continue' : 'review',
        reason:work.map(w=>w.reason).join(' ') + (needs.length ? ' ' + needs.map(c=>c.request).join(' ') : ''),
        related:related.map(t=>({id:t.id,title:t.title,linked:features.find(f=>f.id===row.featureId)?.taskIds.includes(t.id) || t.inventoryRef===row.sourceRef,hint:taskHint(t)})),
      };
    }
  }
  if (input.module) {
    report.rows = report.rows.filter(r => norm(r.module) === norm(input.module));
    report.outstanding = report.outstanding.filter(t => norm(t.module) === norm(input.module));
    report.unmatched = report.unmatched.filter(r => norm(r.module) === norm(input.module));
  }
  return report;
}

// Only insert from current project sources, never let a refresh replace review decisions.
export function organizeFeatures(db, input) {
  const workspacePath = normalizeWorkspaceUri(input.workspacePath);
  const invalid = message => { throw new BoardError('INVALID_FEATURE_LIST', message); };
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > maxItems)
    invalid('请提供 1 至 ' + maxItems + ' 项功能。');
  const digest = getBoardDigest(db).digest;
  const report = projectInventory(db, { workspacePath });
  const sources = new Map(report.rows.filter(r => r.refs.length).map(r => [r.sourceRef, r]));
  const names = new Map(report.rows.map(r => [key(r.module, r.name), r.sourceRef]));
  const frames = new Set(report.unmatched.map(f => f.ref));
  const seen = new Set();
  const additions = [];
  for (const item of input.items) {
    const row = sources.get(item?.sourceRef);
    if (!row || seen.has(row.sourceRef)) invalid('来源已变化或重复，请重新读取功能列表。');
    seen.add(row.sourceRef);
    if (Object.keys(item).some(k => !['name','sourceRef','prototypeRefs','taskIds'].includes(k)))
      invalid('整理时只能填写功能名称、来源、补充原型和关联任务。');
    if (row.featureId) continue;
    const name = item.name === undefined ? row.name : item.name;
    if (typeof name !== 'string' || !name.trim()) invalid('请输入功能名称。');
    const k = key(row.module, name);
    if (names.has(k) && names.get(k) !== row.sourceRef) invalid('同一模块下的功能名称重复，请核对。');
    names.set(k, row.sourceRef);
    const prototypeRefs = item.prototypeRefs ?? [];
    if (!Array.isArray(prototypeRefs) || !prototypeRefs.every(ref => frames.delete(ref)))
      invalid('补充的原型已分配或不属于本项目，请重新读取未匹配原型。');
    additions.push({ workspacePath, module: row.module, sourceRef: row.sourceRef, name,
      status: 'pending', prototypeRefs, taskIds: item.taskIds ?? [] });
  }
  return withTransaction(db, () => {
    if (getBoardDigest(db).digest !== digest)
      throw new BoardError('INVENTORY_CHANGED', '整理期间看板有变化，请刷新后重试。');
    const created = additions.map(item => saveFeature(db, item, 'organize').id);
    return { created, skipped: input.items.length - created.length, unmatchedScreens: frames.size };
  });
}

export function assessFeatures(db, input) {
  const workspacePath = normalizeWorkspaceUri(input.workspacePath);
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > maxItems)
    throw new BoardError('INVALID_ASSESSMENT', '请选择 1 至 ' + maxItems + ' 项功能。');
  const digest = getBoardDigest(db).digest;
  const report = projectInventory(db, { workspacePath });
  const rows = new Map(report.rows.filter(r => r.featureId).map(r => [r.featureId, r]));
  const tests = new Map();
  collect(workspacePath,{skipped:0},(_,file)=>{
    const name=stem(file);
    tests.set(name,tests.has(name)?null:file);
  });
  const assess = assessmentBuilder(workspacePath, input.visualReport, tests);
  const compare = assessmentReader();
  const get = db.prepare('SELECT data, version FROM feature_records WHERE id=? AND workspace_path=?');
  const task = db.prepare('SELECT version,status FROM tasks WHERE id=? AND workspace_path=?');
  const seen = new Set();
  const updates = input.items.map(item => {
    if (!item || typeof item.id !== 'string' || seen.has(item.id) ||
        Object.keys(item).some(k => !['id','ifVersion','stage','finding','next','sources','reports'].includes(k)))
      throw new BoardError('INVALID_ASSESSMENT', '只允许更新实现进度，每项功能只能出现一次。');
    seen.add(item.id);
    const record = get.get(item.id, workspacePath);
    if (!record || record.version !== item.ifVersion || !rows.has(item.id))
      throw new BoardError('FEATURE_CONFLICT', '功能或对应的资料已变化，请刷新后重新核对。');
    const data = JSON.parse(record.data);
    const prior = data.assessment;
    data.assessment = assess(item, rows.get(item.id));
    const linked = data.taskIds.map(id=>[id,task.get(id,workspacePath)]);
    data.assessment.linkedVersions = Object.fromEntries(linked.map(([id,t])=>[id,t?.version]));
    data.assessment.linkedStates = Object.fromEntries(linked.map(([id,t])=>[id,t?.status]));
    if (prior) {
      const changes=compare(workspacePath,prior).changes.filter(c=>c.kind!=='baseline');
      for (const [id,t] of linked) {
        if (prior.linkedVersions?.[id]!==t?.version) changes.push({
          kind:'task',file:id,from:prior.linkedStates?.[id],to:t?.status,
          detail:'版本 '+(prior.linkedVersions?.[id] ?? '未知')+' → '+(t?.version ?? '已移除'),
        });
      }
      const differs=['stage','finding','next','tests','visual'].some(key=>
        JSON.stringify(prior[key])!==JSON.stringify(data.assessment[key]));
      if (changes.length || differs) {
        const {stage,finding,next,checkedAt,revision,tests,visual} = prior;
        data.assessment.previous={stage,finding,next,checkedAt,revision,tests,visual,changes};
      } else if (prior.previous) {
        data.assessment.previous=prior.previous;
      }
    }
    return [JSON.stringify(data), item.id, workspacePath, item.ifVersion];
  });
  // Keep manual verification dates intact. A code review cannot supersede an acceptance report.
  return withTransaction(db, () => {
    if (getBoardDigest(db).digest !== digest) throw new BoardError('FEATURE_CONFLICT', '看板已变化，请刷新重试。');
    const save = db.prepare('UPDATE feature_records SET data=?,version=version+1 WHERE id=? AND workspace_path=? AND version=?');
    for (const params of updates) {
      if (save.run(...params).changes !== 1) throw new BoardError('FEATURE_CONFLICT', '功能已变化，请刷新重试。');
    }
    return { assessed: updates.length };
  });
}

export function createInventoryTask(db, input) {
  if (input.confirmed !== true || typeof input.token !== 'string' || !input.token) {
    throw new BoardError('CONFIRM_REQUIRED', '请先审阅建议并确认创建。');
  }
  const field = (s, max) => {
    if (typeof s !== 'string' || !s.trim() || s.length > max)
      throw new BoardError('INVALID_INPUT', '请检查标题、说明和验收清单。');
    return s.trim();
  };
  const title = field(input.title, 200);
  const description = field(input.description, 12000);
  if (!Array.isArray(input.checklist) || !input.checklist.length || input.checklist.length > 4)
    throw new BoardError('INVALID_INPUT', '请填写 1 至 4 条验收要求。');
  const checklist = input.checklist.map(s => field(s, 500));
  const workspacePath = normalizeWorkspaceUri(input.workspacePath);
  const stale = () => new BoardError('INVENTORY_CHANGED', '建议已变化或已有任务，请重新盘点后核对。');
  // Scan outside the write lock, then reject concurrent board edits before inserting.
  const digest = getBoardDigest(db).digest;
  const report = projectInventory(db, { workspacePath });
  const row = report.rows.find(r => r.gap.token === input.token && r.gap.draft);
  if (!row) throw stale();
  return withTransaction(db, () => {
    if (getBoardDigest(db).digest !== digest) throw stale();
    const duplicate = db.prepare(`SELECT id FROM tasks WHERE workspace_path=? AND status NOT IN ('done','archived')
      AND (inventory_ref=? OR title=? COLLATE NOCASE)`).get(workspacePath, row.sourceRef, title);
    if (duplicate) throw new BoardError('DUPLICATE_SOURCE', '请先核对已有任务 ' + duplicate.id);
    const task = createTask(db, { workspacePath, module: row.module, title, description, checklist }, row.sourceRef);
    return { id: task.id };
  });
}
