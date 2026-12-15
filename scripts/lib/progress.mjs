import { dispatcherState } from './auto-state.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { projectFile } from './feature-assessment.mjs';
import { listFeatures } from './features.mjs';
import { getBoardDigest } from './state-machine.mjs';
import { taskCheckFile, savedTaskCheck } from './task-check.mjs';
import { normalizeWorkspaceUri } from './workspace-discovery.mjs';
import { BoardError } from './db.mjs';

// A UI poll observes local evidence, without changing the database concurrency token.
const watches = new WeakMap();
export function overviewDigest(db) {
  const board=getBoardDigest(db);
  let watch=watches.get(db);
  if (!watch || watch.digest!==board.digest) {
    const projects=new Map();
    for (const row of db.prepare("SELECT workspace_path,json_extract(data,'$.assessment.inputs') AS inputs FROM feature_records").all()) {
      if (!row.inputs) continue;
      if (!projects.has(row.workspace_path)) projects.set(row.workspace_path,new Set());
      const files=projects.get(row.workspace_path);
      for (const [file] of JSON.parse(row.inputs)) files.add(file);
    }
    watch={projects,digest:board.digest};
    watches.set(db,watch);
  }
  const hash=createHash('sha256');
  hash.update(dispatcherState(db));
  for (const row of db.prepare("SELECT value_json FROM board_settings WHERE key LIKE 'automatic-run:%' ORDER BY key").all())
    hash.update(row.value_json);
  hash.update(JSON.stringify(db.prepare("SELECT id,status FROM dispatch_queue WHERE status IN ('pending','processing') ORDER BY id").all()));
  for (const [workspace,files] of watch.projects) {
    for (const file of files) {
      try {
        const {stamp,ctime}=projectFile(workspace,file);
        hash.update(JSON.stringify([stamp,ctime]));
      } catch { hash.update('unavailable'); }
    }
    const report=taskCheckFile(db,workspace);
    try {
      const stat=fs.lstatSync(report);
      hash.update(JSON.stringify([stat.size,stat.ctimeMs,stat.mtimeMs]));
    } catch { hash.update('no-report'); }
  }
  return {...board,digest:board.digest+'|'+hash.digest('hex')};
}

export function progressChanges(db,input) {
  const workspace=normalizeWorkspaceUri(input.workspacePath);
  if (!workspace) throw new BoardError('INVALID_WORKSPACE','请选择一个项目。');
  const features=listFeatures(db,{workspacePath:workspace});
  const report=savedTaskCheck(db,workspace,features);
  const changed=[], history=[], unassessed=[];
  const scope=features.filter(f=>!input.module||input.module===f.module);
  for (const f of scope) {
    const a=f.assessment;
    const feature={id:f.id,ifVersion:f.version,name:f.name,module:f.module,taskIds:f.taskIds};
    if (!a) { unassessed.push(feature); continue; }
    if (a.changes.length) changed.push({...feature,stage:a.stage,needsReview:a.outdated,changes:a.changes,
      before:a.before,finding:a.finding,next:a.next,tests:a.tests,visual:a.visual,sources:a.sources,reports:a.reports,visualReport:a.visualReport});
    if (a.previous) history.push({...feature,previous:a.previous,stage:a.stage,checkedAt:a.checkedAt,
      finding:a.finding,tests:a.tests,visual:a.visual});
  }
  return {total:scope.length,unchanged:scope.length-changed.length-unassessed.length,
    needsReview:changed.filter(f=>f.needsReview).length,changed,unassessed,history,
    taskReportOutdated:!!report?.outdated,taskReview:report?.pending?.filter(r=>scope.some(f=>f.id===r.id))||[]};
}
