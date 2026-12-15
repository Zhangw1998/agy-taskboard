import path from 'node:path';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { BoardError } from './db.mjs';
import { listFeatures } from './features.mjs';
import { listOverviewTasks } from './state-machine.mjs';
import { normalizeWorkspaceUri } from './workspace-discovery.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const isGap = f => ['partial','missing'].includes(f.assessment?.stage);
const active = t => !['archived','done'].includes(t.status);
const fileFor = (db, ws) => {
  const file = db.prepare('PRAGMA database_list').all().find(entry => entry.name === 'main')?.file;
  return file && path.join(path.dirname(file), 'task-check-' + hash(ws) + '.json');
};

export { fileFor as taskCheckFile };

function ensure(ok, message) {
  if (!ok) throw new BoardError('INVALID_TASK_CHECK',message);
}

function scope(db, workspacePath, features) {
  const workspace = normalizeWorkspaceUri(workspacePath);
  ensure(workspace && workspace !== '__ALL__' && fs.statSync(workspace,{throwIfNoEntry:false})?.isDirectory(),
    '请选择一个可访问的项目。');
  const records = features || listFeatures(db,{workspacePath:workspace});
  ensure(records.length && records.every(f=>f.workspacePath === workspace),'请先整理该项目的功能列表。');
  const gaps = records.filter(isGap);
  const tasks = db.prepare('SELECT id,title,module,status,version,inventory_ref FROM tasks WHERE workspace_path=? ORDER BY id').all(workspace);
  const changes = ['comments','executions'].map((table,i)=>db.prepare(
    'SELECT a.id,a.task_id,' + (i ? 'a.finished_at' : 'a.created_at') + ' AS at FROM ' + table +
    ' a JOIN tasks t ON t.id=a.task_id WHERE t.workspace_path=? ORDER BY a.id').all(workspace));
  const events=new Map();
  for (const record of changes.flat()) {
    if (!events.has(record.task_id)) events.set(record.task_id,[]);
    events.get(record.task_id).push(record);
  }
  const basis={
    features:Object.fromEntries(gaps.map(f=>[f.id,hash([f.version,f.assessment.changes,f.assessment.tests,f.assessment.visual])])),
    tasks:Object.fromEntries(tasks.map(t=>[t.id,{digest:hash([t,events.get(t.id)]),status:t.status}])),
  };
  const stamp=hash([workspace,basis]);
  return {workspace, gaps, tasks, stamp, basis, file:fileFor(db,workspace)};
}

// Text overlap only helps the agent find evidence. It never assigns work or proves coverage.
function clues(f, index) {
  const title = (f.name+' '+(f.sourceRef||'').split(' · ').at(-1)).toLowerCase();
  const sources = f.assessment.sources.filter(s=>!/[.](md|json|txt)(:\d+)?$/i.test(s))
    .map(s=>path.basename(s).split('.')[0]).join(' ');
  const text = [title,f.assessment.finding,f.assessment.next,sources].join(' ').toLowerCase();
  const terms = new Set(text.match(/[a-z][a-z0-9_]{3,}|\b\d{3,}\b/g) || []);
  for (const word of text.match(/\p{Script=Han}{2,}/gu) || []) {
    for (let n=2;n<=Math.min(word.length,5);n++) {
      for (let i=0;i+n<=word.length;i++) terms.add(word.slice(i,i+n));
    }
  }
  const weights = [];
  for (const token of terms) {
    const count = index.filter(t=>t.body.includes(token)).length;
    if (!count || count>Math.max(4,index.length*0.22)) continue;
    const weight = (title.includes(token)?2:1)*Math.min(5,token.length)/Math.sqrt(count);
    weights.push({token,weight});
  }
  return weights.sort((a,b)=>b.weight-a.weight);
}

function reportHash(file) {
  if (!file || !fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  ensure(stat.isFile() && stat.size<=8*1024*1024,'无法核对本地报告。');
  return hash(fs.readFileSync(file,'utf8'));
}

function candidateRows(db,workspace,eligible,tasks) {
  const details = new Map(db.prepare('SELECT id,description,dod_json,waiting_reason FROM tasks WHERE workspace_path=?')
    .all(workspace).map(t=>[t.id,t]));
  const current = new Map(listOverviewTasks(db,{workspacePath:workspace}).map(t=>[t.id,t]));
  const notes = new Map();
  const summaries = db.prepare(`SELECT c.task_id,substr(c.body,1,1200) AS text FROM comments c
      JOIN tasks t ON t.id=c.task_id WHERE t.workspace_path=?
    UNION ALL SELECT e.task_id,substr(CASE WHEN json_valid(e.report_json) THEN json_extract(e.report_json,'$.summary') END,1,1200)
      FROM executions e JOIN tasks t ON t.id=e.task_id WHERE t.workspace_path=? AND e.report_json IS NOT NULL`)
    .all(workspace,workspace);
  for (const note of summaries) {
    if (!notes.has(note.task_id)) notes.set(note.task_id,[]);
    notes.get(note.task_id).push(note.text);
  }
  const index = tasks.map(t=>{
    const record = details.get(t.id);
    const checks = JSON.parse(record.dod_json).map(c=>({text:c.text,checked:!!c.checked}));
    const body = [t.title,record.description,record.waiting_reason,...checks.map(c=>c.text),...(notes.get(t.id)||[])].join('\n').toLowerCase();
    return {t,body,checks};
  });
  const rows = eligible.map(f=>{
    const terms = clues(f,index);
    const candidates = index.flatMap(({t,body})=>{
      const linked = f.taskIds.includes(t.id) || t.inventory_ref === 'feature:'+f.id ||
        !!(f.sourceRef && t.inventory_ref === f.sourceRef);
      const hits = [];
      let score = 0;
      for (const {token,weight} of terms) {
        if (!body.includes(token) || hits.some(h=>h.includes(token))) continue;
        const points = weight*(t.title.toLowerCase().includes(token) ? 2 : 1);
        if (points<1.5 || (token.length===2 && !f.name.includes(token))) continue;
        hits.push(token);
        score+=points;
        if (hits.length===4) break;
      }
      const precise = hits.some(h=>h.length>=4 && (f.name.toLowerCase().includes(h) ||
        t.title.toLowerCase().includes(h)));
      if (!linked && !precise && (score<6 || hits.every(h=>h.length<3))) return [];
      return [{id:t.id,linked,hits,score:Math.round(score),open:active(t)}];
    }).sort((a,b)=>Number(b.linked)-Number(a.linked)||b.score-a.score);
    return {id:f.id,name:f.name,module:f.module,finding:f.assessment.finding,next:f.assessment.next,
      candidates:candidates.filter(c=>c.open),
      history:candidates.filter(c=>!c.open).slice(0,6)};
  });
  return {rows,index,current};
}

export function checkFeatureTasks(db,input) {
  const snapshot=scope(db,input.workspacePath);
  const {workspace,gaps,tasks,stamp,file}=snapshot;
  const {rows,index,current}=candidateRows(db,workspace,gaps,tasks);
  const existing=reportHash(file);
  const report=readReport(file,snapshot,db,rows);
  return {token:hash([stamp,existing]),rows:rows.filter(r=>!gaps.find(f=>f.id===r.id).assessment.outdated),
    pending:report?.pending || [],retained:report?.work || [],retainedCoordination:report?.coordination||[],outdated:gaps.filter(f=>f.assessment.outdated).map(f=>f.name),
    open:index.filter(({t})=>active(t)).map(({t,checks})=>({id:t.id,title:t.title,module:t.module,status:t.status,
      checks,needsAttention:current.get(t.id)?.needsAttention,waitingReason:current.get(t.id)?.waitingReason})),
    history:tasks.filter(t=>!active(t)).map(({id,title,status})=>({id,title,status}))};
}

function validate(data, snapshot) {
  const {work, coordination} = data;
  const gaps = new Map(snapshot.gaps.filter(f=>!f.assessment.outdated).map(f=>[f.id,f]));
  const tasks = new Map(snapshot.tasks.map(t=>[t.id,t]));
  const covered = new Set(), titles = new Set(), requests = new Set();
  const valid = (s,max=500)=>typeof s==='string' && !!s.trim() && s.length<=max;
  const refs = (ids,check)=>Array.isArray(ids) && new Set(ids).size===ids.length && ids.every(id=>check(id));
  const targets = ids=>refs(ids,id=>gaps.has(id)) && ids.length;
  ensure(Array.isArray(work) && work.length && work.length<=500 && Array.isArray(coordination) && coordination.length<=500,
    '请分别列出工作安排和协调事项。');
  const items = work.map(w=>{
    ensure(w && targets(w.features) && valid(w.title,180) && valid(w.reason) && valid(w.acceptance) &&
      ['reuse','extend','missing','decision'].includes(w.kind),'请逐项填写功能、处理方式、原因和验收要求。');
    ensure(refs(w.tasks,id=>tasks.has(id)&&active(tasks.get(id))) &&
      refs(w.history,id=>tasks.has(id)&&!active(tasks.get(id))),'请分开填写本项目的未完成任务和历史任务。');
    const title = key(w.title);
    ensure(title && !titles.has(title),'相同工作请合并，并关联所有涉及的功能。');
    titles.add(title);
    if (['reuse','extend'].includes(w.kind)) ensure(w.tasks.length,'请指定要复用或补充的未完成任务。');
    if (w.kind==='missing') {
      const linked = w.features.flatMap(id=>gaps.get(id).taskIds).filter(id=>tasks.has(id)&&active(tasks.get(id)));
      ensure(linked.every(id=>w.tasks.includes(id)), '请先列出已有的关联任务，说明它没有覆盖的部分。');
      ensure(!snapshot.tasks.some(t=>active(t)&&(key(t.title)===title || w.features.some(id=>{
        const ref = gaps.get(id).sourceRef;
        return t.inventory_ref === 'feature:'+id || (ref && t.inventory_ref===ref);
      }))), '已有同标题或同来源任务，请先核实原任务范围。');
    }
    w.features.forEach(id=>covered.add(id));
    const {kind,features,title:label,tasks:ids,history,reason,acceptance} = w;
    return {kind,features,title:label,tasks:ids,history,reason,acceptance};
  });
  ensure(covered.size===gaps.size,'尚有未核对的功能，请补全后再保存。');
  const needs = coordination.map(c=>{
    ensure(c && targets(c.features) && valid(c.owner,50) && valid(c.request) && !requests.has(key(c.request)),
      '请核实协调对象及具体请求，合并重复事项。');
    requests.add(key(c.request));
    ensure(c.type === undefined || ['resource','decision'].includes(c.type), '请选择协调事项的类型。');
    return {features:c.features,owner:c.owner,request:c.request,...(c.type ? {type:c.type} : {})};
  });
  return {work:items,coordination:needs,featureCount:covered.size};
}

// The derived report lives next to the local board. No task or feature records are updated.
export function saveTaskCheck(db,input) {
  const snapshot = scope(db,input.workspacePath);
  const {file,stamp} = snapshot;
  ensure(file,'请使用本地看板保存报告。');
  const report = {...validate(input,snapshot),checkedAt:Date.now(),stamp,basis:snapshot.basis};
  const existing = reportHash(file);
  ensure(input.token===hash([stamp,existing]),'任务、功能或报告已变化，请重新核对。');
  const raw = JSON.stringify(report);
  ensure(Buffer.byteLength(raw)<=8*1024*1024, '报告过大，请合并相同工作并精简说明。');
  const temp = file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temp,raw,{flag:'wx',mode:0o600});
    ensure(reportHash(file)===existing, '核对报告已变化，请重新读取。');
    fs.renameSync(temp,file);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  return {features:report.featureCount, work:report.work.length,coordination:report.coordination.length};
}

function compareTasks(db,snapshot,data,scanned) {
  const before=data.basis;
  if (!before) return {outdated:true};
  const {basis,gaps,workspace,tasks}=snapshot;
  const changedIds=Object.keys({...before.tasks,...basis.tasks}).filter(id=>
    before.tasks[id]?.digest!==basis.tasks[id]?.digest);
  const updated=new Map(tasks.map(t=>[t.id,t]));
  const changed=new Set(changedIds);
  const rows = changed.size ? (scanned || candidateRows(db,workspace,gaps,tasks).rows) : [];
  const pending=[];
  for (const f of gaps) {
    const related=data.work.filter(w=>w.features.includes(f.id));
    const row=rows.find(r=>r.id===f.id);
    const matches=new Set([...f.taskIds,...related.flatMap(w=>[...w.tasks,...w.history]),
      ...[...(row?.candidates||[]),...(row?.history||[])].map(c=>c.id)]);
    const tasks=changedIds.filter(id=>matches.has(id) || related.some(w=>
      updated.has(id) && key(updated.get(id).title)===key(w.title))).map(id=>({
        id,from:before.tasks[id]?.status || null,to:basis.tasks[id]?.status || null,
        title:updated.get(id)?.title || id,
    }));
    if (tasks.length || f.assessment.outdated || basis.features[f.id]!==before.features[f.id])
      pending.push({id:f.id,name:f.name,tasks,reason:tasks.length?'相关任务有变化':
        f.assessment.outdated?'功能依据已变动':'功能判断有变化'});
  }
  const blocked=new Set(pending.map(f=>f.id));
  const current=new Set(gaps.map(f=>f.id));
  const safe=w=>w.features.every(id=>current.has(id) && !blocked.has(id));
  const work=data.work.filter(safe);
  const kept=new Set(work.flatMap(w=>w.features));
  for (const f of gaps) {
    if (!kept.has(f.id) && !blocked.has(f.id))
      pending.push({id:f.id,name:f.name,tasks:[],reason:'共用工作发生变化'});
  }
  const coordination=data.coordination.filter(c=>safe(c) && c.features.every(id=>kept.has(id)));
  if (!work.length) return {outdated:true,pending};
  const filtered={...snapshot,gaps:gaps.filter(f=>kept.has(f.id))};
  return {...validate({work,coordination},filtered),checkedAt:data.checkedAt,pending};
}

function readReport(file,snapshot,db,rows) {
  if (!file || !fs.existsSync(file)) return;
  try {
    reportHash(file);
    const data=JSON.parse(fs.readFileSync(file,'utf8'));
    if (data.stamp===snapshot.stamp)
      return {...validate(data,snapshot),checkedAt:data.checkedAt};
    return compareTasks(db,snapshot,data,rows);
  } catch { return {outdated:true}; }
}

export function savedTaskCheck(db,workspace,features) {
  if (!features.length) return;
  const file=fileFor(db,workspace);
  if (!file || !fs.existsSync(file)) return;
  return readReport(file,scope(db,workspace,features),db);
}
