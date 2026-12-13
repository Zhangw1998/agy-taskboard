import fs from 'node:fs';
import path from 'node:path';
import { analyzeGap, taskHint } from './inventory-gaps.mjs';
import { BoardError, withTransaction } from './db.mjs';
import { listFeatures } from './features.mjs';
import { listOverviewTasks, createTask, getBoardDigest } from './state-machine.mjs';
import { discoverProjectsAndSessions, normalizeWorkspaceUri } from './workspace-discovery.mjs';

const ignored = /^(?:node_modules|vendor|dist|build|out|coverage|target|Pods|DerivedData|__pycache__|generated|venv|bin|obj)$/i;
const source = /\.(?:[cm]?[jt]sx?|vue|svelte|go|rs|py|php|kt|kts|java|swift|dart|rb|cs|cpp|h|m|mm)$/i;
const scope = /纳入范围|功能(?:清单|列表|范围|需求)|产品功能|^(?:features|functional requirements|in scope|capabilities|user stories)$/i;
const excluded = /不做|排除|不包含|不纳入|不支持|废弃|out of scope|non-goals?|excluded|deprecated/i;
const norm = s => String(s || '').trim().toLowerCase();
const key = (mod, name) => JSON.stringify([norm(mod), norm(name)]);
const unique = items => [...new Set(items)];
const words = s => unique(s.match(/[A-Za-z][A-Za-z0-9_]*/g) || []);
const tokens = s => unique(s.match(/\b[A-Z]{1,8}\d{1,5}(?:[a-zA-Z]\d?)?\b/g) || []);
function expandCodes(text, tables) {
  const ids = new Set(tokens(text).filter(id => tables.has(id) || text.includes('`' + id + '`')));
  // Expand only bounded ranges with the same prefix. Do not infer cross-module ownership.
  for (const m of text.replaceAll('`', '').matchAll(/\b([A-Z]{1,8})(\d{1,5})([a-zA-Z]?)\s*[-–—~]\s*\1(\d{1,5})([a-zA-Z]?)\b/g)) {
    const [,prefix,start,a,end,b] = m;
    if (start === end && b && (!a || (a < b && a.toLowerCase() < b.toLowerCase()))) {
      for (let i = (a || 'a').toLowerCase().charCodeAt(0); i <= b.toLowerCase().charCodeAt(0); i++)
        ids.add(prefix + start + String.fromCharCode(i));
    } else if (!a && !b && +end - +start <= 60) {
      for (let n = +start; n <= +end; n++) ids.add(prefix + n);
    }
  }
  return [...ids];
}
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
        else if (/\.md$/i.test(file) && /^(?:(?:docs\/)?(?:specs?|requirements|features|openspec)\/|(?:spec|requirements|features|readme)\.md$)/i.test(file))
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

function parseSpec(file, text) {
  const lines = text.split(/\r?\n/);
  const candidates = [];
  const mod = /^(readme|requirements|spec|features|index)$/i.test(stem(file)) ? '' : stem(file);
  let active = false, depth = 0, scopeIndent = -1, indent = null, fence = '', skipDepth = 0;
  let current;
  const stop = () => { active = false; current = null; indent = null; scopeIndent = -1; };
  function add(title, i) {
    const name = title.replace(/[*`]/g,'').replace(/（[^（）]*）$/,'').replace(/\s+\([^)]*\)$/, '').trim();
    if (!name || name.length > 120 || excluded.test(name)) { current = null; return; }
    current = { module: mod, name, ref: file + ':' + (i+1), body: [] };
    candidates.push(current);
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = line.match(/^\s*(```|~~~)/)?.[1];
    if (marker) { if (!fence || marker === fence) fence = fence ? '' : marker; continue; }
    if (fence || !line.trim()) continue;
    const heading = line.match(/^(#{1,6})\s+(.+)/);
    const bullet = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)/);
    if (heading) {
      const level = heading[1].length;
      if (skipDepth && level > skipDepth) continue;
      skipDepth = 0;
      if (active && level <= depth) stop();
      const title = heading[2].replace(/^[\d.、]+\s*/, '').trim();
      if (excluded.test(title)) { stop(); skipDepth = level; continue; }
      const explicit = title.match(/^(?:feature|功能)\s*[:：]\s*(.+)$/i);
      if (explicit) { stop(); depth = level; add(explicit[1], i); }
      else if (scope.test(title)) { stop(); active = true; depth = level; }
      else if (active && level === depth + 1) { add(title, i); indent = -1; }
      else if (current && !active && level <= depth) stop();
    } else if (bullet && !skipDepth) {
      const label = bullet[2].match(/^\*\*(.+?)\*\*/)?.[1] || bullet[2].split(/[:：]/)[0];
      const spaces = bullet[1].length;
      if (excluded.test(label.split('（')[0])) {
        if (spaces <= scopeIndent || (indent !== null && spaces < indent)) stop();
        else if (active && (indent === null || spaces === indent)) { indent = spaces; current = null; }
        continue;
      }
      if (scope.test(label) && !excluded.test(label)) {
        stop(); active = true; scopeIndent = spaces; depth = 6; continue;
      }
      if (active && spaces <= scopeIndent) stop();
      if (active) {
        if (indent === null) indent = spaces;
        if (spaces < indent) stop();
        else if (spaces === indent) add(label, i);
      }
    }
    if (current) current.body.push(line);
  }
  // Join traceability tables only through exact identifiers in the same document.
  const tables = new Map();
  for (const line of lines) {
    if (!line.startsWith('|') || excluded.test(line)) continue;
    for (const id of tokens(line)) {
      if (!tables.has(id)) tables.set(id, []);
      if (tables.get(id).length < 12) tables.get(id).push(line);
    }
  }
  return candidates.map(c => {
    const body = c.body.join('\n');
    const codes = expandCodes(body, tables);
    const context = unique(codes.flatMap(id => tables.get(id) || [])).slice(0, 60);
    return { ...c, codes, body: [body, ...context].join('\n') };
  });
}

function scan(root, stats) {
  const specs = [], screens = [], symbols = new Map(), api = new Map(), routes = new Map(), apiDocs = new Set();
  function index(map, k, file) {
    if (!map.has(k)) map.set(k, new Set());
    if (map.get(k).size < 12) map.get(k).add(file);
  }
  const tests = new Map();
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
        if (!Array.isArray(data?.screens)) continue;
        for (const row of data.screens) {
          if (screens.length >= 3000) { stats.truncated = true; break; }
          if (!row || typeof row.id !== 'string' || !row.id.trim()) continue;
          const module = String(row.module || '').split(/[:/]/).pop();
          const frame = String(row.capture?.frame_code || row.frame || tokens(String(row.name || ''))[0] || row.id);
          const name = row.feature || row.name || row.id;
          if (typeof name === 'string' && name.trim()) screens.push({ module, frame, file, name, id: row.id,
            symbol: typeof row.component === 'string' ? row.component : '' });
        }
      } catch { stats.skipped++; }
    } else if (kind === 'api') {
      stats.apiDocuments++;
      apiDocs.add(file);
      for (const route of endpoints(text)) index(api, route, file);
    } else {
      stats.sourceFiles++;
      index(symbols, stem(file), file);
      for (const m of text.matchAll(/\b(?:class|function|struct|func|fun|def|interface|object|enum|trait|fn|const)\s+([A-Za-z_]\w*)/g))
        index(symbols, m[1], file);
      for (const route of endpoints(text)) index(routes, route, file);
    }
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
  stats.unmatchedScreens = screens.length - seenScreens.size;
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
  const rows = [];
  const filesFor = (map, names) => unique(names.flatMap(s => [...(map.get(s) || [])]));
  const mock = /(?:^|\/)(?:mocks?|fakes?|stubs?|fixtures?)(?:\/|$)|(?:^|\/)(?:Mock|Fake|Stub)[A-Z]|[.](?:mock|fake|stub)[.]/;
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
    hints.push(...frames.map(f => f.symbol).filter(Boolean));
    const paths = endpoints(body);
    const sourceFiles = unique([...filesFor(symbols, hints), ...filesFor(routes, paths)]);
    const real = sourceFiles.filter(f => !mock.test(f));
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
      name, module, sourceRef, refs: unique(refs).slice(0, 5), flags, featureId: feature?.id || null,
      status: feature?.status || null, sourceFiles: real.slice(0, 4), mockFiles: simulated.slice(0, 3),
      testFiles: filesFor(tests, real.map(file => norm(stem(file)))).slice(0, 3),
      apiFiles: unique([...filesFor(api, paths), ...[...apiDocs].filter(file => body.includes(file))]).slice(0, 3),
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

export function projectInventory(db, input) {
  const ws = normalizeWorkspaceUri(input.workspacePath);
  if (!ws || !discoverProjectsAndSessions(db).some(p => p.path === ws) || !fs.existsSync(ws) || !fs.statSync(ws).isDirectory())
    throw new BoardError('INVALID_WORKSPACE', '请选择已登记且可访问的项目目录。');
  const filter = { workspacePath: ws };
  const report = scanInventory(ws, listOverviewTasks(db, filter), listFeatures(db, filter));
  if (input.module) {
    report.rows = report.rows.filter(r => norm(r.module) === norm(input.module));
    report.outstanding = report.outstanding.filter(t => norm(t.module) === norm(input.module));
    report.unmatched = report.unmatched.filter(r => norm(r.module) === norm(input.module));
  }
  return report;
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
