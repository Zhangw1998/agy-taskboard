import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasConversationServiceEnv, listLiveConversationsViaApi } from './conversation-api.mjs';
import { formatModelLabel } from './model-utils.mjs';
import { loadProjectConfig } from './project-config.mjs';
import { discoverProjectSpecs } from './spec.mjs';

const require = createRequire(import.meta.url);

let NativeDatabaseSync = null;
try {
  NativeDatabaseSync = require('node:sqlite').DatabaseSync;
} catch {
  NativeDatabaseSync = null;
}

const RESERVED_PROJECT_IDS = new Set(['', 'default-cli-project']);

export function normalizeWorkspaceUri(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '__GLOBAL__') return null;
  try {
    const abs = trimmed.startsWith('file://') ? fileURLToPath(trimmed) : trimmed;
    if (!path.isAbsolute(abs)) return null;
    const resolved = path.resolve(abs);
    return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    return null;
  }
}

function extractFolderUrisFromNode(node, acc) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) extractFolderUrisFromNode(item, acc);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (
      (k === 'folderUri' || k === 'workspaceUri' || k === 'rootUri' || k === 'path') &&
      typeof v === 'string'
    ) {
      const norm = normalizeWorkspaceUri(v);
      if (norm) acc.push(norm);
    } else if (v && typeof v === 'object') {
      extractFolderUrisFromNode(v, acc);
    }
  }
}

function getOfficialProjectsRegistryDirs() {
  const home = os.homedir();
  const dirs = [];
  if (process.env.TASKBOARD_PROJECTS_DIR) {
    dirs.push(process.env.TASKBOARD_PROJECTS_DIR);
  }
  if (process.env.GEMINI_HOME) {
    dirs.push(path.join(process.env.GEMINI_HOME, 'config', 'projects'));
  }
  dirs.push(
    path.join(home, '.gemini', 'config', 'projects'),
    path.join(home, 'Library', 'Application Support', 'Antigravity', 'config', 'projects')
  );
  if (process.env.XDG_CONFIG_HOME) {
    dirs.push(path.join(process.env.XDG_CONFIG_HOME, 'gemini', 'config', 'projects'));
  }
  dirs.push(path.join(home, '.config', 'gemini', 'config', 'projects'));
  if (process.env.APPDATA) {
    dirs.push(path.join(process.env.APPDATA, 'Antigravity', 'config', 'projects'));
  }
  return [...new Set(dirs)];
}

function scoreProjectName(name) {
  return /\s+\d+$/.test(name) ? 1000 + name.length : name.length;
}

export function readOfficialSidebarProjects() {
  const dirs = getOfficialProjectsRegistryDirs();
  const byFolder = new Map();

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of files) {
      if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.startsWith('.')) continue;
      const stem = ent.name.slice(0, -5);
      if (RESERVED_PROJECT_IDS.has(stem) || stem.includes('.backup')) continue;

      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, ent.name), 'utf8'));
        const projId = String(raw?.id || stem).trim();
        if (RESERVED_PROJECT_IDS.has(projId)) continue;
        if (raw?.archived === true || raw?.deleted === true || raw?.hidden === true) continue;

        const folders = [];
        extractFolderUrisFromNode(raw?.projectResources ?? raw, folders);
        const validFolders = [...new Set(folders)].filter((p) => fs.existsSync(p));
        if (validFolders.length === 0) continue;

        const primaryFolder = validFolders[0];
        const displayName =
          String(raw?.name || path.basename(primaryFolder)).trim() || path.basename(primaryFolder);

        const prev = byFolder.get(primaryFolder);
        if (!prev || scoreProjectName(displayName) < scoreProjectName(prev.name)) {
          byFolder.set(primaryFolder, {
            id: projId,
            name: displayName,
            path: primaryFolder,
          });
        }
      } catch {}
    }

    if (byFolder.size > 0) {
      break;
    }
  }

  return [...byFolder.values()];
}

export function resolveOfficialProjectId(workspacePath) {
  const norm = normalizeWorkspaceUri(workspacePath);
  if (!norm) return '';
  const official = readOfficialSidebarProjects();
  const matched = official.find((p) => p.path === norm);
  return matched?.id ? String(matched.id).trim() : '';
}

function queryReadOnlySqlite(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return [];
  if (NativeDatabaseSync) {
    let roDb = null;
    try {
      roDb = new NativeDatabaseSync(dbPath, { readOnly: true });
      return roDb.prepare(sql).all();
    } catch {
      return [];
    } finally {
      try {
        roDb?.close();
      } catch {}
    }
  }

  try {
    const uri = `file:${dbPath}?mode=ro`;
    const stdout = execFileSync('sqlite3', ['-json', uri], {
      input: `${sql};\n`,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 3000,
    }).trim();
    return stdout ? JSON.parse(stdout) : [];
  } catch {
    return [];
  }
}

function parseWorkspaceList(rawVal) {
  if (!rawVal) return [];
  const str = String(rawVal).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const arr = JSON.parse(str);
      if (Array.isArray(arr)) {
        return arr.map((item) => normalizeWorkspaceUri(String(item))).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  const single = normalizeWorkspaceUri(str);
  return single ? [single] : [];
}

function normalizeEpochMs(val) {
  if (!val) return 0;
  if (typeof val === 'number' || /^\d+$/.test(String(val))) {
    const n = Number(val);
    if (n > 1e14) return Math.floor(n / 1000);
    if (n > 1e11) return n;
    if (n > 1e8) return n * 1000;
    return 0;
  }
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? parsed : 0;
}

const LIVE_CACHE_SETTINGS_KEY = 'live_conversations_cache';
const LIVE_CACHE_MAX_AGE_MS = 5 * 60_000;

export function readLiveConversationsCache(boardDb, maxAgeMs = LIVE_CACHE_MAX_AGE_MS) {
  if (!boardDb) return null;
  try {
    const row = boardDb
      .prepare('SELECT value_json, updated_at FROM board_settings WHERE key = ?')
      .get(LIVE_CACHE_SETTINGS_KEY);
    if (!row?.value_json) return null;
    const parsed = JSON.parse(String(row.value_json));
    const updatedAt = Number(parsed?.updatedAt || row.updated_at || 0);
    if (!Array.isArray(parsed?.conversations)) return null;
    if (maxAgeMs > 0 && (!updatedAt || Date.now() - updatedAt > maxAgeMs)) {
      return null;
    }
    return parsed.conversations;
  } catch {
    return null;
  }
}

export function writeLiveConversationsCache(boardDb, conversations, now = Date.now()) {
  if (!boardDb || !Array.isArray(conversations)) return false;
  try {
    const payload = JSON.stringify({
      updatedAt: now,
      conversations,
    });
    boardDb
      .prepare(
        `INSERT INTO board_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(LIVE_CACHE_SETTINGS_KEY, payload, now);
    return true;
  } catch {
    return false;
  }
}

export function discoverProjectsAndSessions(boardDb, options = {}) {
  const home = os.homedir();
  const appDataDir = process.env.ANTIGRAVITY_USER_DATA_DIR || path.join(home, '.gemini', 'antigravity');
  const appSummaryDb = path.join(appDataDir, 'conversation_summaries.db');
  const appConvDir = path.join(appDataDir, 'conversations');
  const hasConvDir = fs.existsSync(appConvDir);
  const liveConversations = Array.isArray(options?.liveConversations)
    ? options.liveConversations
    : options?.liveConversations === false
      ? null
      : readLiveConversationsCache(boardDb);
  const liveByProjectId = new Map();
  const liveById = new Map();
  if (liveConversations) {
    for (const c of liveConversations) {
      if (!c || !c.id) continue;
      const cid = String(c.id).trim();
      const pid = String(c.projectId || '').trim();
      liveById.set(cid, c);
      if (pid) {
        if (!liveByProjectId.has(pid)) liveByProjectId.set(pid, []);
        liveByProjectId.get(pid).push(c);
      }
    }
  }

  const projectMap = new Map();

  function registerProject(wsPath, preferredName, projectId) {
    const norm = normalizeWorkspaceUri(wsPath) || path.resolve(wsPath);
    let entry = projectMap.get(norm);
    if (!entry) {
      entry = {
        id: projectId,
        path: norm,
        name: preferredName || path.basename(norm) || norm,
        existsOnDisk: fs.existsSync(norm),
        sessionsMap: new Map(),
        activeModelName: '',
        activeModelUpdatedAt: 0,
        taskCount: 0,
        lastActiveAt: 0,
      };
      projectMap.set(norm, entry);
    } else if (preferredName) {
      entry.name = preferredName;
    }
    return entry;
  }

  // 1. Authoritative source: Antigravity App's official sidebar `Projects` registry
  const officialProjects = readOfficialSidebarProjects();
  for (const op of officialProjects) {
    registerProject(op.path, op.name, op.id);
  }
  const hasAuthoritativeList = officialProjects.length > 0;

  // 2. Include user-pinned custom workspaces & workspaces that already hold active Taskboard cards
  try {
    const pinnedRow = boardDb
      .prepare("SELECT value_json FROM board_settings WHERE key = 'pinnedWorkspaces'")
      .get();
    if (pinnedRow?.value_json) {
      const pinned = JSON.parse(String(pinnedRow.value_json));
      if (Array.isArray(pinned)) {
        for (const p of pinned) {
          const norm = normalizeWorkspaceUri(String(p));
          if (norm && fs.existsSync(norm)) registerProject(norm);
        }
      }
    }

    const taskCounts = boardDb
      .prepare(
        "SELECT workspace_path, COUNT(*) AS cnt, MAX(updated_at) AS max_ts FROM tasks WHERE status != 'archived' GROUP BY workspace_path"
      )
      .all();
    for (const row of boardDb.prepare('SELECT DISTINCT workspace_path FROM feature_records').all()) {
      registerProject(row.workspace_path);
    }
    for (const tc of taskCounts) {
      if (!tc.workspace_path || tc.workspace_path === '__GLOBAL__') continue;
      const proj = registerProject(String(tc.workspace_path));
      proj.taskCount = Number(tc.cnt || 0);
      const maxTs = Number(tc.max_ts || 0);
      if (maxTs > proj.lastActiveAt) proj.lastActiveAt = maxTs;
    }
  } catch {}

  // 3. Authoritative live conversations from Antigravity ConversationService (excludes deleted/archived/child/foreign)
  const officialProjById = new Map();
  for (const proj of projectMap.values()) {
    if (proj.id) officialProjById.set(String(proj.id), proj);
  }
  if (liveConversations) {
    for (const [pid, list] of liveByProjectId.entries()) {
      const proj = officialProjById.get(pid);
      if (!proj) continue;
      for (const c of list) {
        const updatedAt = Number(c.updatedAt || 0);
        if (updatedAt > proj.lastActiveAt) proj.lastActiveAt = updatedAt;
        proj.sessionsMap.set(c.id, {
          id: c.id,
          title: c.title || `对话 ${c.id.slice(0, 8)}`,
          modelName: '',
          modelLabel: '',
          runState: c.runState || '',
          updatedAt,
        });
      }
    }
  }

  // 4. Attach conversations from conversation_summaries.db (strictly filtered when fallback; model-enrichment only when liveConversations present)
  const knownSummaryMeta = new Map();
  const excludedSummaryIds = new Set();
  const tables = queryReadOnlySqlite(
    appSummaryDb,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  );
  if (tables.some((t) => t.name === 'conversation_summaries')) {
    const colsInfo = queryReadOnlySqlite(appSummaryDb, 'PRAGMA table_info(conversation_summaries)');
    const colNames = new Set(colsInfo.map((c) => String(c.name)));

    const idCol = colNames.has('conversation_id') ? 'conversation_id' : colNames.has('id') ? 'id' : null;
    const wsCol = ['workspace_uris', 'workspace_paths', 'workspaces', 'cwd'].find((c) => colNames.has(c));

    if (idCol && wsCol) {
      const titleCol = ['title', 'summary', 'display_title', 'name'].find((c) => colNames.has(c));
      const parentCol = ['parent_conversation_id', 'parent_id'].find((c) => colNames.has(c));
      const stepCol = colNames.has('step_count') ? 'step_count' : null;
      const modelCol = ['model_name', 'model', 'last_model'].find((c) => colNames.has(c));
      const timeCol = ['last_modified_time', 'updated_at', 'last_modified', 'created_at'].find((c) =>
        colNames.has(c)
      );
      const projCol = colNames.has('project_id') ? 'project_id' : null;
      const killedCol = colNames.has('killed') ? 'killed' : null;
      const depthCol = colNames.has('nesting_depth') ? 'nesting_depth' : null;
      const agentCol = colNames.has('agent_name') ? 'agent_name' : null;

      // Track subagent, killed, or zero-step conversations so session_bindings never resurrects them.
      const excludeConds = [];
      if (parentCol) excludeConds.push(`COALESCE(${parentCol}, '') != ''`);
      if (depthCol) excludeConds.push(`COALESCE(${depthCol}, 0) > 0`);
      if (killedCol) excludeConds.push(`COALESCE(${killedCol}, 0) != 0`);
      if (agentCol) excludeConds.push(`COALESCE(${agentCol}, '') != ''`);
      if (excludeConds.length > 0) {
        const excludedRows = queryReadOnlySqlite(
          appSummaryDb,
          `SELECT ${idCol} AS cid FROM conversation_summaries WHERE ${excludeConds.join(' OR ')}`
        );
        for (const er of excludedRows) {
          const ecid = String(er.cid || '').trim();
          if (ecid) excludedSummaryIds.add(ecid);
        }
      }

      const filters = [];
      if (parentCol) filters.push(`COALESCE(${parentCol}, '') = ''`);
      if (stepCol) filters.push(`${stepCol} > 0`);
      if (killedCol) filters.push(`COALESCE(${killedCol}, 0) = 0`);
      if (depthCol) filters.push(`COALESCE(${depthCol}, 0) = 0`);
      if (agentCol) filters.push(`COALESCE(${agentCol}, '') = ''`);
      const whereSql = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const orderSql = timeCol ? `ORDER BY ${timeCol} DESC` : '';

      const selectCols = [
        `${idCol} AS cid`,
        `${wsCol} AS ws_raw`,
        titleCol ? `${titleCol} AS ctitle` : "'' AS ctitle",
        modelCol ? `${modelCol} AS cmodel` : "'' AS cmodel",
        timeCol ? `${timeCol} AS ts` : '0 AS ts',
        projCol ? `${projCol} AS cproj` : "'' AS cproj",
      ].join(', ');

      const rows = queryReadOnlySqlite(
        appSummaryDb,
        `SELECT ${selectCols} FROM conversation_summaries ${whereSql} ${orderSql} LIMIT 200`
      );

      for (const r of rows) {
        const cid = String(r.cid || '').trim();
        if (!cid) continue;
        const cproj = String(r.cproj || '').trim();
        knownSummaryMeta.set(cid, { projectId: cproj });

        if (
          hasConvDir &&
          !fs.existsSync(path.join(appConvDir, `${cid}.db`)) &&
          !fs.existsSync(path.join(appConvDir, `${cid}.pb`))
        ) {
          continue;
        }

        const workspaces = parseWorkspaceList(r.ws_raw);
        const updatedAt = normalizeEpochMs(r.ts);
        const title = String(r.ctitle || '').replace(/\s+/g, ' ').trim() || `对话 ${cid.slice(0, 8)}`;
        const modelName = String(r.cmodel || '').trim();

        // If authoritative liveConversations already populated official projects,
        // only enrich existing live sessions with model info (never re-introduce deleted/archived ones).
        if (liveConversations) {
          const liveItem = liveById.get(cid);
          if (!liveItem) continue;
          const targetProj = liveItem.projectId ? officialProjById.get(liveItem.projectId) : null;
          if (targetProj) {
            const existing = targetProj.sessionsMap.get(cid);
            if (existing && modelName && !existing.modelName) {
              existing.modelName = modelName;
              existing.modelLabel = formatModelLabel(modelName);
            }
            if (modelName && updatedAt >= targetProj.activeModelUpdatedAt) {
              targetProj.activeModelName = modelName;
              targetProj.activeModelUpdatedAt = updatedAt;
            }
          }
          continue;
        }

        // Fallback mode (no ConversationService): honor project_id strictly when present.
        if (cproj && officialProjById.size > 0) {
          const exactProj = officialProjById.get(cproj);
          if (!exactProj) continue;
          if (updatedAt > exactProj.lastActiveAt) exactProj.lastActiveAt = updatedAt;
          if (modelName && updatedAt >= exactProj.activeModelUpdatedAt) {
            exactProj.activeModelName = modelName;
            exactProj.activeModelUpdatedAt = updatedAt;
          }
          if (!exactProj.sessionsMap.has(cid)) {
            exactProj.sessionsMap.set(cid, {
              id: cid,
              title,
              modelName,
              modelLabel: modelName ? formatModelLabel(modelName) : '',
              updatedAt,
            });
          }
          continue;
        }

        for (const ws of workspaces) {
          if (!fs.existsSync(ws)) continue;
          if (hasAuthoritativeList && !projectMap.has(ws)) continue;

          const proj = registerProject(ws);
          if (cproj && proj.id && cproj !== proj.id) continue;
          if (updatedAt > proj.lastActiveAt) proj.lastActiveAt = updatedAt;
          if (modelName && updatedAt >= proj.activeModelUpdatedAt) {
            proj.activeModelName = modelName;
            proj.activeModelUpdatedAt = updatedAt;
          }
          if (!proj.sessionsMap.has(cid)) {
            proj.sessionsMap.set(cid, {
              id: cid,
              title,
              modelName,
              modelLabel: modelName ? formatModelLabel(modelName) : '',
              updatedAt,
            });
          }
        }
      }
    }
  }

  try {
    const boundRows = boardDb
      .prepare('SELECT * FROM session_bindings ORDER BY updated_at DESC LIMIT 120')
      .all();
    for (const r of boundRows) {
      if (!r.workspace_path || r.workspace_path === '__GLOBAL__') continue;
      const norm = normalizeWorkspaceUri(String(r.workspace_path));
      if (!norm || !fs.existsSync(norm)) continue;
      if (hasAuthoritativeList && !projectMap.has(norm)) continue;

      const proj = registerProject(norm);
      const ts = Number(r.updated_at || 0);
      if (ts > proj.lastActiveAt) proj.lastActiveAt = ts;

      const modelName = String(r.model_name || '').trim();
      if (modelName && ts >= proj.activeModelUpdatedAt) {
        proj.activeModelName = modelName;
        proj.activeModelUpdatedAt = ts;
      }

      const cid = String(r.conversation_id || '').trim();
      if (!cid) continue;

      if (liveConversations && proj.id) {
        // Authoritative live list is active for this official project: only enrich model metadata,
        // never re-add deleted, archived, or foreign-project sessions from stale session_bindings.
        const existing = proj.sessionsMap.get(cid);
        if (existing && modelName && !existing.modelName) {
          existing.modelName = modelName;
          existing.modelLabel = formatModelLabel(modelName);
        }
        continue;
      }

      // Fallback mode: verify the conversation still exists locally, is not a subagent/killed session,
      // and belongs to this project.
      if (excludedSummaryIds.has(cid)) continue;
      if (!conversationExistsLocally(cid)) continue;
      const sumMeta = knownSummaryMeta.get(cid);
      if (sumMeta?.projectId && proj.id && sumMeta.projectId !== proj.id) continue;

      const existing = proj.sessionsMap.get(cid);
      if (!existing) {
        proj.sessionsMap.set(cid, {
          id: cid,
          title: String(r.title || '').trim() || `对话 ${cid.slice(0, 8)}`,
          modelName,
          modelLabel: modelName ? formatModelLabel(modelName) : '',
          updatedAt: ts,
        });
      } else if (modelName && !existing.modelName) {
        existing.modelName = modelName;
        existing.modelLabel = formatModelLabel(modelName);
      }
    }
  } catch {}

  let globalDispatchTarget = 'project';
  try {
    const prefRow = boardDb.prepare("SELECT value_json FROM board_settings WHERE key = 'preferences'").get();
    if (prefRow?.value_json) {
      const parsed = JSON.parse(String(prefRow.value_json));
      if (parsed?.defaultDispatchTarget === 'project' || parsed?.defaultDispatchTarget === 'dispatcher') {
        globalDispatchTarget = parsed.defaultDispatchTarget;
      }
    }
  } catch {}

  return [...projectMap.values()]
    .map((p) => {
      const specInfo = discoverProjectSpecs(p.path);
      const projCfg = loadProjectConfig(p.path);
      const projectDispatchTarget = projCfg.defaultDispatchTarget || '';
      const effectiveDispatchTarget = projectDispatchTarget || globalDispatchTarget;
      return {
        id: p.id || null,
        path: p.path,
        name: p.name,
        existsOnDisk: p.existsOnDisk,
        hasAgentsMd: specInfo.hasAgentsMd,
        defaultSpecPath: specInfo.defaultSpecPath,
        specFiles: specInfo.specFiles,
        defaultDispatchTarget: projectDispatchTarget,
        effectiveDispatchTarget,
        defaultConversationId: projCfg.defaultConversationId || '',
        activeModelName: p.activeModelName || '',
        activeModelLabel: p.activeModelName ? formatModelLabel(p.activeModelName) : '',
        sessionCount: p.sessionsMap.size,
        taskCount: p.taskCount,
        lastActiveAt: p.lastActiveAt,
        recentSessions: [...p.sessionsMap.values()]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 20),
      };
    })
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.name.localeCompare(b.name));
}

export async function discoverProjectsAndSessionsAsync(boardDb, options = {}) {
  let liveConversations = null;
  if (hasConversationServiceEnv()) {
    try {
      liveConversations = await listLiveConversationsViaApi({
        pageSize: 100,
        force: Boolean(options?.forceLive),
      });
      if (Array.isArray(liveConversations)) {
        writeLiveConversationsCache(boardDb, liveConversations);
      }
    } catch {
      liveConversations = null;
    }
  }
  if (!Array.isArray(liveConversations)) {
    liveConversations = readLiveConversationsCache(boardDb);
  }
  return discoverProjectsAndSessions(boardDb, { liveConversations });
}

export function resolveWorkspaceForSession(boardDb, rawWorkspace, conversationId) {
  const trimmed = String(rawWorkspace || '').trim();
  const projects = discoverProjectsAndSessions(boardDb);

  if (trimmed && trimmed !== '.') {
    const direct = normalizeWorkspaceUri(trimmed);
    if (direct) return direct;

    const exactName = projects.find((p) => p.name.toLowerCase() === trimmed.toLowerCase());
    if (exactName) return exactName.path;
    const suffixMatch = projects.find((p) => p.path.toLowerCase().endsWith(`/${trimmed.toLowerCase()}`));
    if (suffixMatch) return suffixMatch.path;
  }

  if (conversationId) {
    try {
      const bound = boardDb
        .prepare('SELECT workspace_path FROM session_bindings WHERE conversation_id = ?')
        .get(String(conversationId));
      if (bound?.workspace_path && bound.workspace_path !== '__GLOBAL__') {
        return normalizeWorkspaceUri(String(bound.workspace_path));
      }
    } catch {}

    for (const p of projects) {
      if (p.recentSessions.some((s) => s.id === conversationId)) {
        return p.path;
      }
    }
  }

  try {
    const recentBound = boardDb
      .prepare(
        "SELECT workspace_path, updated_at FROM session_bindings WHERE workspace_path != '__GLOBAL__' ORDER BY updated_at DESC LIMIT 1"
      )
      .get();
    if (recentBound?.workspace_path && Date.now() - Number(recentBound.updated_at) < 6 * 3600_000) {
      const norm = normalizeWorkspaceUri(String(recentBound.workspace_path));
      if (norm && (!projects.length || projects.some((p) => p.path === norm))) {
        return norm;
      }
    }
  } catch {}

  try {
    const cfgRow = boardDb
      .prepare("SELECT value_json FROM board_settings WHERE key = 'preferences'")
      .get();
    if (cfgRow?.value_json) {
      const prefs = JSON.parse(String(cfgRow.value_json));
      if (prefs?.defaultWorkspace && path.isAbsolute(prefs.defaultWorkspace)) {
        return path.resolve(prefs.defaultWorkspace);
      }
    }
  } catch {}

  return projects.length > 0 ? projects[0].path : null;
}

export const DISPATCH_TARGET_PROJECT_NEW = '__PROJECT_NEW__';
export const DISPATCH_TARGET_DISPATCHER = '__DISPATCHER__';

export function isSentinelDispatchTarget(val) {
  const s = String(val || '').trim();
  return s === DISPATCH_TARGET_PROJECT_NEW || s === DISPATCH_TARGET_DISPATCHER || s.startsWith('__');
}

export function conversationExistsLocally(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid || cid.startsWith('conv-') || isSentinelDispatchTarget(cid) || !/^[a-zA-Z0-9_-]+$/.test(cid)) {
    return false;
  }
  const home = os.homedir();
  const appDataDir = process.env.ANTIGRAVITY_USER_DATA_DIR || path.join(home, '.gemini', 'antigravity');
  const appConvDir = path.join(appDataDir, 'conversations');
  if (!fs.existsSync(appConvDir)) {
    return true;
  }
  return (
    fs.existsSync(path.join(appConvDir, `${cid}.db`)) ||
    fs.existsSync(path.join(appConvDir, `${cid}.pb`))
  );
}
