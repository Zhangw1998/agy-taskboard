import path from 'node:path';
const stem = file => path.basename(file, path.extname(file));
const unique = items => [...new Set(items)];
const scope = /纳入范围|功能(?:清单|列表|范围|需求)|产品功能|^(?:features|functional requirements|in scope|capabilities|user stories)$/i;
const excluded = /不做|排除|不包含|不纳入|不支持|废弃|out of scope|non-goals?|excluded|deprecated/i;
export const tokens = s => unique(s.match(/\b[A-Z]{1,8}\d{1,5}(?:[a-zA-Z]\d?)?\b/g) || []);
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
export function parseSpec(file, text) {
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
    } else if (active && !skipDepth && line.trim().startsWith('|')) {
      const cells = value => value.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim().replace(/\*\*/g, ''));
      const isRule = line => line && cells(line).every(c => /^:?-{2,}:?$/.test(c));
      if (isRule(lines[i+1])) {
        const column = cells(line).findIndex(c => /^(?:功能(?:名称|点)?|feature(?: name)?|user story)$/i.test(c));
        if (column >= 0) {
          i++;
          while (lines[i+1]?.trim().startsWith('|')) {
            const entry = lines[++i];
            if (excluded.test(entry)) continue;
            add(cells(entry)[column] || '', i);
            if (current) current.body.push(entry);
          }
          current = null;
          continue;
        }
      }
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
