import { guardManualClaim, handOff } from './auto-state.mjs';
import { exportConnectorsForBackup, importConnectorsFromBackup } from './connectors.mjs';
import { consolidateFeatureRows } from './feature-migration.mjs';
import { restoreFeatures } from './features.mjs';
import { acceptanceDetail, assertCompletion, beforeChecks, collectProof, coordinate, startCycle } from './acceptance.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertVersion,
  BoardError,
  BUILTIN_TEMPLATES,
  DEFAULT_PREFERENCES,
  DEFAULT_TAG_CATALOG,
  inferTaskModule,
  normalizeModuleName,
  normalizeTaskStatus,
  TAG_COLOR_KEYS,
  withTransaction,
  wouldCreateCycle,
} from './db.mjs';
import {
  canonicalizeModelId,
  discoverModelContext,
  EFFORT_OPTION_LABELS,
  EFFORT_SHORT_LABELS,
  encodeModelSelectValue,
  formatModelLabel,
  normalizeEffortValue,
  normalizeModelSelection,
  resolveTaskModelDisplay,
} from './model-utils.mjs';
import {
  DEFAULT_DISPATCH_PROMPT_TEMPLATES,
  DISPATCH_PROMPT_PLACEHOLDERS,
  renderDispatchPromptTemplate,
} from './prompt-templates.mjs';
import {
  appendLessonToAgentsMd,
  discoverProjectSpecs,
  initProjectAgentsMd,
  readSpecContent,
} from './spec.mjs';
import {
  analyzeDiffRisk,
  COMPLETE_POLICIES as VALID_AGENT_COMPLETE_POLICIES,
  DISPATCH_TARGETS as VALID_DISPATCH_TARGETS,
  resolveAgentPolicy,
  loadProjectConfig,
  runProjectQualityGates,
} from './project-config.mjs';
import {
  conversationExistsLocally,
  discoverProjectsAndSessions,
  isSentinelDispatchTarget,
  normalizeWorkspaceUri,
  resolveWorkspaceForSession,
} from './workspace-discovery.mjs';
import {
  collectWorktreeEvidence,
  deriveBranchName,
  ensureWorktreeIsolation,
  getRepoDiff,
  gitRefExists,
  mergeAndCleanupWorktree,
  runGit,
} from './worktree.mjs';

const PLUGIN_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VALID_PRIORITIES = new Set(['urgent', 'normal', 'low']);
const VALID_TRACKS = new Set(['fast', 'slow']);
const VALID_MODEL_TIERS = new Set(['inherit', 'pro', 'flash']);
const VALID_ISOLATION = new Set(['worktree', 'direct']);
const VALID_CRON_POLICIES = new Set(['spawn_next', 'reset_todo']);
const VALID_LAYOUTS = new Set(['overview', 'kanban', 'list', 'triage']);
const VALID_BRANCH_PRESETS = new Set(['task/slug-id', 'task/id', 'prefix/slug-id', 'prefix/id']);
const VALID_PROJECT_GLOBAL_FALLBACKS = new Set(['ask', 'reuse_recent', 'dispatcher']);
const VALID_PROJECT_SESSION_STRATEGIES = new Set(['new', 'ask', 'reuse_recent']);
const VALID_DISPATCH_EXECUTION_MODES = new Set(['direct', 'subagent_on_reuse']);
const VALID_AUTO_CODE_REVIEW_MODES = new Set(['same_session_subagent', 'new_conversation']);
const VALID_SORT_MODES = new Set([
  'priority_updated',
  'updated_desc',
  'updated_asc',
  'created_desc',
  'created_asc',
  'id_asc',
  'id_desc',
  'status_asc',
]);
const VALID_COMPLETED_SOURCES = new Set(['ui', 'agent_confirmed', 'agent_auto']);
const VALID_STATUSES = new Set([
  'pending',
  'in_progress',
  'review',
  'done',
  'archived',
]);

function isAwaitingPlanApproval(row) {
  return String(row?.status || '') === 'review' && Boolean(row?.plan_markdown) && !Number(row?.plan_approved);
}

const VALID_TAG_COLORS = new Set(TAG_COLOR_KEYS);
const HEX_TAG_COLOR_RE = /^#[0-9a-f]{6}$/i;
const MAX_TAGS_PER_TASK = 6;
const MAX_TAG_LENGTH = 16;

function normalizeTagColor(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (VALID_TAG_COLORS.has(s)) return s;
  if (HEX_TAG_COLOR_RE.test(s)) return s;
  return 'slate';
}

export function normalizeTagName(raw) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, MAX_TAG_LENGTH);
}

export function normalizeTags(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    list = raw.split(/[,，、;；]+/);
  }
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const clean = normalizeTagName(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= MAX_TAGS_PER_TASK) break;
  }
  return result;
}

function parseTagsJson(raw) {
  if (Array.isArray(raw)) return normalizeTags(raw);
  try {
    return normalizeTags(JSON.parse(String(raw || '[]')));
  } catch {
    return [];
  }
}

export function getTagCatalog(db) {
  try {
    const row = db.prepare("SELECT value_json FROM board_settings WHERE key = 'tagCatalog'").get();
    if (row?.value_json) {
      const parsed = JSON.parse(String(row.value_json));
      if (Array.isArray(parsed)) {
        const seen = new Set();
        const cleaned = [];
        for (const entry of parsed) {
          const name = normalizeTagName(entry?.name);
          if (!name) continue;
          const key = name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          const color = normalizeTagColor(entry?.color);
          cleaned.push({ name, color });
        }
        return cleaned;
      }
    }
  } catch {}
  return DEFAULT_TAG_CATALOG.map((item) => ({ ...item }));
}

function writeTagCatalog(db, catalog) {
  db.prepare(
    `INSERT INTO board_settings (key, value_json, updated_at)
     VALUES ('tagCatalog', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(catalog), Date.now());
  return catalog;
}

export function upsertTagDefinition(db, input = {}) {
  const name = normalizeTagName(input.name);
  if (!name) {
    throw new BoardError('INVALID_INPUT', '标签名称不能为空。');
  }
  const color = normalizeTagColor(input.color);
  const oldName = normalizeTagName(input.oldName);

  return withTransaction(db, () => {
    const catalog = getTagCatalog(db);
    const nextKey = name.toLowerCase();

    if (oldName) {
      const oldKey = oldName.toLowerCase();
      const idx = catalog.findIndex((item) => item.name.toLowerCase() === oldKey);
      if (idx === -1) {
        throw new BoardError('TAG_NOT_FOUND', `未找到要修改的标签：${oldName}`);
      }
      const conflictIdx = catalog.findIndex((item, i) => i !== idx && item.name.toLowerCase() === nextKey);
      if (conflictIdx !== -1) {
        throw new BoardError('TAG_DUPLICATE', `标签「${name}」已存在。`);
      }
      catalog[idx] = { name, color };
      writeTagCatalog(db, catalog);

      // 改名时自动同步更新所有任务卡片与模板上的旧标签名
      if (oldName !== name) {
        const now = Date.now();
        const taskRows = db.prepare('SELECT id, tags_json FROM tasks').all();
        const updTask = db.prepare('UPDATE tasks SET tags_json = ?, version = version + 1, updated_at = ? WHERE id = ?');
        for (const r of taskRows) {
          const tags = parseTagsJson(r.tags_json);
          if (tags.some((t) => t.toLowerCase() === oldKey)) {
            const nextTags = normalizeTags(tags.map((t) => (t.toLowerCase() === oldKey ? name : t)));
            updTask.run(JSON.stringify(nextTags), now, r.id);
          }
        }
        const tplRows = db.prepare('SELECT id, tags_json FROM task_templates').all();
        const updTpl = db.prepare('UPDATE task_templates SET tags_json = ?, updated_at = ? WHERE id = ?');
        for (const r of tplRows) {
          const tags = parseTagsJson(r.tags_json);
          if (tags.some((t) => t.toLowerCase() === oldKey)) {
            const nextTags = normalizeTags(tags.map((t) => (t.toLowerCase() === oldKey ? name : t)));
            updTpl.run(JSON.stringify(nextTags), now, r.id);
          }
        }
      }
      return catalog;
    }

    if (catalog.some((item) => item.name.toLowerCase() === nextKey)) {
      throw new BoardError('TAG_DUPLICATE', `标签「${name}」已存在。`);
    }
    catalog.push({ name, color });
    return writeTagCatalog(db, catalog);
  });
}

export function deleteTagDefinition(db, input = {}) {
  const name = normalizeTagName(input.name);
  if (!name) {
    throw new BoardError('INVALID_INPUT', '请指定要删除的标签名称。');
  }
  const removeFromTasks = Boolean(input.removeFromTasks);
  const targetKey = name.toLowerCase();

  return withTransaction(db, () => {
    const catalog = getTagCatalog(db);
    const nextCatalog = catalog.filter((item) => item.name.toLowerCase() !== targetKey);
    writeTagCatalog(db, nextCatalog);

    if (removeFromTasks) {
      const now = Date.now();
      const taskRows = db.prepare('SELECT id, tags_json FROM tasks').all();
      const updTask = db.prepare('UPDATE tasks SET tags_json = ?, version = version + 1, updated_at = ? WHERE id = ?');
      for (const r of taskRows) {
        const tags = parseTagsJson(r.tags_json);
        if (tags.some((t) => t.toLowerCase() === targetKey)) {
          const nextTags = tags.filter((t) => t.toLowerCase() !== targetKey);
          updTask.run(JSON.stringify(nextTags), now, r.id);
        }
      }
      const tplRows = db.prepare('SELECT id, tags_json FROM task_templates').all();
      const updTpl = db.prepare('UPDATE task_templates SET tags_json = ?, updated_at = ? WHERE id = ?');
      for (const r of tplRows) {
        const tags = parseTagsJson(r.tags_json);
        if (tags.some((t) => t.toLowerCase() === targetKey)) {
          const nextTags = tags.filter((t) => t.toLowerCase() !== targetKey);
          updTpl.run(JSON.stringify(nextTags), now, r.id);
        }
      }
    }
    return nextCatalog;
  });
}

export function resetTagCatalog(db) {
  const current = getTagCatalog(db);
  const existingKeys = new Set(current.map((x) => x.name.toLowerCase()));
  const merged = [...current];
  for (const def of DEFAULT_TAG_CATALOG) {
    if (!existingKeys.has(def.name.toLowerCase())) {
      merged.push({ ...def });
    }
  }
  return writeTagCatalog(db, merged);
}

export function makeShortId(prefix = 'id') {
  return `${prefix}-${crypto.randomBytes(3).toString('hex')}`;
}

export function deriveProjectIssueKey(rawName) {
  const spaced = String(rawName || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
  if (!spaced) return 'TASK';

  const words = spaced.split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'TASK';

  if (words.length === 1) {
    const w = words[0].toUpperCase();
    if (w.length >= 2 && w.length <= 5) return w;
    if (w.length > 5) return w.slice(0, 4);
    return 'TASK';
  }

  if (words.length >= 3) {
    return words
      .slice(0, 4)
      .map((w) => w[0].toUpperCase())
      .join('');
  }

  const w1 = words[0].toUpperCase();
  const w2 = words[1].toUpperCase();
  if (w1.length + w2.length <= 5) {
    return `${w1}${w2}`;
  }
  if (w1.length <= 3) {
    return `${w1}${w2[0]}`;
  }
  return `${w1.slice(0, 3)}${w2[0]}`;
}

const IGNORED_MODULE_BASENAMES = new Set([
  'agents',
  'readme',
  'claude',
  'index',
  'template',
  '_template',
  'overview',
]);

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeModuleToken(raw) {
  const cleaned = String(raw || '')
    .trim()
    .split(':')
    .filter(Boolean)
    .pop() || '';
  const alnum = cleaned.replace(/[^a-zA-Z0-9]+/g, '').toUpperCase();
  if (!alnum || alnum.length < 2) return '';
  return alnum.slice(0, 12);
}

export function deriveModuleIssueKey(rawModule = '', specPath = '') {
  const explicit = sanitizeModuleToken(rawModule);
  if (explicit) return explicit;

  const normalizedSpec = String(specPath || '').replace(/\\/g, '/').trim();
  if (!normalizedSpec || normalizedSpec.includes('/00-global/') || normalizedSpec.startsWith('00-global/')) {
    return '';
  }

  const baseName = path.basename(normalizedSpec, path.extname(normalizedSpec));
  const lower = baseName.toLowerCase();
  if (!lower || IGNORED_MODULE_BASENAMES.has(lower) || lower.startsWith('_')) {
    return '';
  }

  // 仅当 Spec 位于子目录（如 specs/features/auth.md、docs/specs/auth.md）时自动提取模块段
  if (!normalizedSpec.includes('/')) {
    return '';
  }

  return sanitizeModuleToken(baseName);
}

export function allocateNextTaskId(db, workspacePath, explicitProjectName = '', moduleKey = '') {
  const baseName = explicitProjectName || path.basename(String(workspacePath || '')) || 'TASK';
  const projectPrefix = deriveProjectIssueKey(baseName);
  const normalizedModule = sanitizeModuleToken(moduleKey);
  const keyPrefix = normalizedModule ? `${projectPrefix}-${normalizedModule}` : projectPrefix;
  const settingKey = `seq:${keyPrefix}`;

  let nextNum = 1;
  try {
    const row = db.prepare('SELECT value_json FROM board_settings WHERE key = ?').get(settingKey);
    if (row?.value_json) {
      const parsed = Number(JSON.parse(String(row.value_json)));
      if (Number.isInteger(parsed) && parsed >= 1) {
        nextNum = parsed + 1;
      }
    } else {
      const existingRows = db
        .prepare('SELECT id FROM tasks WHERE id LIKE ?')
        .all(`${keyPrefix}-%`);
      let maxFound = 0;
      const pattern = new RegExp(`^${escapeRegExp(keyPrefix)}-(\\d+)$`);
      for (const r of existingRows) {
        const m = String(r.id).match(pattern);
        if (m) {
          const n = Number(m[1]);
          if (n > maxFound) maxFound = n;
        }
      }
      nextNum = maxFound + 1;
    }
  } catch {}

  while (db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(`${keyPrefix}-${nextNum}`)) {
    nextNum += 1;
  }

  db.prepare(
    `INSERT INTO board_settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(settingKey, JSON.stringify(nextNum), Date.now());

  return `${keyPrefix}-${nextNum}`;
}

export function getBoardDigest(db) {
  const taskStat = db
    .prepare(
      "SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_ts, COALESCE(SUM(version), 0) AS sum_ver FROM tasks WHERE status != 'archived'"
    )
    .get();
  const bindStat = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_ts FROM session_bindings')
    .get();
  const commentStat = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(created_at), 0) AS max_ts FROM comments')
    .get();
  const execStat = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(MAX(COALESCE(finished_at, started_at)), 0) AS max_ts FROM executions'
    )
    .get();
  const settingsStat = db
    .prepare("SELECT COALESCE(MAX(updated_at), 0) AS max_ts FROM board_settings WHERE key = 'tagCatalog'")
    .get();

  const features = db.prepare('SELECT COUNT(*) AS n, SUM(version) AS v FROM feature_records').get();
  const extItems = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_ts, COALESCE(SUM(version), 0) AS sum_ver FROM external_items')
    .get();
  const extConns = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_ts FROM external_connections')
    .get();
  const digest = [
    `${features.n}:${features.v || 0}`,
    `${taskStat?.cnt || 0}:${taskStat?.max_ts || 0}:${taskStat?.sum_ver || 0}`,
    `${bindStat?.cnt || 0}:${bindStat?.max_ts || 0}`,
    `${commentStat?.cnt || 0}:${commentStat?.max_ts || 0}`,
    `${execStat?.cnt || 0}:${execStat?.max_ts || 0}`,
    `${settingsStat?.max_ts || 0}`,
    `${extItems?.cnt || 0}:${extItems?.max_ts || 0}:${extItems?.sum_ver || 0}`,
    `${extConns?.cnt || 0}:${extConns?.max_ts || 0}`,
  ].join('|');

  return {
    digest,
    taskCount: Number(taskStat?.cnt || 0),
    updatedAt: Math.max(
      Number(taskStat?.max_ts || 0),
      Number(bindStat?.max_ts || 0),
      Number(extItems?.max_ts || 0),
      Number(extConns?.max_ts || 0)
    ),
  };
}

export function getModelCatalog(db) {
  return discoverModelContext(db);
}

export function resolveTargetAgentName(row) {
  const needsPlan = row.track === 'slow' && !row.plan_approved;
  const tier = row.model_tier || row.modelTier || 'inherit';
  if (needsPlan) {
    return tier === 'flash' ? 'task-planner-flash' : 'task-planner';
  }
  if (tier === 'pro') return 'task-worker-pro';
  if (tier === 'flash') return 'task-worker-flash';
  return 'task-worker';
}

const MAX_ARTIFACT_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

export function isUiTaggedTask(tags) {
  const list = Array.isArray(tags) ? tags : parseTagsJson(tags);
  return list.some((t) => {
    const k = String(t || '').trim().toLowerCase();
    return k === 'ui' || k.includes('界面') || k.includes('视觉') || k.includes('样式') || k === 'frontend';
  });
}

export function buildUiVerificationGuidance(specPath = '', customPrompt = '') {
  const custom = String(customPrompt || '').trim();
  if (custom) {
    const rendered = specPath ? custom.replaceAll('{specPath}', String(specPath)) : custom;
    return `\n【UI 自动验收要求（本任务含 UI 标签）】\n${rendered}`;
  }
  const specRef = specPath ? `（关联规范：${specPath}）` : '';
  return (
    `\n【UI 自动验收要求（本任务含 UI 标签）】\n` +
    `- 编码完成后，请按项目 \`AGENTS.md\` 或关联 Spec 文档${specRef}中定义的 UI 构建、视觉回归、组件预览或截图检查命令完成自动验证；\n` +
    `- 调用 \`taskboard_submit_report\` 时，请将验证结果与关键指标写入 \`verification\`（支持 Markdown 表格），并将关键界面截图、视觉对比图（Diff）或报告文件路径按 \`"说明文字::文件路径"\`（或 \`{ label, path, category: "diff" | "screenshot" }\`）写入 \`artifacts\`，以便用户在看板画廊直接看图验收。`
  );
}

function resolveArtifactFilePath(rawPath, workspacePath, worktreeMap) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (path.isAbsolute(clean)) return path.resolve(clean);
  const wtRoot = worktreeMap?.rootWorktreeDir ? String(worktreeMap.rootWorktreeDir) : '';
  if (wtRoot) {
    const wtCandidate = path.resolve(wtRoot, clean);
    if (fs.existsSync(wtCandidate)) return wtCandidate;
  }
  if (workspacePath) {
    return path.resolve(String(workspacePath), clean);
  }
  return path.resolve(clean);
}

function inferImageArtifactCategory(label = '', rawPath = '', explicitCategory = '') {
  const norm = String(explicitCategory || '').trim().toLowerCase();
  if (norm === 'heatmap' || norm === 'diff' || norm === 'comparison' || norm === 'parity') return 'heatmap';
  if (norm === 'screenshot' || norm === 'preview' || norm === 'device' || norm === 'real_device' || norm === 'real-device') {
    return 'device';
  }

  const text = `${String(label || '')} ${String(rawPath || '')}`.toLowerCase();
  const isDiffPath =
    /(?:^|[\\/])diffs[\\/]/.test(text) ||
    /(?:^|[_\-\s/])diff\.(?:png|jpe?g|webp|gif|svg)\b/.test(text) ||
    /(?:heatmap|visual[_\-]?diff|parity[_\-]?diff)/.test(text);
  const isDiffLabel =
    /(对比|热力图|三联|视觉差异|ssim|heatmap|\bdiff\b)/.test(text);
  if (isDiffPath || isDiffLabel) return 'heatmap';
  return 'device';
}

function archiveDiffPatch(db, patchText, sourceLabel, assetsDir) {
  const text = String(patchText || '');
  if (!text.trim() || !assetsDir) return '';
  const resolvedAssetsDir = path.resolve(String(assetsDir));
  try {
    fs.mkdirSync(resolvedAssetsDir, { recursive: true });
    const buf = Buffer.from(text, 'utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const dest = path.join(resolvedAssetsDir, `${sha256}.patch`);
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, buf);
    }
    db.prepare(
      `INSERT INTO attachments (sha256, ext, mime_type, byte_size, source_url, created_at)
       VALUES (?, '.patch', 'text/x-diff', ?, ?, ?)
       ON CONFLICT(sha256) DO NOTHING`
    ).run(sha256, buf.length, String(sourceLabel || 'git-diff'), Date.now());
    return sha256;
  } catch {
    return '';
  }
}

function readArchivedDiffPatch(patchAssetId, assetsDir) {
  const sha = String(patchAssetId || '').trim();
  if (!sha || !/^[a-f0-9]{64}$/i.test(sha) || !assetsDir) return '';
  const filePath = path.join(path.resolve(String(assetsDir)), `${sha}.patch`);
  if (!fs.existsSync(filePath)) return '';
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function persistDiffSnapshotsToLatestExecution(db, taskId, snapshots, assetsDir) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
  const now = Date.now();
  const persisted = snapshots.map((snap) => {
    const patchAssetId = snap.patchAssetId || archiveDiffPatch(db, snap.diff || '', `${taskId}:${snap.relPath || '.'}`, assetsDir);
    return {
      relPath: snap.relPath || '.',
      branchName: snap.branchName || '',
      commits: Array.isArray(snap.commits) ? snap.commits : [],
      diffStat: String(snap.diffStat || ''),
      dirtyFiles: Array.isArray(snap.dirtyFiles) ? snap.dirtyFiles : [],
      patchAssetId,
      truncated: Boolean(snap.truncated),
      source: snap.source || 'archived_snapshot',
      recordedAt: now,
    };
  });

  const latestExec = db
    .prepare('SELECT id, git_stats_json FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
    .get(taskId);
  if (!latestExec) return persisted;

  let existingList = [];
  try {
    const parsed = latestExec.git_stats_json ? JSON.parse(String(latestExec.git_stats_json)) : [];
    if (Array.isArray(parsed)) existingList = parsed;
  } catch {}

  const byRel = new Map(existingList.map((e) => [e?.relPath || '.', e]));
  for (const p of persisted) {
    const prev = byRel.get(p.relPath) || {};
    byRel.set(p.relPath, {
      ...prev,
      ...p,
      commits: p.commits.length > 0 ? p.commits : prev.commits || [],
      diffStat: p.diffStat || prev.diffStat || '',
      patchAssetId: p.patchAssetId || prev.patchAssetId || '',
    });
  }
  const mergedList = [...byRel.values()];
  db.prepare('UPDATE executions SET git_stats_json = ? WHERE id = ?').run(JSON.stringify(mergedList), latestExec.id);
  return mergedList;
}

function enrichGitEvidenceWithPatches(db, taskId, workspacePath, mirrorMap, gitEvidence, assetsDir) {
  if (!Array.isArray(gitEvidence) || gitEvidence.length === 0) return [];
  const now = Date.now();
  return gitEvidence.map((entry) => {
    const diffRes = getRepoDiff(mirrorMap, {
      repoRelPath: entry.relPath,
      taskId,
      workspacePath,
      recordedCommits: entry.commits,
    });
    const patchAssetId = diffRes.diff
      ? archiveDiffPatch(db, diffRes.diff, `${taskId}:${entry.relPath || '.'}`, assetsDir)
      : '';
    return {
      ...entry,
      commits: diffRes.commits?.length ? diffRes.commits : entry.commits || [],
      diffStat: diffRes.diffStat || entry.diffStat || '',
      patchAssetId,
      truncated: Boolean(diffRes.truncated),
      source: diffRes.source || 'live_worktree',
      recordedAt: patchAssetId ? now : undefined,
    };
  });
}

function archiveReportArtifacts(db, rawArtifacts, workspacePath, worktreeMap, assetsDir) {
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return [];
  const resolvedAssetsDir = assetsDir ? path.resolve(String(assetsDir)) : '';
  if (resolvedAssetsDir) {
    try {
      fs.mkdirSync(resolvedAssetsDir, { recursive: true });
    } catch {}
  }

  const upsertAttachment = db.prepare(
    `INSERT INTO attachments (sha256, ext, mime_type, byte_size, source_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(sha256) DO NOTHING`
  );

  const normalized = [];
  for (const item of rawArtifacts.slice(0, 24)) {
    let label = '';
    let rawPath = '';
    let explicitCategory = '';
    let existingAssetId = '';
    let existingMime = '';
    let existingExt = '';
    let existingSize = 0;

    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const sepIdx = trimmed.indexOf('::');
      if (sepIdx > 0 && sepIdx < trimmed.length - 2) {
        label = trimmed.slice(0, sepIdx).trim();
        rawPath = trimmed.slice(sepIdx + 2).trim();
      } else {
        rawPath = trimmed;
      }
    } else if (item && typeof item === 'object') {
      label = String(item.label || item.title || '').trim();
      rawPath = String(item.path || item.filePath || '').trim();
      explicitCategory = String(item.category || item.group || '').trim();
      existingAssetId = String(item.assetId || '').trim();
      existingMime = String(item.mimeType || '').trim();
      existingExt = String(item.ext || '').trim();
      existingSize = Number(item.byteSize || 0);
    } else {
      continue;
    }

    if (!rawPath && !existingAssetId) continue;
    const absPath = rawPath ? resolveArtifactFilePath(rawPath, workspacePath, worktreeMap) : '';
    const displayPath =
      absPath && workspacePath && absPath.startsWith(path.resolve(String(workspacePath)) + path.sep)
        ? path.relative(path.resolve(String(workspacePath)), absPath)
        : rawPath;
    const ext = (existingExt || path.extname(absPath || rawPath)).toLowerCase();
    const mimeType = existingMime || IMAGE_MIME_BY_EXT[ext] || '';
    const finalLabel = label || path.basename(rawPath || existingAssetId);
    const category = mimeType ? inferImageArtifactCategory(finalLabel, displayPath || rawPath, explicitCategory) : '';

    if (mimeType && absPath && fs.existsSync(absPath)) {
      try {
        const stat = fs.statSync(absPath);
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_ARTIFACT_IMAGE_BYTES) {
          const buf = fs.readFileSync(absPath);
          const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
          if (resolvedAssetsDir) {
            const dest = path.join(resolvedAssetsDir, `${sha256}${ext}`);
            if (!fs.existsSync(dest)) {
              fs.writeFileSync(dest, buf);
            }
            upsertAttachment.run(sha256, ext, mimeType, buf.length, displayPath, Date.now());
          }
          normalized.push({
            label: finalLabel,
            path: displayPath,
            resolvedPath: absPath,
            kind: 'image',
            category,
            assetId: resolvedAssetsDir ? sha256 : '',
            ext,
            mimeType,
            byteSize: buf.length,
          });
          continue;
        }
      } catch {}
    }

    if (existingAssetId && mimeType) {
      normalized.push({
        label: finalLabel,
        path: displayPath,
        resolvedPath: absPath,
        kind: 'image',
        category,
        assetId: existingAssetId,
        ext,
        mimeType,
        byteSize: existingSize,
      });
      continue;
    }

    normalized.push({
      label: finalLabel,
      path: displayPath,
      resolvedPath: absPath,
      kind: ext === '.html' || ext === '.htm' ? 'html_report' : 'file',
      exists: Boolean(absPath && fs.existsSync(absPath)),
    });
  }
  return normalized;
}

export function readReportArtifactsPreview(db, input = {}, options = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const workspacePath = input.workspacePath ? path.resolve(String(input.workspacePath)) : '';
  const assetsDir = options.assetsDir ? path.resolve(String(options.assetsDir)) : '';
  const out = {};

  for (const item of items.slice(0, 24)) {
    const key = String(item?.key || item?.assetId || item?.path || '').trim();
    if (!key) continue;

    // 1. 优先从持久化归档 assetsDir 按 SHA-256 安全读取
    const assetId = String(item?.assetId || '').trim();
    if (assetId && /^[a-f0-9]{64}$/i.test(assetId) && assetsDir) {
      const row = db.prepare('SELECT sha256, ext, mime_type, byte_size FROM attachments WHERE sha256 = ?').get(assetId);
      if (row) {
        const assetFile = path.join(assetsDir, `${row.sha256}${row.ext}`);
        if (fs.existsSync(assetFile)) {
          try {
            const buf = fs.readFileSync(assetFile);
            out[key] = {
              ok: true,
              mimeType: row.mime_type,
              byteSize: buf.length,
              dataUrl: `data:${row.mime_type};base64,${buf.toString('base64')}`,
            };
            continue;
          } catch {}
        }
      }
    }

    // 2. 兜底：兼容未归档的旧报告图片路径（限制必须在目标工作区目录内）
    const rawPath = String(item?.resolvedPath || item?.path || '').trim();
    if (rawPath && workspacePath) {
      const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(workspacePath, rawPath);
      const ext = path.extname(candidate).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext];
      if (mimeType && candidate.startsWith(workspacePath + path.sep) && fs.existsSync(candidate)) {
        try {
          const stat = fs.statSync(candidate);
          if (stat.isFile() && stat.size <= MAX_ARTIFACT_IMAGE_BYTES) {
            const buf = fs.readFileSync(candidate);
            out[key] = {
              ok: true,
              mimeType,
              byteSize: buf.length,
              dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
            };
            continue;
          }
        } catch {}
      }
    }

    out[key] = { ok: false, error: '图片文件不存在或未归档' };
  }
  return { previews: out };
}

export function attachArtifactsToLatestReport(db, input = {}, options = {}) {
  const taskId = String(input.taskId || '').trim();
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);

  const mirrorMap = row.worktree_map_json ? JSON.parse(String(row.worktree_map_json)) : null;
  const archived = archiveReportArtifacts(db, input.artifacts || [], row.workspace_path, mirrorMap, options.assetsDir);
  const now = Date.now();

  return withTransaction(db, () => {
    const latestExec = db
      .prepare('SELECT id, report_json FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(taskId);

    if (latestExec) {
      const prevReport = latestExec.report_json ? JSON.parse(String(latestExec.report_json)) : {};
      const nextReport = {
        summary: prevReport.summary || input.summary || row.title,
        files: Array.isArray(prevReport.files) ? prevReport.files : [],
        verification: input.verification ? String(input.verification) : prevReport.verification || '已完成 UI 自动校验',
        artifacts: archived,
        risks: prevReport.risks || '无已知剩余风险',
        lessonsLearned: prevReport.lessonsLearned || '',
        specUpdated: Boolean(prevReport.specUpdated),
      };
      db.prepare('UPDATE executions SET report_json = ? WHERE id = ?').run(JSON.stringify(nextReport), latestExec.id);
    } else {
      const nextReport = {
        summary: input.summary || row.title,
        files: Array.isArray(input.files) ? input.files.map(String) : [],
        verification: input.verification ? String(input.verification) : '已完成 UI 自动校验',
        artifacts: archived,
        risks: input.risks || '无已知剩余风险',
        lessonsLearned: input.lessonsLearned || '',
        specUpdated: Boolean(input.specUpdated),
      };
      db.prepare(
        `INSERT INTO executions (id, task_id, conversation_id, agent_role, model_name, state, report_json, git_stats_json, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, 'succeeded', ?, NULL, ?, ?)`
      ).run(
        makeShortId('ex'),
        taskId,
        row.active_conversation_id || 'ui-verify',
        resolveTargetAgentName(row),
        row.model_name || '',
        JSON.stringify(nextReport),
        now,
        now
      );
    }
    db.prepare('UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ?').run(now, taskId);
    return { taskId, archivedCount: archived.length, artifacts: archived };
  });
}

export { DEFAULT_DISPATCH_PROMPT_TEMPLATES, DISPATCH_PROMPT_PLACEHOLDERS, renderDispatchPromptTemplate };

export function buildTaskDispatchPrompt(row, extraContext = '', options = {}) {
  const taskId = row.id;
  const ws = row.workspace_path || row.workspacePath || '';
  const title = row.title || '';
  const specPath = row.spec_path ?? row.specPath;
  const tags = parseTagsJson(row.tags_json ?? row.tags);
  const explicitModel = canonicalizeModelId(row.model_name ?? row.modelName ?? '');
  const effort = normalizeEffortValue(row.reasoning_effort ?? row.reasoningEffort ?? 'auto');
  const effortText = effort !== 'auto' ? EFFORT_OPTION_LABELS[effort] || effort : '';
  const specHint = specPath ? `（关联项目规范：${specPath}）` : '';
  const specLine = specPath ? `\n规范：${specPath}` : '';
  const uiBlock = isUiTaggedTask(tags)
    ? `\n${buildUiVerificationGuidance(specPath, options.uiVerificationPrompt || '')}`
    : '';
  const cleanExtra = String(extraContext || '').trim();
  const extraBlock = cleanExtra ? `\n${cleanExtra}` : '';
  const extraLine = cleanExtra ? `\n补充：${cleanExtra}` : '';
  const claimCall = `taskboard_claim({ taskId: ${JSON.stringify(taskId)}, workspacePath: ${JSON.stringify(ws)} })`;
  const modelPart = explicitModel ? formatModelLabel(explicitModel) : '自动模型';
  const modelLabel = effortText ? `${modelPart} · 思考强度 ${effortText}` : modelPart;
  const strictApplies = Boolean(options.strictAcceptance);
  const submitHint = strictApplies
    ? '严格验收项目，请通过 itemEvidence 逐项提交门禁与断言证据'
    : '普通任务可传 checkAll: true 一次性勾选已验证清单';

  const needsPlan = row.track === 'slow' && !Number(row.plan_approved);
  const executionMode = VALID_DISPATCH_EXECUTION_MODES.has(options.executionMode)
    ? options.executionMode
    : 'direct';
  const useSubagent = !needsPlan && executionMode === 'subagent_on_reuse' && Boolean(options.isReusingSession);
  const subagentName = useSubagent ? 'task-worker' : resolveTargetAgentName(row);

  let template = '';
  if (needsPlan) {
    template = String(options.dispatchPromptPlan || '').trim() || DEFAULT_DISPATCH_PROMPT_TEMPLATES.plan;
  } else if (useSubagent) {
    template = String(options.dispatchPromptSubagent || '').trim() || DEFAULT_DISPATCH_PROMPT_TEMPLATES.subagent;
  } else {
    template = String(options.dispatchPromptFast || '').trim() || DEFAULT_DISPATCH_PROMPT_TEMPLATES.fast;
  }

  return renderDispatchPromptTemplate(template, {
    taskId,
    title,
    workspacePath: ws,
    specPath: specPath || '',
    specHint,
    specLine,
    claimCall,
    modelLabel,
    submitHint,
    subagentName,
    extraContext: extraBlock,
    extraLine,
    uiBlock,
  });
}

function normalizeChecklist(rawList) {
  if (!Array.isArray(rawList)) return [];
  if (rawList.length > 30) {
    throw new BoardError('INVALID_INPUT', '验收清单最多支持 30 项。');
  }
  return rawList
    .map((item, idx) => {
      if (typeof item === 'string') {
        const text = item.trim();
        if (!text) return null;
        return { id: `chk-${idx + 1}`, text, checked: false };
      }
      if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()) {
        return {
          id: item.id ? String(item.id) : `chk-${idx + 1}`,
          text: item.text.trim(),
          checked: Boolean(item.checked),
          evidence: item.evidence ? String(item.evidence) : undefined,
          checkedBy: item.checkedBy,
          checkedAt: item.checkedAt,
        };
      }
      return null;
    })
    .filter(Boolean);
}

function hasActiveWorktreeMap(rawWorktreeMap) {
  if (!rawWorktreeMap) return false;
  try {
    const parsed = typeof rawWorktreeMap === 'string' ? JSON.parse(rawWorktreeMap) : rawWorktreeMap;
    return Boolean(
      parsed &&
        (parsed.mode === 'single' || parsed.mode === 'mirror') &&
        Array.isArray(parsed.repos) &&
        parsed.repos.length > 0
    );
  } catch {
    return false;
  }
}

function sanitizeBranchPrefixValue(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

function emptyScenarioRule() {
  return {
    isolationMode: '',
    track: '',
    branchPrefix: '',
    modelName: '',
    modelTier: '',
    reasoningEffort: '',
  };
}

function sanitizeScenarioRule(raw = {}, prev = {}) {
  const base = { ...emptyScenarioRule(), ...(prev && typeof prev === 'object' ? prev : {}) };
  const src = raw && typeof raw === 'object' ? raw : {};
  const next = { ...base };

  if ('isolationMode' in src) {
    const v = String(src.isolationMode || '').trim();
    next.isolationMode = VALID_ISOLATION.has(v) ? v : '';
  }
  if ('track' in src) {
    const v = String(src.track || '').trim();
    next.track = VALID_TRACKS.has(v) ? v : '';
  }
  if ('branchPrefix' in src) {
    next.branchPrefix = sanitizeBranchPrefixValue(src.branchPrefix);
  }
  if ('modelSelect' in src || 'modelName' in src || 'reasoningEffort' in src) {
    const rawM =
      'modelSelect' in src
        ? String(src.modelSelect ?? '').trim()
        : 'modelName' in src
          ? String(src.modelName ?? '').trim()
          : next.modelName;
    const rawEff = 'reasoningEffort' in src ? String(src.reasoningEffort ?? '').trim() : next.reasoningEffort;
    if (!rawM || rawM === 'inherit' || rawM === 'auto') {
      next.modelName = '';
      next.modelTier = '';
      next.reasoningEffort = rawEff && rawEff !== 'auto' ? normalizeEffortValue(rawEff) : '';
    } else {
      const norm = normalizeModelSelection(rawM, undefined, '', 'inherit', rawEff || 'auto', 'auto');
      next.modelName = norm.modelName;
      next.modelTier = norm.modelName ? norm.modelTier : '';
      next.reasoningEffort = norm.reasoningEffort && norm.reasoningEffort !== 'auto' ? norm.reasoningEffort : '';
    }
  }
  return next;
}

function sanitizeScenariosBlock(raw = {}, prev = {}) {
  const p = prev && typeof prev === 'object' ? prev : {};
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    bugfix: sanitizeScenarioRule(s.bugfix, p.bugfix),
    feature: sanitizeScenarioRule(s.feature, p.feature),
  };
}

function normalizeProjectPrefKey(workspacePath) {
  const norm = normalizeWorkspaceUri(String(workspacePath || '').trim());
  if (norm) return norm;
  const raw = String(workspacePath || '').trim();
  return raw && path.isAbsolute(raw) ? path.resolve(raw) : '';
}

function sanitizeProjectOverride(patch = {}, prev = {}) {
  const cur = prev && typeof prev === 'object' ? prev : {};
  const next = {
    defaultModelName: String(cur.defaultModelName || ''),
    defaultModelTier: String(cur.defaultModelTier || ''),
    defaultReasoningEffort: String(cur.defaultReasoningEffort || ''),
    defaultTrack: VALID_TRACKS.has(cur.defaultTrack) ? cur.defaultTrack : '',
    defaultIsolation: VALID_ISOLATION.has(cur.defaultIsolation) ? cur.defaultIsolation : '',
    branchPreset: VALID_BRANCH_PRESETS.has(cur.branchPreset) ? cur.branchPreset : '',
    branchPrefix: sanitizeBranchPrefixValue(cur.branchPrefix),
    allowAgentMergeWorktree:
      typeof cur.allowAgentMergeWorktree === 'boolean' ? cur.allowAgentMergeWorktree : null,
    defaultDispatchTarget: VALID_DISPATCH_TARGETS.has(cur.defaultDispatchTarget) ? cur.defaultDispatchTarget : '',
    defaultConversationId: String(cur.defaultConversationId || '').trim(),
    projectSessionStrategy: VALID_PROJECT_SESSION_STRATEGIES.has(cur.projectSessionStrategy)
      ? cur.projectSessionStrategy
      : '',
    projectGlobalFallback: VALID_PROJECT_GLOBAL_FALLBACKS.has(cur.projectGlobalFallback)
      ? cur.projectGlobalFallback
      : '',
    dispatchExecutionMode: VALID_DISPATCH_EXECUTION_MODES.has(cur.dispatchExecutionMode)
      ? cur.dispatchExecutionMode
      : '',
    agentCompletePolicy: VALID_AGENT_COMPLETE_POLICIES.has(cur.agentCompletePolicy)
      ? cur.agentCompletePolicy
      : '',
    enableAutoCodeReview:
      typeof cur.enableAutoCodeReview === 'boolean' ? cur.enableAutoCodeReview : null,
    autoCodeReviewMode: VALID_AUTO_CODE_REVIEW_MODES.has(cur.autoCodeReviewMode)
      ? cur.autoCodeReviewMode
      : '',
    scenarios: sanitizeScenariosBlock({}, cur.scenarios),
  };

  const p = patch && typeof patch === 'object' ? patch : {};
  if ('defaultModelSelect' in p || 'defaultModelName' in p || 'defaultReasoningEffort' in p) {
    const rawM =
      'defaultModelSelect' in p
        ? String(p.defaultModelSelect ?? '').trim()
        : 'defaultModelName' in p
          ? String(p.defaultModelName ?? '').trim()
          : next.defaultModelName;
    const rawEff =
      'defaultReasoningEffort' in p ? String(p.defaultReasoningEffort ?? '').trim() : next.defaultReasoningEffort;
    if (!rawM || rawM === 'inherit') {
      next.defaultModelName = '';
      next.defaultModelTier = '';
      next.defaultReasoningEffort =
        rawEff && rawEff !== 'inherit' ? normalizeEffortValue(rawEff) : '';
    } else if (rawM === 'auto') {
      next.defaultModelName = 'auto';
      next.defaultModelTier = 'inherit';
      next.defaultReasoningEffort =
        rawEff && rawEff !== 'inherit' ? normalizeEffortValue(rawEff) : 'auto';
    } else {
      const norm = normalizeModelSelection(rawM, undefined, '', 'inherit', rawEff || 'auto', 'auto');
      next.defaultModelName = norm.modelName;
      next.defaultModelTier = norm.modelTier;
      next.defaultReasoningEffort =
        rawEff === '' || rawEff === 'inherit' ? '' : norm.reasoningEffort;
    }
  }
  if ('defaultTrack' in p) {
    const v = String(p.defaultTrack || '').trim();
    next.defaultTrack = VALID_TRACKS.has(v) ? v : '';
  }
  if ('defaultIsolation' in p) {
    const v = String(p.defaultIsolation || '').trim();
    next.defaultIsolation = VALID_ISOLATION.has(v) ? v : '';
  }
  if ('branchPreset' in p) {
    const v = String(p.branchPreset || '').trim();
    next.branchPreset = VALID_BRANCH_PRESETS.has(v) ? v : '';
  }
  if ('branchPrefix' in p) {
    next.branchPrefix = sanitizeBranchPrefixValue(p.branchPrefix);
  }
  if ('allowAgentMergeWorktree' in p) {
    const v = p.allowAgentMergeWorktree;
    next.allowAgentMergeWorktree =
      v === true || v === 'true' ? true : v === false || v === 'false' ? false : null;
  }
  if ('defaultDispatchTarget' in p) {
    const v = String(p.defaultDispatchTarget || '').trim();
    next.defaultDispatchTarget = VALID_DISPATCH_TARGETS.has(v) ? v : '';
  }
  if ('defaultConversationId' in p) {
    const v = String(p.defaultConversationId || '').trim();
    next.defaultConversationId = v && !isSentinelDispatchTarget(v) ? v : '';
  }
  if ('projectSessionStrategy' in p) {
    const v = String(p.projectSessionStrategy || '').trim();
    next.projectSessionStrategy = VALID_PROJECT_SESSION_STRATEGIES.has(v) ? v : '';
  }
  if ('projectGlobalFallback' in p) {
    const v = String(p.projectGlobalFallback || '').trim();
    next.projectGlobalFallback = VALID_PROJECT_GLOBAL_FALLBACKS.has(v) ? v : '';
  }
  if ('dispatchExecutionMode' in p) {
    const v = String(p.dispatchExecutionMode || '').trim();
    next.dispatchExecutionMode = VALID_DISPATCH_EXECUTION_MODES.has(v) ? v : '';
  }
  if ('agentCompletePolicy' in p) {
    const v = String(p.agentCompletePolicy || '').trim();
    next.agentCompletePolicy = VALID_AGENT_COMPLETE_POLICIES.has(v) ? v : '';
  }
  if ('enableAutoCodeReview' in p) {
    const v = p.enableAutoCodeReview;
    next.enableAutoCodeReview =
      v === true || v === 'true' ? true : v === false || v === 'false' ? false : null;
  }
  if ('autoCodeReviewMode' in p) {
    const v = String(p.autoCodeReviewMode || '').trim();
    next.autoCodeReviewMode = VALID_AUTO_CODE_REVIEW_MODES.has(v) ? v : '';
  }
  if ('scenarios' in p && p.scenarios && typeof p.scenarios === 'object') {
    next.scenarios = sanitizeScenariosBlock(p.scenarios, next.scenarios);
  }
  return next;
}

function isScenarioRuleEmpty(rule) {
  if (!rule || typeof rule !== 'object') return true;
  return !(
    rule.isolationMode ||
    rule.track ||
    rule.branchPrefix ||
    rule.modelName ||
    rule.reasoningEffort
  );
}

function isProjectOverrideEmpty(ov) {
  if (!ov || typeof ov !== 'object') return true;
  return (
    !ov.defaultModelName &&
    !ov.defaultReasoningEffort &&
    !ov.defaultTrack &&
    !ov.defaultIsolation &&
    !ov.branchPreset &&
    !ov.branchPrefix &&
    ov.allowAgentMergeWorktree === null &&
    !ov.defaultDispatchTarget &&
    !ov.defaultConversationId &&
    !ov.projectSessionStrategy &&
    !ov.projectGlobalFallback &&
    !ov.dispatchExecutionMode &&
    !ov.agentCompletePolicy &&
    ov.enableAutoCodeReview === null &&
    !ov.autoCodeReviewMode &&
    isScenarioRuleEmpty(ov.scenarios?.bugfix) &&
    isScenarioRuleEmpty(ov.scenarios?.feature)
  );
}

export function getProjectPreferencesMap(db) {
  try {
    const row = db.prepare("SELECT value_json FROM board_settings WHERE key = 'project_preferences'").get();
    if (!row?.value_json) return {};
    const parsed = JSON.parse(String(row.value_json));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [ws, val] of Object.entries(parsed)) {
      const key = normalizeProjectPrefKey(ws);
      if (!key) continue;
      const clean = sanitizeProjectOverride(val, {});
      if (!isProjectOverrideEmpty(clean)) out[key] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveProjectPreferences(db, workspacePath, patch = {}) {
  const key = normalizeProjectPrefKey(workspacePath);
  if (!key) throw new BoardError('INVALID_WORKSPACE', '请指定有效的项目目录。');
  const map = getProjectPreferencesMap(db);
  const next = sanitizeProjectOverride(patch, map[key] || {});
  if (isProjectOverrideEmpty(next)) {
    delete map[key];
  } else {
    map[key] = next;
  }
  db.prepare(
    `INSERT INTO board_settings (key, value_json, updated_at)
     VALUES ('project_preferences', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(map), Date.now());
  return map;
}

export function resetProjectPreferences(db, workspacePath) {
  const key = normalizeProjectPrefKey(workspacePath);
  if (!key) throw new BoardError('INVALID_WORKSPACE', '请指定有效的项目目录。');
  const map = getProjectPreferencesMap(db);
  delete map[key];
  db.prepare(
    `INSERT INTO board_settings (key, value_json, updated_at)
     VALUES ('project_preferences', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(map), Date.now());
  return map;
}

export function inferTaskScenario({ scenario = '', tags = [], templateId = '', externalSourceId = '' } = {}) {
  const exp = String(scenario || '').trim().toLowerCase();
  if (exp === 'bugfix' || exp === 'feature') return exp;
  if (String(externalSourceId || '').trim()) return 'bugfix';
  const tpl = String(templateId || '').trim().toLowerCase();
  if (/(bug|fix|hotfix|defect)/.test(tpl)) return 'bugfix';
  const tagList = Array.isArray(tags) ? tags : parseTagsJson(tags);
  for (const t of tagList) {
    const k = String(t || '').trim().toLowerCase();
    if (
      k === '缺陷修复' ||
      k === '外部 bug' ||
      k === 'bug' ||
      k === 'bugfix' ||
      k === 'hotfix' ||
      k.includes('缺陷') ||
      k.includes('bug')
    ) {
      return 'bugfix';
    }
  }
  return 'feature';
}

export function resolveEffectiveProjectSettings(db, workspacePath, scenarioHint = '') {
  const globalPrefs = getPreferences(db);
  const key = normalizeProjectPrefKey(workspacePath);
  const projMap = getProjectPreferencesMap(db);
  const localOv = (key && projMap[key]) || {};
  const projectConfig = workspacePath ? loadProjectConfig(String(workspacePath)) : { exists: false };

  const scenarioKey = scenarioHint === 'bugfix' || scenarioHint === 'feature' ? scenarioHint : '';
  const globalSc = scenarioKey ? globalPrefs.scenarios?.[scenarioKey] || {} : {};
  const projSc = scenarioKey ? localOv.scenarios?.[scenarioKey] || {} : {};

  const effModelName =
    projSc.modelName ||
    globalSc.modelName ||
    (localOv.defaultModelName === 'auto' ? '' : localOv.defaultModelName) ||
    (localOv.defaultModelName === 'auto' ? '' : globalPrefs.defaultModelName) ||
    '';
  const effModelTier =
    projSc.modelTier ||
    globalSc.modelTier ||
    (localOv.defaultModelName ? localOv.defaultModelTier : '') ||
    globalPrefs.defaultModelTier ||
    'inherit';
  const effEffort =
    projSc.reasoningEffort ||
    globalSc.reasoningEffort ||
    localOv.defaultReasoningEffort ||
    globalPrefs.defaultReasoningEffort ||
    'auto';

  const basePreset = localOv.branchPreset || globalPrefs.branchPreset || 'task/slug-id';
  const basePrefix = localOv.branchPrefix || globalPrefs.branchPrefix || 'feat';
  const scenarioPrefix = projSc.branchPrefix || globalSc.branchPrefix || '';
  const effBranchPrefix = scenarioPrefix || basePrefix;
  const effBranchPreset = scenarioPrefix
    ? basePreset.endsWith('/id')
      ? 'prefix/id'
      : 'prefix/slug-id'
    : basePreset;

  return {
    scenario: scenarioKey,
    defaultModelName: effModelName,
    defaultModelTier: effModelTier,
    defaultReasoningEffort: effEffort,
    defaultTrack:
      projSc.track ||
      globalSc.track ||
      localOv.defaultTrack ||
      projectConfig.defaultTrack ||
      globalPrefs.defaultTrack ||
      'fast',
    defaultIsolation:
      projSc.isolationMode ||
      globalSc.isolationMode ||
      localOv.defaultIsolation ||
      projectConfig.defaultIsolation ||
      globalPrefs.defaultIsolation ||
      'worktree',
    branchPreset: effBranchPreset,
    branchPrefix: effBranchPrefix,
    allowAgentMergeWorktree:
      projectConfig.parseError
        ? false
        : localOv.allowAgentMergeWorktree !== null && localOv.allowAgentMergeWorktree !== undefined
          ? localOv.allowAgentMergeWorktree
          : projectConfig.exists && typeof projectConfig.allowAgentMergeWorktree === 'boolean'
            ? projectConfig.allowAgentMergeWorktree
            : Boolean(globalPrefs.allowAgentMergeWorktree),
    defaultDispatchTarget:
      localOv.defaultDispatchTarget ||
      projectConfig.defaultDispatchTarget ||
      globalPrefs.defaultDispatchTarget ||
      'project',
    defaultConversationId:
      localOv.defaultConversationId || projectConfig.defaultConversationId || '',
    projectSessionStrategy:
      localOv.projectSessionStrategy || globalPrefs.projectSessionStrategy || 'new',
    projectGlobalFallback:
      localOv.projectGlobalFallback || globalPrefs.projectGlobalFallback || 'ask',
    dispatchExecutionMode:
      localOv.dispatchExecutionMode || globalPrefs.dispatchExecutionMode || 'direct',
    agentCompletePolicy:
      projectConfig.parseError
        ? 'ui_only'
        : localOv.agentCompletePolicy ||
          (projectConfig.exists && projectConfig.agentCompletePolicy) ||
          globalPrefs.agentCompletePolicy ||
          'chat_confirmed',
    enableAutoCodeReview:
      localOv.enableAutoCodeReview !== null && localOv.enableAutoCodeReview !== undefined
        ? localOv.enableAutoCodeReview
        : Boolean(globalPrefs.enableAutoCodeReview),
    autoCodeReviewMode:
      localOv.autoCodeReviewMode || globalPrefs.autoCodeReviewMode || 'same_session_subagent',
    hasScenarioIsolationOverride: Boolean(projSc.isolationMode || globalSc.isolationMode),
    hasScenarioTrackOverride: Boolean(projSc.track || globalSc.track),
    hasScenarioModelOverride: Boolean(projSc.modelName || globalSc.modelName),
  };
}

export function getPreferences(db) {
  try {
    const row = db.prepare("SELECT value_json FROM board_settings WHERE key = 'preferences'").get();
    if (row?.value_json) {
      const parsed = JSON.parse(String(row.value_json));
      return {
        ...DEFAULT_PREFERENCES,
        ...parsed,
        scenarios: sanitizeScenariosBlock(parsed?.scenarios, DEFAULT_PREFERENCES.scenarios),
      };
    }
  } catch {}
  return {
    ...DEFAULT_PREFERENCES,
    scenarios: sanitizeScenariosBlock({}, DEFAULT_PREFERENCES.scenarios),
  };
}

export function savePreferences(db, patch = {}) {
  const current = getPreferences(db);
  const nextPatch = { ...patch };
  delete nextPatch.action;
  delete nextPatch.payload;
  if (nextPatch.defaultModelSelect !== undefined || nextPatch.defaultReasoningEffort !== undefined) {
    const norm = normalizeModelSelection(
      nextPatch.defaultModelSelect !== undefined ? nextPatch.defaultModelSelect : current.defaultModelName || 'auto',
      nextPatch.defaultModelSelect !== undefined ? undefined : nextPatch.defaultModelTier,
      current.defaultModelName,
      current.defaultModelTier,
      nextPatch.defaultReasoningEffort !== undefined ? nextPatch.defaultReasoningEffort : current.defaultReasoningEffort,
      current.defaultReasoningEffort
    );
    nextPatch.defaultModelName = norm.modelName;
    nextPatch.defaultModelTier = norm.modelTier;
    nextPatch.defaultReasoningEffort = norm.reasoningEffort;
    delete nextPatch.defaultModelSelect;
  }
  const merged = { ...current, ...nextPatch };
  delete merged.action;
  delete merged.payload;
  merged.doneColumnLimit = Math.min(Math.max(Number(merged.doneColumnLimit) || 50, 10), 500);
  if (!VALID_AGENT_COMPLETE_POLICIES.has(merged.agentCompletePolicy)) {
    merged.agentCompletePolicy = VALID_AGENT_COMPLETE_POLICIES.has(current.agentCompletePolicy)
      ? current.agentCompletePolicy
      : DEFAULT_PREFERENCES.agentCompletePolicy;
  }
  if (!VALID_DISPATCH_TARGETS.has(merged.defaultDispatchTarget)) {
    merged.defaultDispatchTarget = VALID_DISPATCH_TARGETS.has(current.defaultDispatchTarget)
      ? current.defaultDispatchTarget
      : DEFAULT_PREFERENCES.defaultDispatchTarget;
  }
  if (!VALID_PROJECT_GLOBAL_FALLBACKS.has(merged.projectGlobalFallback)) {
    merged.projectGlobalFallback = VALID_PROJECT_GLOBAL_FALLBACKS.has(current.projectGlobalFallback)
      ? current.projectGlobalFallback
      : DEFAULT_PREFERENCES.projectGlobalFallback;
  }
  if (!VALID_PROJECT_SESSION_STRATEGIES.has(merged.projectSessionStrategy)) {
    merged.projectSessionStrategy = VALID_PROJECT_SESSION_STRATEGIES.has(current.projectSessionStrategy)
      ? current.projectSessionStrategy
      : DEFAULT_PREFERENCES.projectSessionStrategy;
  }
  if (!VALID_DISPATCH_EXECUTION_MODES.has(merged.dispatchExecutionMode)) {
    merged.dispatchExecutionMode = VALID_DISPATCH_EXECUTION_MODES.has(current.dispatchExecutionMode)
      ? current.dispatchExecutionMode
      : DEFAULT_PREFERENCES.dispatchExecutionMode;
  }
  merged.dispatchPromptFast = String(merged.dispatchPromptFast ?? '').trim().slice(0, 8000);
  merged.dispatchPromptPlan = String(merged.dispatchPromptPlan ?? '').trim().slice(0, 8000);
  merged.dispatchPromptSubagent = String(merged.dispatchPromptSubagent ?? '').trim().slice(0, 8000);
  merged.dispatchPromptTriage = String(merged.dispatchPromptTriage ?? '').trim().slice(0, 8000);
  merged.dispatchPromptCodeReview = String(merged.dispatchPromptCodeReview ?? '').trim().slice(0, 8000);
  merged.allowAgentMergeWorktree = Boolean(merged.allowAgentMergeWorktree);
  merged.expandUiArtifactsByDefault = Boolean(merged.expandUiArtifactsByDefault);
  merged.showModelOnCards = merged.showModelOnCards !== false;
  if (!VALID_LAYOUTS.has(merged.defaultLayout)) {
    merged.defaultLayout = VALID_LAYOUTS.has(current.defaultLayout)
      ? current.defaultLayout
      : DEFAULT_PREFERENCES.defaultLayout;
  }
  if (!VALID_SORT_MODES.has(merged.sortBy)) {
    merged.sortBy = VALID_SORT_MODES.has(current.sortBy)
      ? current.sortBy
      : DEFAULT_PREFERENCES.sortBy;
  }
  if (!VALID_BRANCH_PRESETS.has(merged.branchPreset)) {
    merged.branchPreset = VALID_BRANCH_PRESETS.has(current.branchPreset)
      ? current.branchPreset
      : DEFAULT_PREFERENCES.branchPreset;
  }
  const rawBranchPrefix = String(merged.branchPrefix ?? current.branchPrefix ?? 'feat')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  merged.branchPrefix = rawBranchPrefix || DEFAULT_PREFERENCES.branchPrefix;
  merged.uiVerificationPrompt = String(merged.uiVerificationPrompt ?? '').trim();
  merged.enableAutoCodeReview = Boolean(merged.enableAutoCodeReview);
  if (!VALID_AUTO_CODE_REVIEW_MODES.has(merged.autoCodeReviewMode)) {
    merged.autoCodeReviewMode = VALID_AUTO_CODE_REVIEW_MODES.has(current.autoCodeReviewMode)
      ? current.autoCodeReviewMode
      : DEFAULT_PREFERENCES.autoCodeReviewMode;
  }
  merged.autoCheckUpdates = merged.autoCheckUpdates !== false;
  merged.scenarios = sanitizeScenariosBlock(nextPatch.scenarios ?? merged.scenarios, current.scenarios);
  delete merged.tapdAutoSyncMinutes;
  delete merged.tapdAutoTriage;
  delete merged.tapdMappings;
  db.prepare(
    `INSERT INTO board_settings (key, value_json, updated_at)
     VALUES ('preferences', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(merged), Date.now());
  return merged;
}

export function pinWorkspace(db, wsPath) {
  const trimmed = String(wsPath || '').trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    throw new BoardError('INVALID_WORKSPACE', '请输入项目目录的完整绝对路径。');
  }
  const resolved = path.resolve(trimmed);
  const row = db.prepare("SELECT value_json FROM board_settings WHERE key = 'pinnedWorkspaces'").get();
  const list = row?.value_json ? JSON.parse(String(row.value_json)) : [];
  if (!list.includes(resolved)) {
    list.push(resolved);
    db.prepare(
      `INSERT INTO board_settings (key, value_json, updated_at)
       VALUES ('pinnedWorkspaces', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(JSON.stringify(list), Date.now());
  }
  return discoverProjectsAndSessions(db);
}

export function checkDependenciesMet(db, taskId, prefsOverride = null) {
  const prefs = prefsOverride || getPreferences(db);
  const rows = db
    .prepare(
      `SELECT t.id, t.title, t.status, t.track, t.plan_approved
       FROM task_dependencies d
       JOIN tasks t ON t.id = d.depends_on_id
       WHERE d.task_id = ?`
    )
    .all(taskId);

  const allDeps = rows.map((r) => ({ id: String(r.id), title: String(r.title), status: String(r.status) }));
  if (!prefs.enableDependencies) {
    return { met: true, blockers: [], allDeps };
  }

  const blockers = rows
    .filter(
      (r) =>
        r.status !== 'done' &&
        !(r.status === 'review' && !(r.track === 'slow' && !Number(r.plan_approved)))
    )
    .map((r) => ({ id: String(r.id), title: String(r.title), status: String(r.status) }));
  return { met: blockers.length === 0, blockers, allDeps };
}

const CODE_FILE_EXT_RE =
  /\.(?:m?js|cjs|jsx|m?ts|tsx|vue|svelte|html?|css|scss|less|py|go|rs|java|kt|kts|swift|dart|rb|php|c|cc|cpp|h|hpp|cs|sql|sh|ya?ml|toml|json|md)$/i;
const GENERIC_DIR_SEGMENTS = new Set([
  'src',
  'lib',
  'app',
  'apps',
  'packages',
  'services',
  'scripts',
  'components',
  'pages',
  'views',
  'modules',
  'features',
  'routes',
  'controllers',
  'models',
  'utils',
  'helpers',
  'common',
  'shared',
  'internal',
  'pkg',
  'cmd',
  'test',
  'tests',
  '__tests__',
  'docs',
  'specs',
  'spec',
]);
const GENERIC_FILE_STEMS = new Set([
  'index',
  'main',
  'app',
  'mod',
  'init',
  'types',
  'utils',
  'helpers',
  'constants',
  'config',
  'agents',
  'readme',
]);

export function extractCodeAnchors(text = '', explicitFiles = []) {
  const seen = new Set();
  const out = [];
  const pushClean = (raw, allowAgentsMd = false) => {
    const clean = String(raw || '')
      .trim()
      .replace(/^[`'"(\[<]+|[`'".,;:)\]>]+$/g, '')
      .replace(/^\.?\/+/g, '')
      .replace(/\\/g, '/');
    if (!clean || clean.includes('://') || clean.startsWith('..')) return;
    if (!CODE_FILE_EXT_RE.test(clean)) return;
    if (!allowAgentsMd && clean.toLowerCase() === 'agents.md') return;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  if (Array.isArray(explicitFiles)) {
    for (const f of explicitFiles) {
      pushClean(f, true);
      if (out.length >= 8) return out;
    }
  }

  const src = String(text || '');
  if (src) {
    const tokenRe = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|\b[A-Za-z0-9_-]{2,40}\.(?:mjs|cjs|jsx|tsx|ts|js|vue|svelte|html|css|scss|py|go|rs|kt|swift|dart|java|sql)\b/g;
    let m;
    while ((m = tokenRe.exec(src)) !== null) {
      pushClean(m[0], false);
      if (out.length >= 8) break;
    }
  }
  return out;
}

function inferModuleFromAnchors(title = '', files = []) {
  const bracket = String(title || '').trim().match(/^[\[【]([A-Za-z0-9_.-]{2,18})[\]】]/);
  if (bracket) {
    return normalizeModuleName(bracket[1]);
  }
  for (const fp of files) {
    const parts = String(fp).split('/').filter(Boolean);
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i].toLowerCase();
      if (!GENERIC_DIR_SEGMENTS.has(seg) && /^[a-z0-9][a-z0-9_-]{1,18}$/i.test(seg)) {
        return normalizeModuleName(seg);
      }
    }
    const base = parts[parts.length - 1] || '';
    const stem = base.replace(/\.[^.]+$/, '').replace(/\.(?:test|spec)$/i, '').toLowerCase();
    if (stem && !GENERIC_FILE_STEMS.has(stem) && /^[a-z0-9][a-z0-9_-]{1,18}$/i.test(stem)) {
      return normalizeModuleName(stem);
    }
  }
  return '';
}

function inferTagsFromContext(title = '', description = '', files = []) {
  const inferred = [];
  const add = (t) => {
    if (!inferred.includes(t) && inferred.length < 3) inferred.push(t);
  };
  const joinedFiles = files.join(' ').toLowerCase();
  const hay = `${title} ${description}`.toLowerCase();

  if (
    /\.(?:tsx|jsx|vue|svelte|css|scss|less)\b/.test(joinedFiles) ||
    /(?:^|\/|\b)(?:app\.html|ui|views|pages|components)(?:\/|\b)/.test(joinedFiles) ||
    /(界面|弹窗|样式|布局|看板|卡片|按钮|主题|暗色|交互|前端|\bui\b)/.test(hay)
  ) {
    add('UI');
  }
  if (/(修复|报错|异常|崩溃|卡死|竞态|闪退|泄露|漏掉|\bfix\b|\bbug\b|\bcrash\b)/.test(hay)) {
    add('缺陷修复');
  }
  if (
    /(?:\.(?:test|spec)\.|(?:^|\/)tests?\/)/.test(joinedFiles) ||
    /(单元测试|回归测试|测试用例|\be2e\b)/.test(hay)
  ) {
    add('测试/验收');
  }
  if (
    files.length > 0 &&
    files.every((f) => /\.(?:md|mdx)$/i.test(f)) &&
    !inferred.length
  ) {
    add('文档/规范');
  }
  return inferred;
}

function extractBriefExcerpt(rawText = '', maxLen = 76) {
  const lines = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  let inFence = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^>\s*涉及文件[:：]/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^>\s*/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^(?:涉及文件\s*\/\s*入口|核心功能与交互变化|验证命令\s*\/\s*断言|现象与复现路径|可疑文件\s*\/\s*触发点|回归验证方式|目标模块\s*\/\s*文件|不可改变的外部契约|回归测试命令|目标组件\s*\/\s*样式文件|视觉与交互调整点|待排查现象\s*\/\s*线索)[:：]\s*$/, '')
      .trim();
    if (!cleaned || cleaned === '-' || cleaned.startsWith('（在此')) continue;
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
  }
  return '';
}

function summarizeGitStats(rawGitStatsJson, reportFiles = []) {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  let commitsCount = 0;
  if (rawGitStatsJson) {
    try {
      const repos = typeof rawGitStatsJson === 'string' ? JSON.parse(rawGitStatsJson) : rawGitStatsJson;
      if (Array.isArray(repos)) {
        for (const r of repos) {
          if (Array.isArray(r?.commits)) commitsCount += r.commits.length;
          const stat = String(r?.diffStat || '');
          const m = stat.match(/(\d+)\s+files?\s+changed(?:,\s*(\d+)\s+insertions?\(\+\))?(?:,\s*(\d+)\s+deletions?\(-\))?/i);
          if (m) {
            filesChanged += Number(m[1] || 0);
            insertions += Number(m[2] || 0);
            deletions += Number(m[3] || 0);
          } else if (Array.isArray(r?.dirtyFiles) && r.dirtyFiles.length > 0) {
            filesChanged += r.dirtyFiles.length;
          }
        }
      }
    } catch {}
  }
  if (filesChanged === 0 && Array.isArray(reportFiles) && reportFiles.length > 0) {
    filesChanged = reportFiles.length;
  }
  if (filesChanged === 0 && insertions === 0 && deletions === 0 && commitsCount === 0) {
    return null;
  }
  return { filesChanged, insertions, deletions, commitsCount };
}

function batchCheckDependenciesMet(db, taskIds, prefs) {
  const resultMap = new Map();
  const uniqueIds = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((id) => String(id)).filter(Boolean))];
  for (const id of uniqueIds) {
    resultMap.set(id, { met: true, blockers: [], allDeps: [] });
  }
  if (uniqueIds.length === 0) return resultMap;

  const rowsByTask = new Map();
  const chunkSize = 200;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT d.task_id, t.id, t.title, t.status, t.track, t.plan_approved
         FROM task_dependencies d
         JOIN tasks t ON t.id = d.depends_on_id
         WHERE d.task_id IN (${placeholders})`
      )
      .all(...chunk);
    for (const r of rows) {
      const tid = String(r.task_id);
      if (!rowsByTask.has(tid)) rowsByTask.set(tid, []);
      rowsByTask.get(tid).push(r);
    }
  }

  for (const [tid, depRows] of rowsByTask.entries()) {
    const allDeps = depRows.map((r) => ({ id: String(r.id), title: String(r.title), status: String(r.status) }));
    if (!prefs.enableDependencies) {
      resultMap.set(tid, { met: true, blockers: [], allDeps });
    } else {
      const blockers = depRows
        .filter(
          (r) =>
            r.status !== 'done' &&
            !(r.status === 'review' && !(r.track === 'slow' && !Number(r.plan_approved)))
        )
        .map((r) => ({ id: String(r.id), title: String(r.title), status: String(r.status) }));
      resultMap.set(tid, { met: blockers.length === 0, blockers, allDeps });
    }
  }
  return resultMap;
}

function batchLoadLatestExecutionSummaries(db, taskIds) {
  const summaryMap = new Map();
  const uniqueIds = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((id) => String(id)).filter(Boolean))];
  if (uniqueIds.length === 0) return summaryMap;

  const chunkSize = 200;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT task_id, state, report_json, git_stats_json, started_at, finished_at
         FROM executions
         WHERE task_id IN (${placeholders})
         ORDER BY started_at DESC`
      )
      .all(...chunk);
    for (const r of rows) {
      const tid = String(r.task_id);
      if (summaryMap.has(tid)) continue;
      let report = null;
      if (r.report_json) {
        try {
          report = JSON.parse(String(r.report_json));
        } catch {}
      }
      const reportFiles = Array.isArray(report?.files) ? report.files.map(String).filter(Boolean) : [];
      summaryMap.set(tid, {
        state: String(r.state || ''),
        startedAt: r.started_at ? Number(r.started_at) : null,
        finishedAt: r.finished_at ? Number(r.finished_at) : null,
        reportSummary: report?.summary ? extractBriefExcerpt(String(report.summary), 82) : '',
        reportFiles,
        artifactCount: Array.isArray(report?.artifacts) ? report.artifacts.length : 0,
        diffSummary: summarizeGitStats(r.git_stats_json, reportFiles),
      });
    }
  }
  return summaryMap;
}

function syncDependencies(db, taskId, workspacePath, blockedBy) {
  const uniqueDeps = [...new Set(blockedBy.map((x) => String(x).trim()).filter(Boolean))];
  for (const depId of uniqueDeps) {
    if (depId === taskId) {
      throw new BoardError('INVALID_DEPENDENCY', `任务 ${taskId} 不能依赖自身。`);
    }
    const depTask = db.prepare('SELECT id, workspace_path FROM tasks WHERE id = ?').get(depId);
    if (!depTask) {
      throw new BoardError('DEPENDENCY_NOT_FOUND', `前置依赖任务 ${depId} 不存在。`);
    }
    if (path.resolve(String(depTask.workspace_path)) !== path.resolve(workspacePath)) {
      throw new BoardError(
        'CROSS_WORKSPACE_DEPENDENCY',
        `前置依赖任务 ${depId} 不属于同一项目目录，不支持跨项目建立依赖。`
      );
    }
  }

  db.prepare('DELETE FROM task_dependencies WHERE task_id = ?').run(taskId);
  if (uniqueDeps.length === 0) return;

  if (wouldCreateCycle(db, taskId, uniqueDeps)) {
    throw new BoardError('DEPENDENCY_CYCLE', `为任务 ${taskId} 设置的前置依赖存在循环引用。`);
  }

  const ins = db.prepare('INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)');
  for (const depId of uniqueDeps) {
    ins.run(taskId, depId);
  }
}

export function createTask(db, input, inventoryRef = null) {
  const prefs = getPreferences(db);
  let tpl = null;
  if (input.templateId) {
    tpl = db.prepare('SELECT * FROM task_templates WHERE id = ?').get(String(input.templateId));
  }

  const rawTitle = String(input.title || '').trim();
  if (!rawTitle) {
    throw new BoardError('INVALID_INPUT', '任务标题不能为空。');
  }
  const title =
    tpl?.title_prefix && !rawTitle.startsWith(tpl.title_prefix)
      ? `${tpl.title_prefix}${rawTitle}`
      : rawTitle;

  const projects = discoverProjectsAndSessions(db);
  const resolvedWs = resolveWorkspaceForSession(db, input.workspacePath, input.conversationId);
  if (!resolvedWs) {
    const known = projects.slice(0, 8).map((p) => `${p.name} (${p.path})`);
    throw new BoardError(
      'WORKSPACE_REQUIRED',
      `未能自动识别目标项目，请指定项目名称或路径。${known.length ? `当前可用项目：${known.join('；')}` : ''}`
    );
  }
  const workspacePath = path.resolve(resolvedWs);
  const matchedProj = projects.find((p) => p.path === workspacePath);

  let specPath = null;
  if (input.specPath !== undefined) {
    specPath = String(input.specPath || '').trim() || null;
  } else if (prefs.autoBindAgentsMd !== false) {
    const specInfo = discoverProjectSpecs(workspacePath);
    specPath = specInfo.defaultSpecPath;
  }

  const explicitFiles = Array.isArray(input.files)
    ? input.files.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  let descriptionText =
    input.description !== undefined ? String(input.description) : String(tpl?.description || '');
  const codeAnchors = extractCodeAnchors(`${title}\n${descriptionText}`, explicitFiles);
  if (explicitFiles.length > 0) {
    const missingInDesc = explicitFiles.filter((f) => !descriptionText.includes(f));
    if (missingInDesc.length > 0) {
      const fileBanner = `> 涉及文件：${missingInDesc.map((f) => `\`${f}\``).join(' · ')}`;
      descriptionText = descriptionText.trim() ? `${fileBanner}\n\n${descriptionText}` : fileBanner;
    }
  }

  const rawExplicitTags = input.tags !== undefined ? normalizeTags(input.tags) : parseTagsJson(tpl?.tags_json);
  const tags =
    rawExplicitTags.length > 0
      ? rawExplicitTags
      : normalizeTags(inferTagsFromContext(title, descriptionText, codeAnchors));

  const scenario = inferTaskScenario({
    scenario: input.scenario,
    tags,
    templateId: tpl?.id || input.templateId || '',
    externalSourceId: input.externalSourceId || '',
  });
  const effSettings = resolveEffectiveProjectSettings(db, workspacePath, scenario);

  const track =
    input.track ||
    (effSettings.hasScenarioTrackOverride ? effSettings.defaultTrack : '') ||
    tpl?.track ||
    effSettings.defaultTrack ||
    'fast';
  if (!VALID_TRACKS.has(track)) {
    throw new BoardError('INVALID_INPUT', `不支持的执行方式：${track}`);
  }

  const rawModelArg = input.model ?? input.modelSelect ?? input.modelName;
  const rawEffortArg = input.reasoningEffort ?? input.effort;
  const fallbackModelName =
    (effSettings.hasScenarioModelOverride ? effSettings.defaultModelName : '') ||
    tpl?.model_name ||
    effSettings.defaultModelName ||
    '';
  const fallbackTier =
    (effSettings.hasScenarioModelOverride ? effSettings.defaultModelTier : '') ||
    tpl?.model_tier ||
    effSettings.defaultModelTier ||
    'inherit';
  const fallbackEffort =
    (effSettings.hasScenarioModelOverride ? effSettings.defaultReasoningEffort : '') ||
    tpl?.reasoning_effort ||
    effSettings.defaultReasoningEffort ||
    'auto';
  const { modelName, modelTier, reasoningEffort } = normalizeModelSelection(
    rawModelArg,
    input.modelTier,
    fallbackModelName,
    fallbackTier,
    rawEffortArg,
    fallbackEffort
  );
  if (!VALID_MODEL_TIERS.has(modelTier)) {
    throw new BoardError('INVALID_INPUT', `不支持的模型档位：${modelTier}`);
  }

  const priority = input.priority || tpl?.priority || 'normal';
  if (!VALID_PRIORITIES.has(priority)) {
    throw new BoardError('INVALID_INPUT', `不支持的优先级：${priority}`);
  }
  const isolationMode =
    input.isolationMode ||
    (effSettings.hasScenarioIsolationOverride ? effSettings.defaultIsolation : '') ||
    tpl?.isolation_mode ||
    effSettings.defaultIsolation ||
    'worktree';
  if (!VALID_ISOLATION.has(isolationMode)) {
    throw new BoardError('INVALID_INPUT', `不支持的代码目录策略：${isolationMode}`);
  }
  const initialStatus = input.status ? normalizeTaskStatus(input.status, '') : 'pending';
  if (initialStatus !== 'pending') {
    throw new BoardError('INVALID_INPUT', '新建任务的初始状态仅支持 pending（兼容旧别名 todo / backlog）。');
  }
  const cronPolicy = input.cronPolicy || 'spawn_next';
  if (!VALID_CRON_POLICIES.has(cronPolicy)) {
    throw new BoardError('INVALID_INPUT', `不支持的定时任务策略：${cronPolicy}`);
  }

  const baseChecklist =
    input.checklist !== undefined
      ? input.checklist
      : tpl?.dod_json
        ? JSON.parse(String(tpl.dod_json))
        : [];
  const checklist = normalizeChecklist(baseChecklist);
  const now = Date.now();

  const inferredAnchorMod = inferModuleFromAnchors(title, codeAnchors);
  const effectiveModuleInput = String(input.module ?? input.moduleKey ?? '').trim() || inferredAnchorMod;
  const moduleKey = deriveModuleIssueKey(effectiveModuleInput, specPath || '');
  const moduleName =
    normalizeModuleName(effectiveModuleInput) ||
    normalizeModuleName(moduleKey) ||
    inferTaskModule('', specPath || '');

  return withTransaction(db, () => {
    const externalSource = String(input.externalSourceId || '').trim();
    const externalKey = String(input.externalKey || '').trim();
    if (Boolean(externalSource) !== Boolean(externalKey)) {
      throw new BoardError('INVALID_INPUT', '请同时填写外部来源和原始编号。');
    }
    if (externalSource) {
      const existing = db.prepare('SELECT id FROM tasks WHERE external_source_id=? AND external_key=?')
        .get(externalSource, externalKey);
      if (existing) throw new BoardError('DUPLICATE_SOURCE', '该反馈已关联任务 ' + existing.id + '，请打开原任务。');
    }
    const taskId = allocateNextTaskId(db, workspacePath, matchedProj?.name || '', moduleKey);

    db.prepare(
      `INSERT INTO tasks (
        id, workspace_path, module, title, description, prompt, spec_path, track, model_tier, model_name, reasoning_effort, status, priority,
        isolation_mode, branch_name, dod_json, tags_json, target_conversation_id, cron_expr, cron_policy,
        external_source_id, external_key, remote_status, inventory_ref, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(
      taskId,
      workspacePath,
      moduleName,
      title,
      descriptionText,
      input.prompt !== undefined ? String(input.prompt) : String(tpl?.prompt || ''),
      specPath,
      track,
      modelTier,
      modelName,
      reasoningEffort,
      initialStatus,
      priority,
      isolationMode,
      input.branchName ? String(input.branchName).trim() : null,
      JSON.stringify(checklist),
      JSON.stringify(tags),
      input.targetConversationId ? String(input.targetConversationId).trim() : null,
      input.cronExpr ? String(input.cronExpr).trim() : null,
      cronPolicy,
      externalSource || null,
      externalKey || null,
      input.remoteStatus ? String(input.remoteStatus) : null,
      inventoryRef,
      now,
      now
    );

    if (Array.isArray(input.blockedBy) && input.blockedBy.length > 0) {
      syncDependencies(db, taskId, workspacePath, input.blockedBy);
    }

    startCycle(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
    return getTaskDetail(db, taskId);
  });
}

// The board windows completed cards. The overview needs every non-archived ID,
// without loading reports, attachments, git status or full task descriptions.
export function listOverviewTasks(db, filter = {}) {
  const params = [];
  let where = "t.status <> 'archived'";
  if (filter.workspacePath && filter.workspacePath !== '__ALL__') {
    const ws = resolveWorkspaceForSession(db, filter.workspacePath, filter.conversationId);
    if (!ws) return [];
    where += ' AND t.workspace_path = ?';
    params.push(path.resolve(ws));
  }
  const rows = db.prepare(`
    SELECT t.id, t.workspace_path, t.title, t.module, t.status, t.priority, t.tags_json,
           t.inventory_ref, t.spec_path, t.track, t.plan_approved, length(t.plan_markdown) > 0 AS has_plan,
           CASE WHEN t.status <> 'done' THEN (SELECT substr(json_extract(j.value,'$.text'),1,450)
             FROM json_each(t.dod_json) j WHERE NOT coalesce(json_extract(j.value,'$.checked'),0) LIMIT 1) END AS unchecked,
           CASE WHEN t.status <> 'done' THEN json_extract(a.data,'$.requests') END AS requests,
           t.created_at, t.updated_at, t.version, t.model_name, t.waiting_human, t.worktree_map_json,
           substr(t.waiting_reason,1,200) AS reason, t.external_source_id, t.external_key,
           t.quality_gate_status, t.review_verdict, t.active_conversation_id IS NOT NULL AS assigned,
           json_extract(a.data,'$.strict') AS strict,
           json_extract(a.data,'$.run.verdict') AS last_verdict,
           EXISTS(SELECT 1 FROM json_each(a.data,'$.requests') AS r
                  WHERE json_extract(r.value,'$.state') = 'ready') AS retest
      FROM tasks t LEFT JOIN task_acceptance a ON a.task_id = t.id
     WHERE ${where}
     ORDER BY t.updated_at DESC, t.id
  `).all(...params);
  const dependencies = batchCheckDependenciesMet(db, rows.map(r => r.id), getPreferences(db));
  return rows.map(r => {
    const tags = parseTagsJson(r.tags_json);
    const names = new Set(tags.map(tag => tag.toLowerCase()));
    const strict = Boolean(r.strict);
    const dep = dependencies.get(r.id);
    const blockedBy = strict ? dep.allDeps.filter(d => d.status !== 'done') : dep.blockers;
    const isOpen = r.status !== 'done';
    const awaitingPlanApproval = r.status === 'review' && !!r.has_plan && !r.plan_approved;
    const externalBug = names.has('外部 bug') || names.has('外部bug') ||
      !!(r.external_key && (names.has('缺陷修复') || names.has('bug')));
    const waitingHuman = isOpen && !!r.waiting_human;
    const needsRetest = isOpen && Boolean(r.retest);
    const needsAttention = isOpen && (waitingHuman || awaitingPlanApproval);
    const failedCheck = isOpen && (r.quality_gate_status === 'failed' ||
      r.review_verdict === 'request_changes' || r.last_verdict === 'failed');
    return {
      id: r.id, title: r.title, module: r.module, tags, status: r.status, priority: r.priority,
      workspacePath: r.workspace_path, projectName: path.basename(r.workspace_path),
      specPath: r.spec_path, modelDisplay: r.model_name || '', version: r.version,
      createdAt: r.created_at, updatedAt: r.updated_at, awaitingPlanApproval,
      needsPlan: isOpen && r.track === 'slow' && !r.plan_approved, firstUnchecked: r.unchecked,
      requests: JSON.parse(r.requests || '[]').filter(q => q.state !== 'closed')
        .map(q => ({ state:q.state, type:q.type, reason:String(q.reason || '').slice(0,1000),
          originalAction:q.originalAction, answer:q.answer })),
      waitingHuman, waitingReason: waitingHuman ? r.reason : null, needsAttention, needsRetest,
      dependenciesMet: !blockedBy.length, dependencyIds: blockedBy.map(d => d.id),
      externalSourceId: r.external_source_id, externalKey: r.external_key, externalBug, inventoryRef: r.inventory_ref,
      newModule: names.has('新模块'), unavailable: names.has('功能不可用'),
      batchReviewEligible: r.status === 'review' && !needsAttention && !blockedBy.length &&
        !needsRetest && !failedCheck && !names.has('功能不可用') && !names.has('待验证') &&
        (!strict || r.last_verdict === 'passed'),
      failedCheck, needsVerification: isOpen && (needsRetest || names.has('待验证') ||
        (strict && r.last_verdict !== 'passed') || (r.status === 'review' && !awaitingPlanApproval)),
      assigned: Boolean(r.assigned),
      hasWorktree: hasActiveWorktreeMap(r.worktree_map_json),
    };
  });
}

export function listTasks(db, filter = {}) {
  const prefs = getPreferences(db);
  const clauses = [];
  const params = [];

  if (filter.workspacePath && filter.workspacePath !== '__ALL__') {
    const resolved = resolveWorkspaceForSession(db, filter.workspacePath, filter.conversationId);
    if (resolved) {
      clauses.push('workspace_path = ?');
      params.push(path.resolve(resolved));
    }
  }
  if (filter.status) {
    const normStatus = normalizeTaskStatus(filter.status, '');
    if (!VALID_STATUSES.has(normStatus)) {
      throw new BoardError('INVALID_INPUT', `不支持的状态筛选：${filter.status}`);
    }
    clauses.push('status = ?');
    params.push(normStatus);
  } else if (!filter.includeArchived) {
    clauses.push("status != 'archived'");
  }
  if (filter.priority) {
    if (!VALID_PRIORITIES.has(filter.priority)) {
      throw new BoardError('INVALID_INPUT', `不支持的优先级筛选：${filter.priority}`);
    }
    clauses.push('priority = ?');
    params.push(filter.priority);
  }
  if (filter.waitingForHumanOnly) {
    clauses.push("waiting_human = 1 AND status NOT IN ('done', 'archived')");
  }
  if (filter.query && String(filter.query).trim()) {
    const q = `%${String(filter.query).trim()}%`;
    clauses.push('(id LIKE ? OR module LIKE ? OR title LIKE ? OR external_key LIKE ? OR description LIKE ? OR tags_json LIKE ?)');
    params.push(q, q, q, q, q, q);
  }
  if (filter.module !== undefined && String(filter.module).trim()) {
    const rawMod = String(filter.module).trim();
    if (rawMod === '__UNASSIGNED__') {
      clauses.push("COALESCE(module, '') = ''");
    } else {
      clauses.push('LOWER(COALESCE(module, \'\')) = LOWER(?)');
      params.push(normalizeModuleName(rawMod));
    }
  }

  const tagFilterKey = filter.tag ? normalizeTagName(filter.tag).toLowerCase() : '';
  if (tagFilterKey) {
    const escapedLike = tagFilterKey.replace(/[%_\\]/g, '\\$&');
    clauses.push("LOWER(COALESCE(tags_json, '[]')) LIKE ? ESCAPE '\\'");
    params.push(`%"${escapedLike}"%`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(Number(filter.limit) || 300, 1), 1000);
  const isSearching = Boolean((filter.query && String(filter.query).trim()) || tagFilterKey);
  const prioritizeActiveOverDone = !isSearching && !filter.status;
  const doneCap = prefs.doneColumnLimit || 50;
  const sqlLimit = prioritizeActiveOverDone
    ? Math.min(Math.max(limit + doneCap, 400), 1500)
    : tagFilterKey
      ? Math.min(limit * 2, 1500)
      : limit;

  const rows = db
    .prepare(
      `SELECT * FROM tasks ${whereSql}
       ORDER BY
         ${prioritizeActiveOverDone ? "CASE WHEN status = 'done' THEN 1 ELSE 0 END ASC," : ''}
         CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
         updated_at DESC
       LIMIT ?`
    )
    .all(...params, sqlLimit);

  let doneSeen = 0;
  const filteredRows = [];
  for (const row of rows) {
    if (tagFilterKey) {
      const rowTags = parseTagsJson(row.tags_json);
      if (!rowTags.some((t) => t.toLowerCase() === tagFilterKey)) continue;
    }
    if (prioritizeActiveOverDone && row.status === 'done') {
      doneSeen += 1;
      if (doneSeen > doneCap) continue;
    }
    filteredRows.push(row);
    if (filteredRows.length >= limit) break;
  }

  const visibleIds = filteredRows.map((r) => String(r.id));
  const depMap = batchCheckDependenciesMet(db, visibleIds, prefs);
  const execMap = batchLoadLatestExecutionSummaries(db, visibleIds);

  return filteredRows.map((row) => {
    const taskIdStr = String(row.id);
    const checklist = JSON.parse(String(row.dod_json || '[]'));
    const tags = parseTagsJson(row.tags_json);
    const checkedCount = checklist.filter((d) => d.checked).length;
    const depCheck = depMap.get(taskIdStr) || { met: true, blockers: [], allDeps: [] };
    const latestExec = execMap.get(taskIdStr) || null;
    const awaitingPlan = isAwaitingPlanApproval(row);
    const anchors =
      latestExec?.reportFiles?.length > 0
        ? latestExec.reportFiles.slice(0, 3)
        : extractCodeAnchors(`${row.title}\n${row.description || ''}`).slice(0, 3);

    let briefExcerpt = '';
    if (awaitingPlan && row.plan_markdown) {
      briefExcerpt = extractBriefExcerpt(String(row.plan_markdown), 78);
    } else if ((row.status === 'review' || row.status === 'done') && latestExec?.reportSummary) {
      briefExcerpt = latestExec.reportSummary;
    } else if (row.description) {
      briefExcerpt = extractBriefExcerpt(String(row.description), 74);
    }

    const rowScenario = inferTaskScenario({
      tags: parseTagsJson(row.tags_json),
      externalSourceId: row.external_source_id || '',
    });
    const effRowBranch = resolveEffectiveProjectSettings(db, row.workspace_path, rowScenario);
    const derivedPreviewBranch = deriveBranchName(row, {
      preset: effRowBranch.branchPreset,
      prefix: effRowBranch.branchPrefix,
    });
    const modelMeta = resolveTaskModelDisplay(row);
    const storedDiffSummary = (() => {
      try {
        return row.diff_summary_json ? JSON.parse(String(row.diff_summary_json)) : null;
      } catch {
        return null;
      }
    })();
    const mergedDiffSummary = latestExec?.diffSummary || storedDiffSummary || null;

    return {
      id: row.id,
      workspacePath: row.workspace_path,
      projectName: path.basename(String(row.workspace_path)) || row.workspace_path,
      module: String(row.module || ''),
      title: row.title,
      tags,
      targetFiles: anchors,
      briefExcerpt,
      diffSummary: mergedDiffSummary,
      artifactCount: latestExec?.artifactCount || 0,
      activeStartedAt: row.status === 'in_progress' && latestExec?.state === 'running' ? latestExec.startedAt : null,
      specPath: row.spec_path || null,
      hasLessons: Boolean(row.lessons_note),
      track: row.track,
      modelTier: modelMeta.modelTier,
      modelName: modelMeta.modelName,
      reasoningEffort: modelMeta.reasoningEffort,
      modelSelectValue: modelMeta.selectValue,
      modelDisplay: modelMeta.modelDisplay,
      isAutoModel: modelMeta.isAuto,
      modelTooltip: modelMeta.modelTooltip,
      status: row.status,
      priority: row.priority,
      isolationMode: row.isolation_mode,
      branchName: row.branch_name || derivedPreviewBranch,
      branchPinned: Boolean(row.branch_name),
      hasWorktree: hasActiveWorktreeMap(row.worktree_map_json),
      planApproved: Boolean(row.plan_approved),
      hasPlan: Boolean(row.plan_markdown),
      awaitingPlanApproval: awaitingPlan,
      checklistChecked: checkedCount,
      checklistTotal: checklist.length,
      checklistSummary: `${checkedCount}/${checklist.length}`,
      waitingHuman: row.waiting_human === null ? null : Boolean(row.waiting_human),
      waitingReason: row.waiting_reason,
      activeConversationId: row.active_conversation_id,
      targetConversationId: row.target_conversation_id,
      cronExpr: row.cron_expr,
      externalSourceId: row.external_source_id,
      externalKey: row.external_key,
      remoteStatus: row.remote_status,
      completedSource: row.completed_source || null,
      completedNote: row.completed_note || '',
      completedAt: row.completed_at || null,
      riskLevel: row.risk_level || null,
      qualityGateStatus: row.quality_gate_status || null,
      reviewVerdict: row.review_verdict || null,
      dependenciesMet: depCheck.met,
      blockedBy: depCheck.blockers,
      allDependencies: depCheck.allDeps,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

export function getTaskDetail(db, taskId) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) {
    throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
  }

  const depRows = db
    .prepare(
      `SELECT t.id, t.title, t.status
       FROM task_dependencies d
       JOIN tasks t ON t.id = d.depends_on_id
       WHERE d.task_id = ?`
    )
    .all(taskId);

  const downstreamRows = db
    .prepare(
      `SELECT t.id, t.title, t.status
       FROM task_dependencies d
       JOIN tasks t ON t.id = d.task_id
       WHERE d.depends_on_id = ?`
    )
    .all(taskId);

  const comments = db
    .prepare('SELECT * FROM comments WHERE task_id = ? ORDER BY created_at ASC')
    .all(taskId);

  const executions = db
    .prepare('SELECT * FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 20')
    .all(taskId)
    .map((ex) => {
      const rawModel = String(ex.model_name || '').trim();
      return {
        id: ex.id,
        conversationId: ex.conversation_id,
        agentRole: ex.agent_role,
        modelName: rawModel,
        modelLabel: rawModel ? formatModelLabel(rawModel) : '',
        state: ex.state,
        report: ex.report_json ? JSON.parse(String(ex.report_json)) : null,
        gitStats: ex.git_stats_json ? JSON.parse(String(ex.git_stats_json)) : null,
        startedAt: ex.started_at,
        finishedAt: ex.finished_at,
      };
    });

  const modelMeta = resolveTaskModelDisplay(row);
  const depCheck = checkDependenciesMet(db, taskId);
  const specDiscovery = discoverProjectSpecs(String(row.workspace_path));
  const prefs = getPreferences(db);
  const parsedWorktreeMap = row.worktree_map_json ? JSON.parse(String(row.worktree_map_json)) : null;
  const projectConfig = loadProjectConfig(
    String(row.workspace_path),
    parsedWorktreeMap?.rootWorktreeDir || ''
  );
  const detailScenario = inferTaskScenario({
    tags: parseTagsJson(row.tags_json),
    externalSourceId: row.external_source_id || '',
  });
  const effDetailBranch = resolveEffectiveProjectSettings(db, row.workspace_path, detailScenario);
  const previewBranch = deriveBranchName(row, {
    preset: effDetailBranch.branchPreset,
    prefix: effDetailBranch.branchPrefix,
  });

  return {
    id: row.id,
    workspacePath: row.workspace_path,
    projectName: path.basename(String(row.workspace_path)) || row.workspace_path,
    module: String(row.module || ''),
    title: row.title,
    tags: parseTagsJson(row.tags_json),
    description: row.description,
    prompt: row.prompt,
    specPath: row.spec_path || null,
    availableSpecs: specDiscovery.specFiles,
    hasAgentsMd: specDiscovery.hasAgentsMd,
    lessonsNote: row.lessons_note || '',
    track: row.track,
    modelTier: modelMeta.modelTier,
    modelName: modelMeta.modelName,
    reasoningEffort: modelMeta.reasoningEffort,
    modelSelectValue: modelMeta.selectValue,
    modelDisplay: modelMeta.modelDisplay,
    isAutoModel: modelMeta.isAuto,
    modelTooltip: modelMeta.modelTooltip,
    status: row.status,
    priority: row.priority,
    isolationMode: row.isolation_mode,
    branchName: row.branch_name || previewBranch,
    customBranchName: row.branch_name || '',
    worktreeMap: parsedWorktreeMap,
    planMarkdown: row.plan_markdown,
    planApproved: Boolean(row.plan_approved),
    awaitingPlanApproval: isAwaitingPlanApproval(row),
    checklist: JSON.parse(String(row.dod_json || '[]')),
    waitingHuman: row.waiting_human === null ? null : Boolean(row.waiting_human),
    waitingReason: row.waiting_reason,
    activeConversationId: row.active_conversation_id,
    targetConversationId: row.target_conversation_id,
    cronExpr: row.cron_expr || '',
    cronPolicy: row.cron_policy,
    externalSourceId: row.external_source_id,
    externalKey: row.external_key,
    remoteStatus: row.remote_status,
    completedSource: row.completed_source || null,
    completedNote: row.completed_note || '',
    completedAt: row.completed_at || null,
    riskLevel: row.risk_level || null,
    qualityGateStatus: row.quality_gate_status || null,
    reviewVerdict: row.review_verdict || null,
    diffSummary: (() => {
      try {
        return row.diff_summary_json ? JSON.parse(String(row.diff_summary_json)) : null;
      } catch {
        return null;
      }
    })(),
    projectConfig: {
      exists: projectConfig.exists,
      configPath: projectConfig.configPath,
      parseError: projectConfig.parseError,
      qualityGatesCount: projectConfig.qualityGates.length,
      artifactGroups: projectConfig.uiVerification.artifactGroups,
    },
    dependencies: depRows,
    downstreamTasks: downstreamRows,
    dependenciesMet: depCheck.met,
    unresolvedBlockers: depCheck.blockers,
    comments,
    executions,
    acceptance: acceptanceDetail(db, row),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function updateTask(db, input) {
  const taskId = String(input.taskId || '').trim();
  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);

    const title = input.title !== undefined ? String(input.title).trim() : String(row.title);
    if (!title) throw new BoardError('INVALID_INPUT', '任务标题不能为空。');
    const moduleName =
      input.module !== undefined
        ? normalizeModuleName(input.module)
        : String(row.module || '');

    const description =
      input.description !== undefined ? String(input.description) : String(row.description);
    const prompt = input.prompt !== undefined ? String(input.prompt) : String(row.prompt);
    const specPath =
      input.specPath !== undefined
        ? String(input.specPath || '').trim() || null
        : row.spec_path || null;
    const lessonsNote =
      input.lessonsNote !== undefined
        ? String(input.lessonsNote || '').trim() || null
        : row.lessons_note || null;
    const priority = input.priority !== undefined ? String(input.priority) : String(row.priority);
    if (!VALID_PRIORITIES.has(priority)) {
      throw new BoardError('INVALID_INPUT', `不支持的优先级：${priority}`);
    }
    const track = input.track !== undefined ? String(input.track) : String(row.track);
    if (!VALID_TRACKS.has(track)) {
      throw new BoardError('INVALID_INPUT', `不支持的执行方式：${track}`);
    }

    let modelTier = String(row.model_tier || 'inherit');
    let modelName = String(row.model_name || '');
    let reasoningEffort = String(row.reasoning_effort || 'auto');

    const rawModelArg = input.model ?? input.modelSelect ?? input.modelName;
    const rawEffortArg = input.reasoningEffort ?? input.effort;

    if (rawModelArg !== undefined || input.modelTier !== undefined || rawEffortArg !== undefined) {
      const norm = normalizeModelSelection(
        rawModelArg,
        input.modelTier,
        modelName,
        modelTier,
        rawEffortArg,
        reasoningEffort
      );
      modelName = norm.modelName;
      modelTier = norm.modelTier;
      reasoningEffort = norm.reasoningEffort;
    }
    if (!VALID_MODEL_TIERS.has(modelTier)) {
      throw new BoardError('INVALID_INPUT', `不支持的模型档位：${modelTier}`);
    }

    const isolationMode =
      !row.worktree_map_json && input.isolationMode && VALID_ISOLATION.has(input.isolationMode)
        ? String(input.isolationMode)
        : String(row.isolation_mode);
    const branchName =
      !row.worktree_map_json && input.branchName !== undefined
        ? input.branchName
          ? String(input.branchName).trim()
          : null
        : row.branch_name;
    const targetConv =
      input.targetConversationId !== undefined
        ? input.targetConversationId
          ? String(input.targetConversationId).trim()
          : null
        : row.target_conversation_id;
    const cronExpr =
      input.cronExpr !== undefined
        ? input.cronExpr
          ? String(input.cronExpr).trim()
          : null
        : row.cron_expr;

    const actor = input.actor === 'ui' ? 'ui' : 'agent';
    const normalizedInputStatus = input.status !== undefined ? normalizeTaskStatus(input.status, '') : undefined;
    if (actor !== 'ui' && normalizedInputStatus === 'done') {
      throw new BoardError(
        'USE_COMPLETE_TOOL',
        '禁止通过 taskboard_update 直接将任务标记为 done。请使用 taskboard_complete 走完整验收闭环（或在看板 UI 中确认验收）。'
      );
    }

    const now = Date.now();
    let nextStatus = String(row.status);
    let nextActiveConv = row.active_conversation_id;
    let nextWaitingHuman = row.waiting_human;
    let nextWaitingReason = row.waiting_reason;
    let nextCompletedSource = row.completed_source || null;
    let nextCompletedNote = row.completed_note || null;
    let nextCompletedAt = row.completed_at || null;

    if (normalizedInputStatus && VALID_STATUSES.has(normalizedInputStatus)) {
      nextStatus = normalizedInputStatus;
      if (row.status === 'in_progress' && nextStatus !== 'in_progress') {
        nextActiveConv = null;
        db.prepare(
          "UPDATE executions SET state = 'canceled', finished_at = ? WHERE task_id = ? AND state = 'running'"
        ).run(now, taskId);
      }
      if (row.status !== 'done' && nextStatus === 'done') {
        nextActiveConv = null;
        nextWaitingHuman = 0;
        nextWaitingReason = null;
        nextCompletedSource = 'ui';
        nextCompletedAt = now;
      } else if (row.status === 'done' && nextStatus !== 'done') {
        nextCompletedSource = null;
        nextCompletedNote = null;
        nextCompletedAt = null;
      }
    }

    let checklistJson = String(row.dod_json);
    if (input.checklist !== undefined) {
      const existing = JSON.parse(String(row.dod_json || '[]'));
      const existingByText = new Map(existing.map((d) => [d.text, d]));
      const merged = normalizeChecklist(input.checklist).map((item) => {
        const prev = existingByText.get(item.text);
        return prev
          ? { ...item, checked: prev.checked, evidence: prev.evidence, checkedBy: prev.checkedBy }
          : item;
      });
      checklistJson = JSON.stringify(merged);
    }

    const tagsJson =
      input.tags !== undefined
        ? JSON.stringify(normalizeTags(input.tags))
        : String(row.tags_json || '[]');

    if (nextStatus === 'done' && row.status !== 'done') {
      if (input.blockedBy !== undefined || input.tags !== undefined || input.checklist !== undefined ||
          title !== row.title || description !== row.description || prompt !== row.prompt ||
          specPath !== row.spec_path || track !== row.track) {
        throw new BoardError('INVALID_INPUT', '请将任务要求的变更与验收分开提交。');
      }
      assertCompletion(db, row);
    }
    if (Array.isArray(input.blockedBy)) {
      syncDependencies(db, taskId, String(row.workspace_path), input.blockedBy);
    }

    db.prepare(
      `UPDATE tasks
       SET title = ?, module = ?, description = ?, prompt = ?, spec_path = ?, lessons_note = ?,
           priority = ?, track = ?, model_tier = ?, model_name = ?, reasoning_effort = ?,
           isolation_mode = ?, branch_name = ?, target_conversation_id = ?, active_conversation_id = ?,
           waiting_human = ?, waiting_reason = ?,
           completed_source = ?, completed_note = ?, completed_at = ?,
           cron_expr = ?, status = ?, dod_json = ?, tags_json = ?,
           version = version + 1, updated_at = ?
       WHERE id = ?`
    ).run(
      title,
      moduleName,
      description,
      prompt,
      specPath,
      lessonsNote,
      priority,
      track,
      modelTier,
      modelName,
      reasoningEffort,
      isolationMode,
      branchName,
      targetConv,
      nextActiveConv,
      nextWaitingHuman,
      nextWaitingReason,
      nextCompletedSource,
      nextCompletedNote,
      nextCompletedAt,
      cronExpr,
      nextStatus,
      checklistJson,
      tagsJson,
      now,
      taskId
    );

    if ((nextStatus !== row.status && ['pending', 'in_progress', 'archived'].includes(nextStatus)) ||
        (row.status === 'done' && nextStatus !== 'done')) {
      startCycle(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
    }
    return getTaskDetail(db, taskId);
  });
}

/**
 * Direct status transition for Kanban drag-and-drop and Detail Modal status picker,
 * safely releasing stale `in_progress` session locks when moved out of `in_progress`.
 */
export function uiMoveTaskStatus(db, input) {
  const taskId = String(input.taskId || '').trim();
  const toStatus = normalizeTaskStatus(input.toStatus, '');
  if (!VALID_STATUSES.has(toStatus)) {
    throw new BoardError('INVALID_INPUT', `不支持的目标状态：${input.toStatus}`);
  }

  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);
    if (toStatus === 'done' && row.status !== 'done') assertCompletion(db, row);
    if (row.status === toStatus) return getTaskDetail(db, taskId);

    const now = Date.now();
    let activeConv = row.active_conversation_id;
    let waitingHuman = row.waiting_human;
    let waitingReason = row.waiting_reason;
    let completedSource = row.completed_source || null;
    let completedNote = row.completed_note || null;
    let completedAt = row.completed_at || null;

    if (row.status === 'in_progress' && toStatus !== 'in_progress') {
      activeConv = null;
      db.prepare(
        "UPDATE executions SET state = 'canceled', finished_at = ? WHERE task_id = ? AND state = 'running'"
      ).run(now, taskId);
    }

    if (toStatus === 'done' || toStatus === 'archived') {
      activeConv = null;
      waitingHuman = 0;
      waitingReason = null;
    }

    if (row.status !== 'done' && toStatus === 'done') {
      completedSource = 'ui';
      completedNote = String(input.note || '').trim() || '看板拖拽或状态切换标记完成';
      completedAt = now;
    } else if (row.status === 'done' && toStatus !== 'done') {
      completedSource = null;
      completedNote = null;
      completedAt = null;
      if (toStatus === 'review' || input.revertFromDone) {
        const reason = String(input.reason || '').trim();
        db.prepare(
          `INSERT INTO comments (id, task_id, author, body, delivered, created_at)
           VALUES (?, ?, 'user', ?, 1, ?)`
        ).run(
          makeShortId('c'),
          taskId,
          `【撤回验收】已将任务从「已完成」退回至「${toStatus === 'review' ? '待确认' : toStatus}」${reason ? `：${reason}` : ''}。`,
          now
        );
      }
    }

    db.prepare(
      `UPDATE tasks
       SET status = ?, active_conversation_id = ?, waiting_human = ?, waiting_reason = ?,
           completed_source = ?, completed_note = ?, completed_at = ?,
           version = version + 1, updated_at = ?
       WHERE id = ?`
    ).run(toStatus, activeConv, waitingHuman, waitingReason, completedSource, completedNote, completedAt, now, taskId);

    if ((toStatus !== row.status && ['pending', 'in_progress', 'archived'].includes(toStatus)) ||
        (row.status === 'done' && toStatus !== 'done')) {
      startCycle(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
    }
    return getTaskDetail(db, taskId);
  });
}

/**
 * Single-card archive or delete (including releasing dependency links cleanly on delete).
 */
export function uiDeleteOrArchiveTask(db, input) {
  const taskId = String(input.taskId || '').trim();
  const op = input.operation === 'delete' ? 'delete' : 'archive';
  const now = Date.now();

  return withTransaction(db, () => {
    const row = db.prepare('SELECT id, status FROM tasks WHERE id = ?').get(taskId);
    if (!row) return { ok: false };

    if (row.status === 'in_progress') {
      db.prepare(
        "UPDATE executions SET state = 'canceled', finished_at = ? WHERE task_id = ? AND state = 'running'"
      ).run(now, taskId);
    }

    if (op === 'delete') {
      db.prepare('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_id = ?').run(taskId, taskId);
      db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
      return { ok: true, deleted: true, taskId };
    }

    db.prepare(
      "UPDATE tasks SET status = 'archived', active_conversation_id = NULL, waiting_human = 0, waiting_reason = NULL, version = version + 1, updated_at = ? WHERE id = ?"
    ).run(now, taskId);
    return { ok: true, archived: true, taskId };
  });
}

function findRecentConversationAndModel(db, explicitConvId, workspacePath) {
  if (explicitConvId) {
    try {
      const b = db
        .prepare('SELECT conversation_id, model_name FROM session_bindings WHERE conversation_id = ?')
        .get(explicitConvId);
      if (b) {
        return {
          conversationId: explicitConvId,
          modelName: String(b.model_name || '').trim(),
        };
      }
    } catch {}
  }

  try {
    const recent = db
      .prepare(
        'SELECT conversation_id, model_name, updated_at FROM session_bindings WHERE workspace_path = ? ORDER BY updated_at DESC LIMIT 1'
      )
      .get(workspacePath);
    if (recent && Date.now() - Number(recent.updated_at || 0) < 30_000) {
      return {
        conversationId: explicitConvId || String(recent.conversation_id),
        modelName: String(recent.model_name || '').trim(),
      };
    }
  } catch {}

  return {
    conversationId: explicitConvId || `conv-${makeShortId('local')}`,
    modelName: '',
  };
}

export function claimTask(db, input, automaticRunId = null) {
  const prefs = getPreferences(db);
  const taskId = String(input.taskId || '').trim();
  const explicitConvId = String(input.conversationId || '').trim();

  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);

    guardManualClaim(db,row,automaticRunId);
    const taskWorkspace = path.resolve(String(row.workspace_path));
    const { conversationId, modelName: hookModelName } = findRecentConversationAndModel(
      db,
      explicitConvId,
      taskWorkspace
    );
    const runtimeModelName = String(input.modelName || hookModelName || '').trim();

    const resolvedCallerWs = input.workspacePath
      ? resolveWorkspaceForSession(db, input.workspacePath, conversationId)
      : taskWorkspace;
    const callerWorkspace = resolvedCallerWs ? path.resolve(resolvedCallerWs) : taskWorkspace;
    const isDispatcherRuntimeCaller =
      input.workspacePath === '.' &&
      (callerWorkspace === path.join(PLUGIN_ROOT_DIR, 'sidecars', 'dispatcher') ||
        callerWorkspace.includes(`${path.sep}sidecar_data${path.sep}taskboard`));

    if (!prefs.allowClaimFromLinkedRoots && !isDispatcherRuntimeCaller && callerWorkspace !== taskWorkspace) {
      throw new BoardError(
        'WORKSPACE_MISMATCH',
        `跨项目认领已阻止：任务属于 ${taskWorkspace}，当前对话位于 ${callerWorkspace}。`,
        { taskWorkspace, callerWorkspace }
      );
    }

    if (row.status === 'done' || row.status === 'archived') {
      throw new BoardError('INVALID_STATE', `任务已完成或归档 (${row.status})，无法再次认领。`);
    }

    if (
      row.active_conversation_id &&
      String(row.active_conversation_id) !== conversationId &&
      row.status === 'in_progress'
    ) {
      throw new BoardError(
        'TASK_ALREADY_HELD',
        `任务 ${taskId} 正在由对话 ${row.active_conversation_id} 执行中，不可重复认领。`,
        { holderConversationId: row.active_conversation_id }
      );
    }

    if (prefs.enableDependencies && prefs.gateAgentClaim) {
      const depCheck = checkDependenciesMet(db, taskId);
      if (!depCheck.met) {
        throw new BoardError(
          'DEPENDENCIES_UNMET',
          `前置任务尚未完成：${depCheck.blockers.map((b) => `${b.id}[${b.status}]`).join(', ')}`,
          { blockers: depCheck.blockers }
        );
      }
    }

    const needsPlanFirst = row.track === 'slow' && !row.plan_approved;
    const defaultAgentRole = resolveTargetAgentName(row);
    const effectiveRole = needsPlanFirst ? defaultAgentRole : input.agentRole || defaultAgentRole;

    if (!needsPlanFirst && String(input.agentRole || '').startsWith('task-planner')) {
      throw new BoardError(
        'PLAN_ALREADY_APPROVED',
        `任务 ${taskId} 方案已确认或无需提前确认方案，请直接开始执行修改。`
      );
    }

    let branchName = row.branch_name ? String(row.branch_name) : null;
    let worktreeMapJson = row.worktree_map_json ? String(row.worktree_map_json) : null;

    if (!needsPlanFirst && row.isolation_mode === 'worktree') {
      const claimScenario = inferTaskScenario({
        tags: parseTagsJson(row.tags_json),
        externalSourceId: row.external_source_id || '',
      });
      const effClaimBranch = resolveEffectiveProjectSettings(db, taskWorkspace, claimScenario);
      const { mirrorMap, pinnedBranch } = ensureWorktreeIsolation(taskWorkspace, row, {
        preset: effClaimBranch.branchPreset,
        prefix: effClaimBranch.branchPrefix,
      });
      worktreeMapJson = JSON.stringify(mirrorMap);
      if (!branchName && pinnedBranch) {
        branchName = pinnedBranch;
      }
    }

    const now = Date.now();
    const execId = makeShortId('ex');

    db.prepare(
      `UPDATE tasks
       SET status = 'in_progress',
           active_conversation_id = ?,
           branch_name = ?,
           worktree_map_json = ?,
           waiting_human = CASE WHEN waiting_human = 1 THEN 0 ELSE waiting_human END,
           waiting_reason = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(conversationId, branchName, worktreeMapJson, now, taskId);

    db.prepare(
      `INSERT INTO executions (id, task_id, conversation_id, agent_role, model_name, state, started_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?)`
    ).run(execId, taskId, conversationId, effectiveRole, runtimeModelName, now);

    startCycle(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
    const activeSpecPath = row.spec_path || 'AGENTS.md';
    let specPreview = null;
    try {
      const readRes = readSpecContent(taskWorkspace, activeSpecPath, 2200);
      if (readRes.exists) {
        specPreview = readRes;
      } else if (activeSpecPath !== 'AGENTS.md') {
        const fallbackAgents = readSpecContent(taskWorkspace, 'AGENTS.md', 2200);
        if (fallbackAgents.exists) specPreview = fallbackAgents;
      }
    } catch {}

    return {
      mode: needsPlanFirst ? 'planning_only' : 'coding_execution',
      executionId: execId,
      specPreview,
      task: getTaskDetail(db, taskId),
    };
  });
}

export function submitPlan(db, input) {
  const taskId = String(input.taskId || '').trim();
  const planMarkdown = String(input.planMarkdown || '').trim();
  if (planMarkdown.length < 20) {
    throw new BoardError(
      'INVALID_PLAN',
      '修改方案内容过短，请包含：修改目标与非目标、涉及文件、核心实现思路与验证方式。'
    );
  }

  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);

    const now = Date.now();
    db.prepare(
      `UPDATE tasks
       SET plan_markdown = ?,
           plan_approved = 0,
           status = 'review',
           active_conversation_id = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(planMarkdown, now, taskId);

    db.prepare(
      "UPDATE executions SET state = 'succeeded', finished_at = ? WHERE task_id = ? AND state = 'running'"
    ).run(now, taskId);

    db.prepare(
      `INSERT INTO comments (id, task_id, author, conversation_id, body, delivered, created_at)
       VALUES (?, ?, 'agent', ?, ?, 1, ?)`
    ).run(makeShortId('c'), taskId, input.conversationId || null, '已结合项目规范提交修改方案，等待确认。', now);

    return getTaskDetail(db, taskId);
  });
}

export function updateChecklist(db, input) {
  const taskId = String(input.taskId || '').trim();
  const actor = input.actor || 'agent';

  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);

    let checklist = JSON.parse(String(row.dod_json || '[]'));

    if (input.action === 'add') {
      const text = String(input.text || '').trim();
      if (!text) throw new BoardError('INVALID_INPUT', '新增检查项内容不能为空。');
      if (checklist.length >= 30) throw new BoardError('INVALID_INPUT', '验收清单最多支持 30 项。');
      checklist.push({
        id: `chk-${checklist.length + 1}-${crypto.randomBytes(2).toString('hex')}`,
        text,
        checked: false,
      });
    } else if (input.action === 'check') {
      const evidence = String(input.evidence || '').trim();
      const targetIds = input.checkAll
        ? checklist.map((d) => d.id)
        : Array.isArray(input.itemIds) && input.itemIds.length > 0
          ? input.itemIds.map(String)
          : input.itemId
            ? [String(input.itemId)]
            : [];
      if (targetIds.length === 0 && !input.checkAll) {
        throw new BoardError('INVALID_INPUT', '请指定 itemId、itemIds 或 checkAll: true。');
      }
      const nowTs = Date.now();
      for (const tid of targetIds) {
        const item = checklist.find((d) => d.id === tid);
        if (!item) throw new BoardError('ITEM_NOT_FOUND', `未找到检查项：${tid}`);
        if (actor === 'agent' && !evidence) {
          throw new BoardError(
            'EVIDENCE_REQUIRED',
            `勾选检查项 (${item.id}) 时请填写具体的测试或验证结果说明 (evidence)。`
          );
        }
        item.checked = true;
        item.evidence = evidence || item.evidence;
        item.checkedBy = actor;
        item.checkedAt = nowTs;
      }
    } else if (input.action === 'uncheck') {
      const targetIds =
        Array.isArray(input.itemIds) && input.itemIds.length > 0
          ? input.itemIds.map(String)
          : input.itemId
            ? [String(input.itemId)]
            : [];
      if (targetIds.length === 0) throw new BoardError('INVALID_INPUT', '请指定要取消勾选的 itemId。');
      const nowTs = Date.now();
      for (const tid of targetIds) {
        const item = checklist.find((d) => d.id === tid);
        if (!item) throw new BoardError('ITEM_NOT_FOUND', `未找到检查项：${tid}`);
        item.checked = false;
        item.checkedBy = actor;
        item.checkedAt = nowTs;
      }
    } else if (input.action === 'remove') {
      checklist = checklist.filter((d) => d.id !== input.itemId);
    } else {
      throw new BoardError('INVALID_INPUT', `未知的验收清单操作：${input.action}`);
    }

    const now = Date.now();
    db.prepare('UPDATE tasks SET dod_json = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
      JSON.stringify(checklist),
      now,
      taskId
    );
    return checklist;
  });
}

export function submitExecutionReport(db, input, options = {}) {
  const taskId = String(input.taskId || '').trim();
  const summary = String(input.summary || '').trim();
  const verification = String(input.verification || '').trim();

  if (!summary || !verification) {
    throw new BoardError('INVALID_REPORT', '提交执行报告时，改动摘要与验证说明均为必填项。');
  }

  // Pre-check & execute shell quality gates OUTSIDE the SQLite transaction so long builds never hold DB locks.
  const preRow = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!preRow) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
  if (preRow.status !== 'in_progress') {
    throw new BoardError('INVALID_STATE', `仅进行中的任务可提交执行报告（当前状态：${preRow.status}）。`);
  }
  if (preRow.track === 'slow' && !preRow.plan_approved) {
    throw new BoardError('PLAN_NOT_APPROVED', '该任务的修改方案尚未确认，请先提交方案。');
  }

  const preMirrorMap = preRow.worktree_map_json ? JSON.parse(String(preRow.worktree_map_json)) : null;
  const activeWorktreeRoot =
    hasActiveWorktreeMap(preMirrorMap) && preMirrorMap?.rootWorktreeDir && fs.existsSync(preMirrorMap.rootWorktreeDir)
      ? String(preMirrorMap.rootWorktreeDir)
      : '';
  const effectiveWorkingDir = activeWorktreeRoot || String(preRow.workspace_path || '');
  const taskTags = parseTagsJson(preRow.tags_json);
  const projectConfig = loadProjectConfig(String(preRow.workspace_path || ''), activeWorktreeRoot);
  const before = beforeChecks(db, preRow);
  const qualityGates = runProjectQualityGates(projectConfig, effectiveWorkingDir, taskTags);

  const rawGitEvidence = collectWorktreeEvidence(preMirrorMap, {
    taskId,
    workspacePath: String(preRow.workspace_path || ''),
  });
  let combinedDiffText = '';
  for (const entry of rawGitEvidence) {
    const diffRes = getRepoDiff(preMirrorMap, {
      repoRelPath: entry.relPath,
      taskId,
      workspacePath: String(preRow.workspace_path || ''),
      recordedCommits: entry.commits,
    });
    if (diffRes?.diff) {
      combinedDiffText += (combinedDiffText ? '\n' : '') + diffRes.diff;
    }
  }
  const diffRisk = analyzeDiffRisk(combinedDiffText, {
    diffRisk: projectConfig.diffRisk,
    isUiTask: isUiTaggedTask(taskTags),
  });
  if (qualityGates.ran && !qualityGates.requiredPassed) {
    diffRisk.level = 'high';
    diffRisk.reasons.unshift('项目质量门禁执行失败，禁止自动完结');
  }

  const oneLineSummary =
    summary
      .split('\n')
      .map((l) => l.replace(/^[#>*\-\d.\s]+/, '').trim())
      .find(Boolean)
      ?.slice(0, 120) || summary.slice(0, 120);

  const filesCount = diffRisk.filesCount || (Array.isArray(input.files) ? input.files.length : 0);
  const diffSummary = {
    filesChanged: filesCount,
    insertions: diffRisk.additions,
    filesCount,
    additions: diffRisk.additions,
    deletions: diffRisk.deletions,
    findingsCount: diffRisk.findings.length,
    oneLineSummary,
  };

  const howToVerify = Array.isArray(input.howToVerify)
    ? input.howToVerify.map((x) => String(x || '').trim()).filter(Boolean)
    : typeof input.howToVerify === 'string' && input.howToVerify.trim()
      ? input.howToVerify
          .split('\n')
          .map((x) => x.replace(/^[-*•\d.\s]+/, '').trim())
          .filter(Boolean)
      : [];

  const txResult = withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), preRow.version, taskId);
    if (row.status !== 'in_progress') {
      throw new BoardError('INVALID_STATE', `仅进行中的任务可提交执行报告（当前状态：${row.status}）。`);
    }

    if (row.track === 'slow' && !row.plan_approved) {
      throw new BoardError('PLAN_NOT_APPROVED', '该任务的修改方案尚未确认，请先提交方案。');
    }

    const now = Date.now();
    const checklist = JSON.parse(String(row.dod_json || '[]'));
    const inlineCheckIds = input.checkAll
      ? checklist.map((d) => d.id)
      : Array.isArray(input.checkedItemIds)
        ? input.checkedItemIds.map(String)
        : [];
    if (inlineCheckIds.length > 0 && checklist.length > 0) {
      const defaultEvidence = String(input.evidence || verification).replace(/\s+/g, ' ').trim().slice(0, 240);
      const idSet = new Set(inlineCheckIds);
      for (const item of checklist) {
        if (idSet.has(String(item.id)) && !item.checked) {
          item.checked = true;
          item.evidence = defaultEvidence || item.evidence || '已随执行报告验证通过';
          item.checkedBy = 'agent';
          item.checkedAt = now;
        }
      }
    }
    const mirrorMap = row.worktree_map_json ? JSON.parse(String(row.worktree_map_json)) : null;
    const gitEvidence = enrichGitEvidenceWithPatches(
      db,
      taskId,
      String(row.workspace_path || ''),
      mirrorMap,
      rawGitEvidence,
      options.assetsDir
    );
    const lessonsLearned = input.lessonsLearned ? String(input.lessonsLearned).trim() : '';
    const archivedArtifacts = archiveReportArtifacts(
      db,
      input.artifacts,
      row.workspace_path,
      mirrorMap,
      options.assetsDir
    );

    const acceptance = collectProof(db, row, checklist, input, qualityGates, before, now);
    const report = {
      acceptance,
      summary,
      files: Array.isArray(input.files) ? input.files.map(String) : [],
      verification,
      howToVerify,
      artifacts: archivedArtifacts,
      risks: input.risks ? String(input.risks) : '无已知剩余风险',
      lessonsLearned,
      specUpdated: Boolean(input.specUpdated),
      qualityGates,
      diffRisk,
    };

    const runningExec = db
      .prepare("SELECT id FROM executions WHERE task_id = ? AND state = 'running' ORDER BY started_at DESC LIMIT 1")
      .get(taskId);

    if (runningExec) {
      db.prepare(
        `UPDATE executions
         SET state = 'succeeded', report_json = ?, git_stats_json = ?, finished_at = ?
         WHERE id = ?`
      ).run(JSON.stringify(report), JSON.stringify(gitEvidence), now, runningExec.id);
    } else {
      const { modelName } = findRecentConversationAndModel(
        db,
        String(input.conversationId || row.active_conversation_id || ''),
        String(row.workspace_path)
      );
      db.prepare(
        `INSERT INTO executions (id, task_id, conversation_id, agent_role, model_name, state, report_json, git_stats_json, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?)`
      ).run(
        makeShortId('ex'),
        taskId,
        input.conversationId || 'unknown',
        resolveTargetAgentName(row),
        modelName,
        JSON.stringify(report),
        JSON.stringify(gitEvidence),
        now,
        now
      );
    }

    if (input.handoverNote && String(input.handoverNote).trim()) {
      db.prepare(
        `INSERT INTO comments (id, task_id, author, conversation_id, body, delivered, created_at)
         VALUES (?, ?, 'agent', ?, ?, 1, ?)`
      ).run(makeShortId('c'), taskId, input.conversationId || null, String(input.handoverNote).trim(), now);
    }

    let spawnedNextTaskId = null;
    let nextStatus = 'review';
    let nextCronExpr = row.cron_expr;

    if (row.cron_expr) {
      if (row.cron_policy === 'reset_todo') {
        nextStatus = 'pending';
      } else {
        nextCronExpr = null;
        const resetChecklist = checklist.map((d) => ({
          id: d.id,
          text: d.text,
          checked: false,
        }));
        const successor = createTask(db, {
          workspacePath: row.workspace_path,
          title: row.title,
          tags: parseTagsJson(row.tags_json),
          description: row.description,
          prompt: row.prompt,
          specPath: row.spec_path,
          track: row.track,
          modelTier: row.model_tier || 'inherit',
          model: row.model_name || '',
          reasoningEffort: row.reasoning_effort || 'auto',
          priority: row.priority,
          isolationMode: row.isolation_mode,
          checklist: resetChecklist,
          targetConversationId: row.target_conversation_id,
          cronExpr: row.cron_expr,
          cronPolicy: row.cron_policy,
        });
        spawnedNextTaskId = successor.id;
      }
    }

    db.prepare(
      `UPDATE tasks
       SET status = ?,
           dod_json = ?,
           cron_expr = ?,
           lessons_note = CASE WHEN ? != '' THEN ? ELSE lessons_note END,
           risk_level = ?,
           quality_gate_status = ?,
           review_verdict = NULL,
           diff_summary_json = ?,
           active_conversation_id = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      JSON.stringify(checklist),
      nextCronExpr,
      lessonsLearned,
      lessonsLearned,
      diffRisk.level,
      qualityGates.status,
      JSON.stringify(diffSummary),
      now,
      taskId
    );

    if (nextStatus === 'pending') startCycle(db, row);

    return {
      task: getTaskDetail(db, taskId),
      gitEvidence,
      qualityGates,
      diffRisk,
      autoReviewQueued: false,
      autoReviewMode: null,
      autoReviewPrompt: '',
      spawnedNextTaskId,
    };
  });

  let finalResult = txResult;
  if (input.autoComplete && txResult.task.status === 'review') {
    try {
      const compRes = agentCompleteTask(
        db,
        {
          taskId,
          confirmationNote: input.confirmationNote,
          appendLessonToAgents: Boolean(input.appendLessonToAgents),
          lessonText: input.lessonsLearned,
          mergeWorktree: input.mergeWorktree,
          cleanupWorktree: input.cleanupWorktree,
          conversationId: input.conversationId,
        },
        options
      );
      finalResult = {
        ...txResult,
        task: compRes.task,
        autoCompleted: true,
        completedSource: compRes.completedSource,
        mergeOutcome: compRes.mergeOutcome,
        specSyncOutcome: compRes.specSyncOutcome,
      };
    } catch (err) {
      finalResult = {
        ...txResult,
        task: getTaskDetail(db, taskId),
        autoCompleted: false,
        autoCompleteDeferredReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Only trigger auto code review if the task actually remains in `review`
  // (do not trigger redundant code review when `autoComplete` already moved it to `done`).
  const effReviewSettings = resolveEffectiveProjectSettings(db, finalResult.task?.workspacePath || '');
  if (effReviewSettings.enableAutoCodeReview && finalResult.task?.status === 'review') {
    const reviewMode = VALID_AUTO_CODE_REVIEW_MODES.has(effReviewSettings.autoCodeReviewMode)
      ? effReviewSettings.autoCodeReviewMode
      : 'same_session_subagent';
    if (reviewMode === 'same_session_subagent') {
      const taskRow = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
      if (taskRow) {
        finalResult = {
          ...finalResult,
          autoReviewMode: 'same_session_subagent',
          autoReviewPrompt: buildCodeReviewPrompt(db, taskRow),
          autoReviewQueued: false,
        };
      }
    } else {
      try {
        enqueueCodeReviewDispatch(db, taskId);
        finalResult = {
          ...finalResult,
          autoReviewMode: 'new_conversation',
          autoReviewQueued: true,
        };
      } catch {}
    }
  }

  return finalResult;
}

export function flagHumanOrComment(db, input) {
  const taskId = String(input.taskId || '').trim();
  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);

    assertVersion(Number(row.version), input.ifVersion, taskId);
    const now = Date.now();
    if (input.waitingForHuman !== undefined) {
      const flagVal = input.waitingForHuman === null ? null : input.waitingForHuman ? 1 : 0;
      const reason = flagVal === 1 ? String(input.waitingReason || '').trim() : null;
      if (flagVal === 1 && !reason) {
        throw new BoardError('INVALID_INPUT', '标记需人工协助时，请填写需要用户完成的具体操作。');
      }
      db.prepare(
        'UPDATE tasks SET waiting_human = ?, waiting_reason = ?, version = version + 1, updated_at = ? WHERE id = ?'
      ).run(flagVal, reason, now, taskId);
      coordinate(db, row, input);
      if (flagVal === 1) handOff(db,row,reason);
    }

    if (input.comment && String(input.comment).trim()) {
      db.prepare(
        `INSERT INTO comments (id, task_id, author, conversation_id, body, delivered, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      ).run(
        makeShortId('c'),
        taskId,
        input.author || 'agent',
        input.conversationId || null,
        String(input.comment).trim(),
        now
      );
      db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now, taskId);
    }

    return getTaskDetail(db, taskId);
  });
}

export function uiApprovePlan(db, input) {
  const taskId = String(input.taskId || '').trim();
  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);

    if (!row.plan_markdown) {
      throw new BoardError('INVALID_STATE', '该任务尚无已提交的修改方案。');
    }

    const now = Date.now();
    db.prepare(
      `UPDATE tasks
       SET plan_approved = 1, status = 'pending', version = version + 1, updated_at = ?
       WHERE id = ?`
    ).run(now, taskId);

    if (input.feedback && String(input.feedback).trim()) {
      db.prepare(
        `INSERT INTO comments (id, task_id, author, body, delivered, created_at)
         VALUES (?, ?, 'user', ?, 1, ?)`
      ).run(makeShortId('c'), taskId, `【方案确认备注】${String(input.feedback).trim()}`, now);
    }

    let dispatchPrompt = '';
    let dispatchAction = null;
    let queued = false;
    let targetConversationId = null;
    if (input.dispatchNow) {
      const candidateConv =
        input.targetConversationId !== undefined ? input.targetConversationId : row.target_conversation_id;
      const validConv =
        candidateConv && !isSentinelDispatchTarget(candidateConv) && conversationExistsLocally(candidateConv)
          ? String(candidateConv)
          : null;
      const enq = enqueueTaskDispatch(
        db,
        taskId,
        validConv ? 'send_message' : 'new_conversation',
        validConv,
        '',
        '修改方案已通过确认，请按确认后的方案与项目规范完成代码实现与测试验证。',
        { skipQueue: !validConv && Boolean(input.skipQueue) }
      );
      dispatchPrompt = enq.dispatchPrompt;
      dispatchAction = enq.action;
      queued = enq.queued;
      targetConversationId = enq.targetConversationId;
    }

    return {
      task: getTaskDetail(db, taskId),
      dispatchPrompt,
      dispatchAction,
      queued,
      targetConversationId,
    };
  });
}

export function uiCompleteTask(db, input, options = {}) {
  const taskId = String(input.taskId || '').trim();
  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);

    const verifiedHeads = assertCompletion(db, row);
    const checklist = JSON.parse(String(row.dod_json || '[]'));
    const uncheckedCount = checklist.filter((d) => !d.checked).length;
    if (uncheckedCount > 0 && !input.forceIncompleteChecklist) {
      throw new BoardError(
        'CHECKLIST_INCOMPLETE_CONFIRM_REQUIRED',
        `仍有 ${uncheckedCount} 项验收清单未勾选，请确认后再完成验收。`,
        { uncheckedCount }
      );
    }

    let mergeOutcome = null;
    if (row.worktree_map_json) {
      const mirrorMap = JSON.parse(String(row.worktree_map_json));
      mergeOutcome = mergeAndCleanupWorktree(mirrorMap, {
        verifiedHeads,
        merge: input.mergeWorktree !== false,
        cleanupWorktree: input.cleanupWorktree !== false,
        deleteBranch: Boolean(input.deleteBranch),
        taskId,
        taskTitle: String(row.title),
      });

      if (mergeOutcome.conflicts.length > 0) {
        throw new BoardError(
          'MERGE_CONFLICT',
          `合并存在冲突或主目录有未提交修改，任务保持待确认状态：${mergeOutcome.conflicts.map((c) => `${c.repo}: ${c.reason}`).join('; ')}`,
          { conflicts: mergeOutcome.conflicts }
        );
      }

      if (mergeOutcome.capturedSnapshots?.length > 0) {
        persistDiffSnapshotsToLatestExecution(db, taskId, mergeOutcome.capturedSnapshots, options.assetsDir);
      }
    }

    let specSyncOutcome = null;
    const lessonToSave = String(input.lessonText ?? row.lessons_note ?? '').trim();
    if (input.appendLessonToAgents && lessonToSave) {
      specSyncOutcome = appendLessonToAgentsMd(String(row.workspace_path), lessonToSave, taskId);
    }

    const now = Date.now();
    const uiNote = String(input.confirmationNote || '').trim();
    const mergeLabel = hasActiveWorktreeMap(row.worktree_map_json)
      ? input.mergeWorktree !== false
        ? '已合并并清理独立分支'
        : '保留分支未合并'
      : '';
    const specLabel = specSyncOutcome?.updated ? '经验已写入 AGENTS.md' : '';
    const extraParts = [mergeLabel, specLabel, uiNote].filter(Boolean);
    const storedNote = uiNote || mergeLabel || '看板人工确认验收';

    db.prepare(
      `UPDATE tasks
       SET status = 'done',
           lessons_note = CASE WHEN ? != '' THEN ? ELSE lessons_note END,
           completed_source = 'ui',
           completed_note = ?,
           completed_at = ?,
           active_conversation_id = NULL,
           waiting_human = 0,
           waiting_reason = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(lessonToSave, lessonToSave, storedNote, now, now, taskId);

    db.prepare(
      `INSERT INTO comments (id, task_id, author, body, delivered, created_at)
       VALUES (?, ?, 'user', ?, 1, ?)`
    ).run(
      makeShortId('c'),
      taskId,
      `【UI 人工验收】任务已标记完成${extraParts.length > 0 ? `（${extraParts.join('；')}）` : ''}。`,
      now
    );

    return {
      task: getTaskDetail(db, taskId),
      completedSource: 'ui',
      confirmationNote: storedNote,
      mergeOutcome,
      specSyncOutcome,
    };
  });
}

export function getAgentPolicy(db, workspacePath) {
  const eff = resolveEffectiveProjectSettings(db, workspacePath);
  return {
    agentCompletePolicy: eff.agentCompletePolicy,
    allowAgentMergeWorktree: eff.allowAgentMergeWorktree,
  };
}

function agentDecision(db, taskId) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) throw new BoardError('TASK_NOT_FOUND', '未找到任务 ' + taskId);
  return { row, ...getAgentPolicy(db, row.workspace_path) };
}

export function agentApprovePlan(db, input) {
  const taskId = String(input.taskId || '').trim();
  const { agentCompletePolicy: policy } = agentDecision(db, taskId);
  if (policy === 'ui_only') {
    throw new BoardError(
      'AGENT_APPROVE_DISABLED',
      '当前策略为「仅看板人工验收」(ui_only)，不允许 Agent 代为批准方案。请提示用户在 Taskboard 看板中点击「确认方案」，或在设置中调整「Agent 验收与确认策略」。'
    );
  }

  const rawNote = typeof input.confirmationNote === 'string' ? input.confirmationNote.trim() : '';
  const feedback = String(input.feedback || '').trim();

  if (rawNote.length < 2) {
    throw new BoardError(
      'CONFIRMATION_NOTE_REQUIRED',
      '请先取得用户对当前方案的明确同意，并在 confirmationNote 记录确认依据。'
    );
  }

  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);

    if (!row.plan_markdown) {
      throw new BoardError('INVALID_STATE', '该任务尚无已提交的修改方案，请先调用 taskboard_submit_plan。');
    }
    if (Number(row.plan_approved)) {
      throw new BoardError('ALREADY_APPROVED', `任务 ${taskId} 的修改方案已确认（当前状态：${row.status}）。`);
    }
    if (row.status !== 'review' && row.status !== 'in_progress') {
      throw new BoardError(
        'INVALID_STATE',
        `仅「待确认」(review) 或「进行中」(in_progress) 且方案未确认的任务可批准方案（当前状态：${row.status}）。`
      );
    }

    const now = Date.now();
    const effectiveNote = rawNote;
    const nextStatus = row.status === 'in_progress' ? 'in_progress' : 'pending';

    db.prepare(
      `UPDATE tasks
       SET plan_approved = 1,
           status = ?,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(nextStatus, now, taskId);

    const commentBody = feedback
      ? `【Agent 代为确认方案】${effectiveNote}\n补充备注：${feedback}`
      : `【Agent 代为确认方案】${effectiveNote}`;

    db.prepare(
      `INSERT INTO comments (id, task_id, author, conversation_id, body, delivered, created_at)
       VALUES (?, ?, 'agent', ?, ?, 1, ?)`
    ).run(makeShortId('c'), taskId, input.conversationId || null, commentBody, now);

    return {
      task: getTaskDetail(db, taskId),
      confirmationNote: effectiveNote,
      policy,
    };
  });
}

export function agentCompleteTask(db, input, options = {}) {
  const taskId = String(input.taskId || '').trim();
  const { row, allowAgentMergeWorktree, agentCompletePolicy: policy } = agentDecision(db, taskId);
  if (policy === 'ui_only') {
    throw new BoardError(
      'AGENT_COMPLETE_DISABLED',
      '当前策略为「仅看板人工验收」(ui_only)，不允许 Agent 完结任务。请提示用户在 Taskboard 看板中点击验收，或在设置中调整「Agent 验收与确认策略」。'
    );
  }

  const rawNote = typeof input.confirmationNote === 'string' ? input.confirmationNote.trim() : '';

  if (policy === 'chat_confirmed' && rawNote.length < 2) {
    throw new BoardError(
      'CONFIRMATION_NOTE_REQUIRED',
      '当前策略为「对话确认后允许 Agent 验收」(chat_confirmed)，调用 taskboard_complete 必须填写 confirmationNote（记录用户在对话中的明确确认依据）。'
    );
  }

  assertVersion(Number(row.version), input.ifVersion, taskId);

  if (row.status !== 'review') {
    throw new BoardError(
      'INVALID_STATE',
      `仅「待确认」(review) 状态的任务可由 Agent 调用 taskboard_complete（当前状态：${row.status}）。请先完成验证并调用 taskboard_submit_report。`
    );
  }
  if (row.track === 'slow' && !Number(row.plan_approved)) {
    throw new BoardError(
      'PLAN_NOT_APPROVED',
      '该任务当前处于「方案待确认」阶段，尚未批准方案并完成代码执行，请先调用 taskboard_approve_plan 或由用户在看板确认方案。'
    );
  }

  const automatic = policy === 'auto_on_pass' && rawNote.length < 2;
  const verifiedHeads = assertCompletion(db, row, { automatic });
  const latestSucceededReport = db
    .prepare(
      "SELECT id, report_json FROM executions WHERE task_id = ? AND state = 'succeeded' AND report_json IS NOT NULL ORDER BY finished_at DESC LIMIT 1"
    )
    .get(taskId);
  if (!latestSucceededReport) {
    throw new BoardError(
      'EXECUTION_REPORT_REQUIRED',
      '该任务尚未提交成功状态的执行报告，请先调用 taskboard_submit_report 提交改动摘要与验证结果后再验收。'
    );
  }

  let parsedLatestReport = null;
  try {
    parsedLatestReport = JSON.parse(String(latestSucceededReport.report_json || '{}'));
  } catch {}
  if (parsedLatestReport?.qualityGates?.ran && parsedLatestReport.qualityGates.requiredPassed === false) {
    const failedNames = (parsedLatestReport.qualityGates.results || [])
      .filter((r) => r.required && !r.passed)
      .map((r) => r.name || r.id)
      .join(', ');
    throw new BoardError(
      'QUALITY_GATE_FAILED',
      `项目质量门禁未通过（${failedNames || '必需门禁失败'}），不允许 Agent 完结任务。请先修复门禁报错后重新提交执行报告。`
    );
  }

  const checklist = JSON.parse(String(row.dod_json || '[]'));
  const unchecked = checklist.filter((d) => !d.checked);
  if (unchecked.length > 0) {
    throw new BoardError(
      'CHECKLIST_INCOMPLETE',
      `仍有 ${unchecked.length} 项验收清单未勾选（${unchecked.map((d) => d.id).join(', ')}），Agent 验收不允许跳过未勾选检查项。`,
      { uncheckedCount: unchecked.length, uncheckedIds: unchecked.map((d) => d.id) }
    );
  }

  let completedSource = 'agent_confirmed';
  let effectiveNote = rawNote;
  if (policy === 'auto_on_pass') {
    if (rawNote.length >= 2) {
      completedSource = 'agent_confirmed';
      effectiveNote = rawNote;
    } else if (isUiTaggedTask(row.tags_json)) {
      throw new BoardError(
        'UI_HUMAN_REVIEW_REQUIRED',
        '当前任务带有 UI 标签，自动验收模式下仍保留在「待确认」列等待人工看图或交互确认（若用户已在对话中明确确认视觉效果，请传入 confirmationNote 后再调用 taskboard_complete）。'
      );
    } else if (row.risk_level === 'high' || row.review_verdict === 'request_changes') {
      throw new BoardError(
        'HIGH_RISK_HUMAN_REVIEW_REQUIRED',
        '当前任务被评估为高风险或 AI 独立复审建议修改，自动验收模式下保留在「待确认」列等待人工确认（若用户已明确确认通过，请传入 confirmationNote 后再调用 taskboard_complete）。'
      );
    } else if (row.track === 'fast' || checklist.length > 0) {
      completedSource = 'agent_auto';
      effectiveNote =
        checklist.length > 0
          ? `自动验收通过（非 UI 任务，执行报告已提交且 ${checklist.length}/${checklist.length} 项验收清单全绿）`
          : '自动验收通过（非 UI 任务，执行报告与验证均已通过）';
    } else {
      throw new BoardError(
        'CONFIRMATION_NOTE_REQUIRED',
        '该任务为先确认方案 (slow) 且未配置验收清单，自动验收模式下需填写 confirmationNote 记录用户确认依据。'
      );
    }
  }

  const mirrorMap = row.worktree_map_json ? JSON.parse(String(row.worktree_map_json)) : null;
  const activeWorktree = hasActiveWorktreeMap(mirrorMap);
  let mergeOutcome = null;

  if (activeWorktree) {
    if (!allowAgentMergeWorktree) {
      throw new BoardError(
        'WORKTREE_MERGE_NOT_ALLOWED',
        '当前任务绑定了独立 Git Worktree 分支目录，且设置中「允许 Agent 自动合并 Worktree」为关闭状态。请提示用户在看板中点击「合并分支并完成」，或在设置页开启该开关后再由 Agent 验收。'
      );
    }

    mergeOutcome = mergeAndCleanupWorktree(mirrorMap, {
      verifiedHeads,
      merge: input.mergeWorktree !== false,
      cleanupWorktree: input.cleanupWorktree !== false,
      deleteBranch: Boolean(input.deleteBranch),
      taskId,
      taskTitle: String(row.title),
    });

    if (mergeOutcome.conflicts.length > 0) {
      const conflictSummary = mergeOutcome.conflicts.map((c) => `${c.repo}: ${c.reason}`).join('; ');
      const waitingReason = `Agent 自动合并分支遇冲突，已保持待确认状态，请人工处理：${conflictSummary}`;
      const conflictNow = Date.now();
      withTransaction(db, () => {
        db.prepare(
          `UPDATE tasks
           SET status = 'review',
               waiting_human = 1,
               waiting_reason = ?,
               active_conversation_id = NULL,
               version = version + 1,
               updated_at = ?
           WHERE id = ?`
        ).run(waitingReason, conflictNow, taskId);
        db.prepare(
          `INSERT INTO comments (id, task_id, author, conversation_id, body, delivered, created_at)
           VALUES (?, ?, 'agent', ?, ?, 1, ?)`
        ).run(
          makeShortId('c'),
          taskId,
          input.conversationId || null,
          `【自动合并受阻】${waitingReason}`,
          conflictNow
        );
      });

      throw new BoardError('MERGE_CONFLICT', waitingReason, {
        conflicts: mergeOutcome.conflicts,
        waitingHuman: true,
      });
    }
  }

  return withTransaction(db, () => {
    const freshRow = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!freshRow) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(freshRow.version), row.version, taskId);
    if (!activeWorktree) assertCompletion(db, freshRow, { automatic });

    let specSyncOutcome = null;
    if (mergeOutcome?.capturedSnapshots?.length > 0) {
      persistDiffSnapshotsToLatestExecution(db, taskId, mergeOutcome.capturedSnapshots, options.assetsDir);
    }
    const lessonToSave = String(input.lessonText ?? freshRow.lessons_note ?? '').trim();
    if (input.appendLessonToAgents && lessonToSave) {
      specSyncOutcome = appendLessonToAgentsMd(String(freshRow.workspace_path), lessonToSave, taskId);
    }

    const now = Date.now();
    db.prepare(
      `UPDATE tasks
       SET status = 'done',
           lessons_note = CASE WHEN ? != '' THEN ? ELSE lessons_note END,
           completed_source = ?,
           completed_note = ?,
           completed_at = ?,
           active_conversation_id = NULL,
           waiting_human = 0,
           waiting_reason = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(lessonToSave, lessonToSave, completedSource, effectiveNote, now, now, taskId);

    const sourceTag = completedSource === 'agent_auto' ? '【Agent 自动验收】' : '【Agent 代为确认验收】';
    const extraParts = [];
    if (activeWorktree && mergeOutcome) {
      extraParts.push(input.mergeWorktree !== false ? '已合并并清理 Worktree 分支' : '已清理 Worktree');
    }
    if (specSyncOutcome?.updated) {
      extraParts.push('经验已写入 AGENTS.md');
    }
    const suffix = extraParts.length > 0 ? `（${extraParts.join('；')}）` : '';

    db.prepare(
      `INSERT INTO comments (id, task_id, author, conversation_id, body, delivered, created_at)
       VALUES (?, ?, 'agent', ?, ?, 1, ?)`
    ).run(makeShortId('c'), taskId, input.conversationId || null, `${sourceTag}${effectiveNote}${suffix}`, now);

    return {
      task: getTaskDetail(db, taskId),
      completedSource,
      confirmationNote: effectiveNote,
      policy,
      mergeOutcome,
      specSyncOutcome,
    };
  });
}

export function uiRejectWithFeedback(db, input) {
  const prefs = getPreferences(db);
  const taskId = String(input.taskId || '').trim();
  const reason = String(input.reason || '').trim();
  if (!reason) {
    throw new BoardError('INVALID_INPUT', '请输入修改意见或留言内容。');
  }

  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);
    assertVersion(Number(row.version), input.ifVersion, taskId);

    if (input.wakeAgent && prefs.enableDependencies && prefs.gateRejectWake) {
      const depCheck = checkDependenciesMet(db, taskId);
      if (!depCheck.met) {
        throw new BoardError('DEPENDENCIES_UNMET', '前置依赖任务尚未完成，请先完成前置任务后再继续执行。');
      }
    }

    const now = Date.now();
    const wasPlanReview = isAwaitingPlanApproval(row);

    db.prepare(
      `INSERT INTO comments (id, task_id, author, body, delivered, created_at)
       VALUES (?, ?, 'user', ?, ?, ?)`
    ).run(makeShortId('c'), taskId, `【修改意见】${reason}`, input.wakeAgent ? 0 : 1, now);

    const nextDesc = input.syncToDescription
      ? `${String(row.description || '').trimEnd()}\n\n### 需求补充说明 (${new Date(now).toISOString().slice(0, 10)})\n- ${reason}`
      : String(row.description || '');

    let specSyncOutcome = null;
    if (input.appendRuleToAgents) {
      const ruleText = String(input.ruleText || reason).trim();
      if (ruleText) {
        specSyncOutcome = appendLessonToAgentsMd(String(row.workspace_path), ruleText, taskId);
      }
    }

    db.prepare(
      `UPDATE tasks
       SET status = 'pending',
           description = ?,
           plan_approved = CASE WHEN ? THEN 0 ELSE plan_approved END,
           review_verdict = NULL,
           active_conversation_id = NULL,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(nextDesc, wasPlanReview ? 1 : 0, now, taskId);

    let dispatchId = null;
    let dispatchPrompt = '';
    let dispatchAction = null;
    let queued = false;
    let targetConversationId = null;
    if (input.wakeAgent) {
      const lastExec = db
        .prepare('SELECT conversation_id FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
        .get(taskId);
      const explicitConv =
        input.targetConversationId && !isSentinelDispatchTarget(input.targetConversationId)
          ? String(input.targetConversationId)
          : '';
      const rowPinnedConv =
        row.target_conversation_id && !isSentinelDispatchTarget(row.target_conversation_id)
          ? String(row.target_conversation_id)
          : '';
      const candidateConv =
        explicitConv ||
        (input.forceNewConversation
          ? null
          : rowPinnedConv ||
            (lastExec?.conversation_id && !String(lastExec.conversation_id).startsWith('conv-')
              ? String(lastExec.conversation_id)
              : null));
      const targetConv = candidateConv && conversationExistsLocally(candidateConv) ? candidateConv : null;
      const specReminder = row.spec_path
        ? `如果本次调整改变了需求边界或接口契约，请一并同步更新项目的 ${row.spec_path}。`
        : '';
      const enq = enqueueTaskDispatch(
        db,
        taskId,
        targetConv ? 'send_message' : 'new_conversation',
        targetConv,
        '',
        `收到修改意见：${reason} ${specReminder}`,
        { skipQueue: !targetConv && Boolean(input.skipQueue) }
      );
      dispatchId = enq.queueId;
      dispatchPrompt = enq.dispatchPrompt;
      dispatchAction = enq.action;
      queued = enq.queued;
      targetConversationId = enq.targetConversationId;
    }

    return {
      task: getTaskDetail(db, taskId),
      dispatchId,
      dispatchPrompt,
      dispatchAction,
      queued,
      targetConversationId,
      specSyncOutcome,
    };
  });
}

const VALID_REVIEW_VERDICTS = new Set(['approve', 'request_changes', 'comment']);
const VALID_ISSUE_SEVERITIES = new Set(['blocker', 'major', 'minor']);

export function submitCodeReview(db, input) {
  const taskId = String(input.taskId || '').trim();
  const verdict = String(input.verdict || '').trim().toLowerCase();
  const summary = String(input.summary || '').trim();

  if (!VALID_REVIEW_VERDICTS.has(verdict)) {
    throw new BoardError('INVALID_INPUT', '复审结论 verdict 仅支持 approve / request_changes / comment。');
  }
  if (!summary) {
    throw new BoardError('INVALID_INPUT', '请填写代码复审总结（summary）。');
  }

  const issues = Array.isArray(input.issues)
    ? input.issues
        .filter((it) => it && typeof it === 'object' && String(it.message || '').trim())
        .slice(0, 30)
        .map((it) => ({
          severity: VALID_ISSUE_SEVERITIES.has(String(it.severity || '').toLowerCase())
            ? String(it.severity).toLowerCase()
            : 'major',
          file: String(it.file || '').trim(),
          line: it.line ? Number(it.line) : undefined,
          message: String(it.message).trim(),
          suggestion: String(it.suggestion || '').trim(),
        }))
    : [];

  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);

    const now = Date.now();
    const codeReview = {
      verdict,
      summary,
      issues,
      reviewer: String(input.reviewer || 'code-reviewer'),
      conversationId: input.conversationId ? String(input.conversationId) : null,
      reviewedAt: now,
    };

    const latestExec = db
      .prepare('SELECT id, report_json FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(taskId);
    if (latestExec) {
      let reportObj = {};
      try {
        reportObj = latestExec.report_json ? JSON.parse(String(latestExec.report_json)) : {};
      } catch {}
      reportObj.codeReview = codeReview;
      db.prepare('UPDATE executions SET report_json = ? WHERE id = ?').run(JSON.stringify(reportObj), latestExec.id);
    }

    const nextRisk = verdict === 'request_changes' ? 'high' : row.risk_level || null;
    db.prepare(
      `UPDATE tasks
       SET review_verdict = ?,
           risk_level = ?,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(verdict, nextRisk, now, taskId);

    const verdictLabel =
      verdict === 'approve' ? '通过' : verdict === 'request_changes' ? '建议修改' : '补充意见';
    const issueCountText = issues.length > 0 ? `（指出 ${issues.length} 个问题）` : '';
    db.prepare(
      `INSERT INTO comments (id, task_id, author, conversation_id, body, delivered, created_at)
       VALUES (?, ?, 'agent', ?, ?, 1, ?)`
    ).run(
      makeShortId('c'),
      taskId,
      input.conversationId || null,
      `【AI 独立复审：${verdictLabel}${issueCountText}】${summary}`,
      now
    );

    return {
      task: getTaskDetail(db, taskId),
      codeReview,
    };
  });
}

export function buildCodeReviewPrompt(db, row) {
  const prefs = getPreferences(db);
  const ws = String(row.workspace_path || '');
  const specHint = row.spec_path ? `（关联项目规范：${row.spec_path}）` : '';
  const specLine = row.spec_path ? `\n规范：${row.spec_path}` : '';
  const reviewTpl =
    String(prefs.dispatchPromptCodeReview || '').trim() || DEFAULT_DISPATCH_PROMPT_TEMPLATES.codeReview;
  return renderDispatchPromptTemplate(reviewTpl, {
    taskId: row.id,
    title: row.title || '',
    workspacePath: ws,
    specPath: row.spec_path || '',
    specHint,
    specLine,
  });
}

export function enqueueCodeReviewDispatch(db, taskId, options = {}) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(String(taskId || '').trim());
  if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);

  const prefs = getPreferences(db);
  const ws = String(row.workspace_path || '');
  const dispatchPrompt = buildCodeReviewPrompt(db, row);

  const rawOptTarget = String(options.targetConversationId || '').trim();
  const explicitDispatcher = rawOptTarget === '__DISPATCHER__';
  let wantsProjectNew = rawOptTarget === '__PROJECT_NEW__';
  let effectiveTarget =
    rawOptTarget && !isSentinelDispatchTarget(rawOptTarget) && conversationExistsLocally(rawOptTarget)
      ? rawOptTarget
      : null;

  // When caller did not explicitly pin a target, honor the project's dispatch target
  // so auto code review opens inside the target project rather than leaking to dispatcher.
  if (!rawOptTarget) {
    const projectConfig = loadProjectConfig(ws);
    const effReviewDispatch = resolveEffectiveProjectSettings(db, ws);
    const effTarget = effReviewDispatch.defaultDispatchTarget || 'project';
    if (effTarget === 'project') {
      const defConv = effReviewDispatch.defaultConversationId || projectConfig.defaultConversationId;
      if (defConv && conversationExistsLocally(defConv)) {
        effectiveTarget = String(defConv);
      } else {
        wantsProjectNew = true;
      }
    }
  }

  if (!effectiveTarget && options.skipQueue) {
    return {
      queueId: null,
      queued: false,
      action: 'host_new_conversation',
      targetConversationId: null,
      dispatchPrompt,
    };
  }

  const storedTarget = effectiveTarget || (!explicitDispatcher && wantsProjectNew ? '__PROJECT_NEW__' : null);
  const effectiveAction = effectiveTarget ? 'send_message' : 'new_conversation';
  const now = Date.now();
  const res = db
    .prepare(
      `INSERT INTO dispatch_queue (action, task_id, workspace_path, target_conversation_id, prompt, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
    )
    .run(effectiveAction, row.id, ws, storedTarget, dispatchPrompt, now, now);

  return {
    queueId: Number(res.lastInsertRowid),
    queued: true,
    action: effectiveAction,
    targetConversationId: storedTarget,
    dispatchPrompt,
  };
}

function uiCompleteTaskIdsSequentially(db, taskIds, opts = {}, extraOptions = {}) {
  const mergeWorktree = opts.mergeWorktree !== false;
  const forceIncompleteChecklist = opts.forceIncompleteChecklist !== false;
  const confirmationNote = String(opts.confirmationNote || '').trim();
  const completedIds = [];
  const skippedIds = [];
  const failed = [];

  for (const id of taskIds) {
    const row = db.prepare('SELECT id, title, status, plan_markdown, plan_approved FROM tasks WHERE id = ?').get(id);
    if (!row || row.status === 'done' || row.status === 'archived' || isAwaitingPlanApproval(row)) {
      skippedIds.push(id);
      continue;
    }
    try {
      uiCompleteTask(
        db,
        {
          taskId: id,
          mergeWorktree,
          cleanupWorktree: true,
          forceIncompleteChecklist,
          confirmationNote: confirmationNote || (mergeWorktree ? '批量验收并合并分支' : '批量标记完成（不合并）'),
        },
        extraOptions
      );
      completedIds.push(id);
    } catch (err) {
      failed.push({
        taskId: id,
        title: String(row.title || ''),
        code: err?.code || 'COMPLETE_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    affected: completedIds.length,
    completedCount: completedIds.length,
    completedIds,
    skippedIds,
    failed,
  };
}

export function uiCompleteModuleReviewTasks(db, input = {}, options = {}) {
  const rawModule = String(input.module ?? '').trim();
  if (!rawModule) {
    throw new BoardError('INVALID_INPUT', '请指定要批量验收的模块名称。');
  }
  const clauses = ["status = 'review'"];
  const params = [];

  if (input.workspacePath && input.workspacePath !== '__ALL__') {
    const resolved = resolveWorkspaceForSession(db, input.workspacePath, input.conversationId);
    if (resolved) {
      clauses.push('workspace_path = ?');
      params.push(path.resolve(resolved));
    }
  }

  if (rawModule === '__UNASSIGNED__') {
    clauses.push("COALESCE(module, '') = ''");
  } else {
    clauses.push("LOWER(COALESCE(module, '')) = LOWER(?)");
    params.push(normalizeModuleName(rawModule));
  }

  const rows = db
    .prepare(
      `SELECT id, title, status, plan_markdown, plan_approved, tags_json
       FROM tasks
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at ASC, id ASC`
    )
    .all(...params);

  const selected = Array.isArray(input.taskIds) ? new Set(input.taskIds.map(String)) : null;
  if (selected) {
    const eligible = new Set(listOverviewTasks(db, input).filter(t => t.batchReviewEligible).map(t => t.id));
    if ([...selected].some(id => !eligible.has(id))) {
      throw new BoardError('REVIEW_CHANGED', '任务状态或验收条件已变更，请刷新总览后重新确认。');
    }
  }
  const excludeUi = Boolean(input.excludeUi);
  const candidateIds = [];
  let skippedUiCount = 0;

  for (const row of rows) {
    if (selected && !selected.has(row.id)) continue;
    if (isAwaitingPlanApproval(row)) continue;
    if (excludeUi && isUiTaggedTask(row.tags_json)) {
      skippedUiCount += 1;
      continue;
    }
    candidateIds.push(String(row.id));
  }

  const label = rawModule === '__UNASSIGNED__' ? '未分组' : rawModule;
  const mergeWorktree = input.mergeWorktree !== false;
  const batchRes = uiCompleteTaskIdsSequentially(
    db,
    candidateIds,
    {
      mergeWorktree,
      forceIncompleteChecklist: input.forceIncompleteChecklist !== false,
      confirmationNote: `按模块一键批量验收（${label}${mergeWorktree ? '，合并分支' : '，不合并'}）`,
    },
    options
  );

  return {
    module: label,
    totalMatched: candidateIds.length,
    skippedUiCount,
    ...batchRes,
  };
}

export function uiBatchOperate(db, input, options = {}) {
  const ids = Array.isArray(input.taskIds) ? input.taskIds.map(String) : [];
  if (ids.length === 0) return { affected: 0 };
  const op = String(input.operation || '');
  if (op === 'complete_merge' || op === 'complete_no_merge') {
    return uiCompleteTaskIdsSequentially(
      db,
      ids,
      {
        mergeWorktree: op === 'complete_merge',
        forceIncompleteChecklist: true,
        confirmationNote: op === 'complete_merge' ? '看板批量勾选一键验收合并' : '看板批量勾选直接标记完成',
      },
      options
    );
  }
  const now = Date.now();

  return withTransaction(db, () => {
    let affected = 0;
    for (const id of ids) {
      const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
      if (!row) continue;

      const isMovePending = op === 'move_pending' || op === 'move_todo';
      if (row.status === 'in_progress' && (op === 'archive' || op === 'delete' || isMovePending)) {
        db.prepare(
          "UPDATE executions SET state = 'canceled', finished_at = ? WHERE task_id = ? AND state = 'running'"
        ).run(now, id);
      }

      if (op === 'archive') {
        db.prepare(
          "UPDATE tasks SET status = 'archived', active_conversation_id = NULL, version = version + 1, updated_at = ? WHERE id = ?"
        ).run(now, id);
        affected += 1;
      } else if (op === 'delete') {
        db.prepare('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_id = ?').run(id, id);
        db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
        affected += 1;
      } else if (op === 'set_priority' && VALID_PRIORITIES.has(input.priority)) {
        db.prepare('UPDATE tasks SET priority = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
          input.priority,
          now,
          id
        );
        affected += 1;
      } else if (isMovePending) {
        startCycle(db, row);
        db.prepare(
          "UPDATE tasks SET status = 'pending', active_conversation_id = NULL, version = version + 1, updated_at = ? WHERE id = ?"
        ).run(now, id);
        affected += 1;
      }
    }
    return { affected };
  });
}

export function listTemplates(db) {
  return db
    .prepare('SELECT * FROM task_templates ORDER BY builtin DESC, category ASC, updated_at DESC')
    .all()
    .map((r) => {
      const mName = canonicalizeModelId(r.model_name || '');
      const mTier = r.model_tier || 'inherit';
      const effort = normalizeEffortValue(r.reasoning_effort || 'auto');
      const effShort = effort !== 'auto' ? EFFORT_SHORT_LABELS[effort] || effort : '';
      const baseDisplay = mName ? formatModelLabel(mName) : '自动';
      const modelDisplay = effShort ? `${baseDisplay} · ${effShort}` : baseDisplay;
      return {
        id: r.id,
        name: r.name,
        summary: r.summary || '',
        category: r.category,
        track: r.track,
        modelTier: mTier,
        modelName: mName,
        reasoningEffort: effort,
        modelSelectValue: encodeModelSelectValue(mTier, mName),
        modelDisplay,
        priority: r.priority,
        isolationMode: r.isolation_mode,
        titlePrefix: r.title_prefix,
        description: r.description,
        prompt: r.prompt,
        checklist: JSON.parse(String(r.dod_json || '[]')),
        tags: parseTagsJson(r.tags_json),
        builtin: Boolean(r.builtin),
        customized: Boolean(r.customized),
      };
    });
}

export function saveTemplate(db, input) {
  const existing = input.id
    ? db.prepare('SELECT id, builtin FROM task_templates WHERE id = ?').get(String(input.id))
    : null;
  const isBuiltinEdit = Boolean(existing && existing.builtin);
  const id = existing ? String(existing.id) : makeShortId('tpl');
  const name = String(input.name || '').trim();
  if (!name) throw new BoardError('INVALID_INPUT', '模板名称不能为空。');
  const checklist = Array.isArray(input.checklist)
    ? input.checklist.map((x) => String(x).trim()).filter(Boolean)
    : [];
  const tags = normalizeTags(input.tags);
  const normModel = normalizeModelSelection(
    input.model ?? input.modelSelect ?? input.modelName,
    input.modelTier,
    '',
    'inherit',
    input.reasoningEffort ?? input.effort,
    'auto'
  );
  const now = Date.now();
  db.prepare(
    `INSERT INTO task_templates
     (id, name, summary, category, track, model_tier, model_name, reasoning_effort, priority, isolation_mode, title_prefix, description, prompt, dod_json, tags_json, builtin, customized, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       summary = excluded.summary,
       category = excluded.category,
       track = excluded.track,
       model_tier = excluded.model_tier,
       model_name = excluded.model_name,
       reasoning_effort = excluded.reasoning_effort,
       priority = excluded.priority,
       isolation_mode = excluded.isolation_mode,
       title_prefix = excluded.title_prefix,
       description = excluded.description,
       prompt = excluded.prompt,
       dod_json = excluded.dod_json,
       tags_json = excluded.tags_json,
       customized = excluded.customized,
       updated_at = excluded.updated_at`
  ).run(
    id,
    name,
    String(input.summary || '').trim(),
    String(input.category || '自定义').trim() || '自定义',
    VALID_TRACKS.has(input.track) ? input.track : 'fast',
    VALID_MODEL_TIERS.has(normModel.modelTier) ? normModel.modelTier : 'inherit',
    normModel.modelName || '',
    normModel.reasoningEffort || 'auto',
    VALID_PRIORITIES.has(input.priority) ? input.priority : 'normal',
    VALID_ISOLATION.has(input.isolationMode) ? input.isolationMode : 'worktree',
    String(input.titlePrefix || ''),
    String(input.description || ''),
    String(input.prompt || ''),
    JSON.stringify(checklist),
    JSON.stringify(tags),
    isBuiltinEdit ? 1 : 0,
    isBuiltinEdit ? 1 : 0,
    now
  );
  return listTemplates(db);
}

export function resetTemplate(db, templateId = '') {
  const targetId = String(templateId || '').trim();
  const targets =
    !targetId || targetId === 'all'
      ? BUILTIN_TEMPLATES
      : BUILTIN_TEMPLATES.filter((t) => t.id === targetId);
  if (targets.length === 0) {
    throw new BoardError('INVALID_INPUT', '未找到对应的默认模板，无法恢复默认。');
  }
  const now = Date.now();
  const upsert = db.prepare(
    `INSERT INTO task_templates
     (id, name, summary, category, track, model_tier, model_name, reasoning_effort, priority, isolation_mode, title_prefix, description, prompt, dod_json, tags_json, builtin, customized, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       summary = excluded.summary,
       category = excluded.category,
       track = excluded.track,
       model_tier = excluded.model_tier,
       model_name = excluded.model_name,
       reasoning_effort = excluded.reasoning_effort,
       priority = excluded.priority,
       isolation_mode = excluded.isolation_mode,
       title_prefix = excluded.title_prefix,
       description = excluded.description,
       prompt = excluded.prompt,
       dod_json = excluded.dod_json,
       tags_json = excluded.tags_json,
       builtin = 1,
       customized = 0,
       updated_at = excluded.updated_at`
  );
  withTransaction(db, () => {
    for (const tpl of targets) {
      upsert.run(
        tpl.id,
        tpl.name,
        tpl.summary,
        tpl.category,
        tpl.track,
        tpl.model_tier,
        tpl.model_name || '',
        tpl.reasoning_effort || 'auto',
        tpl.priority,
        tpl.isolation_mode,
        tpl.title_prefix,
        tpl.description,
        tpl.prompt,
        tpl.dod_json,
        tpl.tags_json || '[]',
        now
      );
    }
  });
  return listTemplates(db);
}

export function deleteTemplate(db, templateId) {
  db.prepare('DELETE FROM task_templates WHERE id = ? AND builtin = 0').run(String(templateId));
  return listTemplates(db);
}

export function exportFullBackup(db, options = {}) {
  const connectorData = exportConnectorsForBackup(db, options.dataDir || '');
  return {
    schema: 'taskboard-backup-v10',
    features: db.prepare('SELECT * FROM feature_records').all(),
    exportedAt: Date.now(),
    preferences: getPreferences(db),
    projectPreferences: getProjectPreferencesMap(db),
    tagCatalog: getTagCatalog(db),
    templates: db.prepare('SELECT * FROM task_templates WHERE builtin = 0 OR customized = 1').all(),
    tasks: db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all(),
    acceptance: db.prepare('SELECT * FROM task_acceptance').all(),
    dependencies: db.prepare('SELECT * FROM task_dependencies').all(),
    comments: db.prepare('SELECT * FROM comments ORDER BY created_at ASC').all(),
    executions: db.prepare('SELECT * FROM executions ORDER BY started_at ASC').all(),
    externalConnections: connectorData.externalConnections,
    externalItems: connectorData.externalItems,
  };
}

export function importFullBackup(db, payload, options = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.tasks)) {
    throw new BoardError('INVALID_BACKUP', '备份文件格式无效（缺少 tasks 数组）。');
  }
  const existingIds = new Set(db.prepare('SELECT id FROM tasks').all().map((r) => String(r.id)));
  const toInsert = payload.tasks.filter((t) => t?.id && !existingIds.has(String(t.id)));
  const toUpdate = payload.tasks.filter((t) => t?.id && existingIds.has(String(t.id)));

  if (options.previewOnly) {
    return {
      previewOnly: true,
      featureCount: Array.isArray(payload.features) ? consolidateFeatureRows(payload.features).length : 0,
      connectionCount: Array.isArray(payload.externalConnections) ? payload.externalConnections.length : 0,
      externalItemCount: Array.isArray(payload.externalItems) ? payload.externalItems.length : 0,
      total: payload.tasks.length,
      newCount: toInsert.length,
      overwriteCount: toUpdate.length,
    };
  }

  return withTransaction(db, () => {
    if (payload.preferences && typeof payload.preferences === 'object') {
      savePreferences(db, payload.preferences);
    }
    if (payload.projectPreferences && typeof payload.projectPreferences === 'object' && !Array.isArray(payload.projectPreferences)) {
      for (const [ws, ov] of Object.entries(payload.projectPreferences)) {
        if (ws && ov && typeof ov === 'object') {
          try {
            saveProjectPreferences(db, ws, ov);
          } catch {}
        }
      }
    }
    if (Array.isArray(payload.tagCatalog)) {
      const cleaned = [];
      const seen = new Set();
      for (const item of payload.tagCatalog) {
        const name = normalizeTagName(item?.name);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        cleaned.push({ name, color: normalizeTagColor(item?.color) });
      }
      if (cleaned.length > 0) writeTagCatalog(db, cleaned);
    }
    const upsertTask = db.prepare(
      `INSERT INTO tasks (
        id, workspace_path, module, title, description, prompt, spec_path, lessons_note, track, model_tier, model_name, reasoning_effort, status, priority,
        isolation_mode, branch_name, worktree_map_json, plan_markdown, plan_approved,
        dod_json, tags_json, waiting_human, waiting_reason, completed_source, completed_note, completed_at, cron_expr, cron_policy, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        module = excluded.module,
        title = excluded.title,
        description = excluded.description,
        prompt = excluded.prompt,
        spec_path = excluded.spec_path,
        lessons_note = excluded.lessons_note,
        model_tier = excluded.model_tier,
        model_name = excluded.model_name,
        reasoning_effort = excluded.reasoning_effort,
        status = excluded.status,
        priority = excluded.priority,
        dod_json = excluded.dod_json,
        tags_json = excluded.tags_json,
        completed_source = excluded.completed_source,
        completed_note = excluded.completed_note,
        completed_at = excluded.completed_at,
        updated_at = excluded.updated_at`
    );
    const restoreSource = db.prepare(
      'UPDATE tasks SET external_source_id = ?, external_key = ?, remote_status = ? WHERE id = ?'
    );
    for (const t of payload.tasks) {
      if (!t?.id || !t?.workspace_path || !t?.title) continue;
      const completedSource = VALID_COMPLETED_SOURCES.has(t.completed_source) ? t.completed_source : null;
      const mod = normalizeModuleName(t.module || '') || inferTaskModule(t.id, t.spec_path);
      upsertTask.run(
        t.id,
        t.workspace_path,
        mod,
        t.title,
        t.description || '',
        t.prompt || '',
        t.spec_path || null,
        t.lessons_note || null,
        t.track || 'fast',
        VALID_MODEL_TIERS.has(t.model_tier) ? t.model_tier : 'inherit',
        t.model_name || '',
        normalizeEffortValue(t.reasoning_effort || 'auto'),
        normalizeTaskStatus(t.status, 'pending'),
        t.priority || 'normal',
        t.isolation_mode || 'worktree',
        t.branch_name || null,
        t.worktree_map_json || null,
        t.plan_markdown || null,
        Number(t.plan_approved || 0),
        t.dod_json || '[]',
        t.tags_json || JSON.stringify(normalizeTags(t.tags || [])),
        t.waiting_human ?? null,
        t.waiting_reason || null,
        completedSource,
        t.completed_note || null,
        t.completed_at ? Number(t.completed_at) : null,
        t.cron_expr || null,
        t.cron_policy || 'spawn_next',
        Number(t.version || 1),
        Number(t.created_at || Date.now()),
        Number(t.updated_at || Date.now())
      );
      if ('external_source_id' in t || 'external_key' in t) {
        restoreSource.run(t.external_source_id ?? null, t.external_key ?? null, t.remote_status ?? null, t.id);
      }
    }
    // A restored backup is history, never fresh proof for the current workspace.
    for (const saved of Array.isArray(payload.acceptance) ? payload.acceptance : []) {
      if (!payload.tasks.some(t => t.id === saved.task_id)) continue;
      const record = JSON.parse(saved.data);
      record.run = null;
      const open = record.requests.filter(r => r.state === 'open');
      if (record.requests.length) {
        db.prepare('UPDATE tasks SET waiting_human = ?, waiting_reason = ? WHERE id = ?')
          .run(open.length ? 1 : 0, open.map(r => r.reason).join('；') || null, saved.task_id);
      }
      db.prepare('INSERT OR REPLACE INTO task_acceptance(task_id, data) VALUES (?, ?)').run(saved.task_id, JSON.stringify(record));
    }
    const restoredIds = restoreFeatures(db, Array.isArray(payload.features) ? payload.features : []);
    const restoreInventory = db.prepare('UPDATE tasks SET inventory_ref=? WHERE id=? AND workspace_path=?');
    for (const t of payload.tasks) {
      if (!t?.id || !t.workspace_path || !t.title || typeof t.inventory_ref !== 'string') continue;
      const restoredId = t.inventory_ref.startsWith('feature:') && restoredIds.get(t.inventory_ref.slice(8));
      restoreInventory.run(restoredId ? 'feature:' + restoredId : t.inventory_ref, t.id, t.workspace_path);
    }
    const connRes = importConnectorsFromBackup(db, payload);
    return {
      previewOnly: false,
      importedCount: payload.tasks.length,
      newCount: toInsert.length,
      overwriteCount: toUpdate.length,
      importedConnections: connRes.importedConnections,
      importedExternalItems: connRes.importedItems,
    };
  });
}

export function scanWorktreeHealth(db, cleanUnused = false) {
  const projects = discoverProjectsAndSessions(db);
  const activeTaskIds = new Set(
    db.prepare("SELECT id FROM tasks WHERE status NOT IN ('done', 'archived')").all().map((r) => String(r.id))
  );
  const unusedDirs = [];
  let cleaned = 0;

  for (const p of projects) {
    const wtBase = path.join(p.path, '.worktrees');
    if (!fs.existsSync(wtBase)) continue;
    let dirs = [];
    try {
      dirs = fs.readdirSync(wtBase, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!activeTaskIds.has(d.name)) {
        const dirPath = path.join(wtBase, d.name);
        if (cleanUnused) {
          const st = runGit(['status', '--porcelain'], dirPath);
          if (st.ok && !st.stdout.trim()) {
            runGit(['worktree', 'remove', dirPath], p.path);
            cleaned += 1;
            continue;
          }
        }
        unusedDirs.push({ project: p.name, taskId: d.name, path: dirPath });
      }
    }
  }
  return { unusedDirs, cleaned };
}

export function enqueueTaskDispatch(
  db,
  taskId,
  action = 'new_conversation',
  targetConversationId = null,
  customPrompt = '',
  extraContext = '',
  options = {}
) {
  const prefs = getPreferences(db);
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${taskId}`);

  if (action === 'new_conversation') guardManualClaim(db,row);
  if (prefs.enableDependencies && prefs.gateManualDispatch) {
    const depCheck = checkDependenciesMet(db, taskId);
    if (!depCheck.met) {
      throw new BoardError(
        'DEPENDENCIES_UNMET',
        `前置任务尚未完成（${depCheck.blockers.map((b) => b.id).join(', ')}），请先完成前置任务后再发起执行。`
      );
    }
  }

  const wantsProjectNew = String(targetConversationId || '').trim() === '__PROJECT_NEW__';
  const rowPinnedConv =
    row.target_conversation_id && !isSentinelDispatchTarget(row.target_conversation_id)
      ? row.target_conversation_id
      : null;
  const explicitConv =
    targetConversationId && !isSentinelDispatchTarget(targetConversationId)
      ? targetConversationId
      : null;
  const rawTarget =
    wantsProjectNew || (action === 'new_conversation' && !explicitConv)
      ? null
      : explicitConv || rowPinnedConv || null;
  const effectiveTarget = rawTarget && conversationExistsLocally(rawTarget) ? String(rawTarget) : null;
  const storedTarget = effectiveTarget || (wantsProjectNew ? '__PROJECT_NEW__' : null);
  const projectConfig = loadProjectConfig(String(row.workspace_path || ''));
  const uiPrompt = projectConfig.uiVerification.prompt || prefs.uiVerificationPrompt || '';
  const rowTags = parseTagsJson(row.tags_json);
  const strictTags = Array.isArray(projectConfig.acceptance?.strictTags) ? projectConfig.acceptance.strictTags : [];
  const strictAcceptance = Boolean(
    projectConfig.acceptance?.strict &&
      (strictTags.length === 0 ||
        rowTags.some((t) => strictTags.some((st) => String(st).toLowerCase() === String(t).toLowerCase())))
  );
  const effDispatch = resolveEffectiveProjectSettings(db, String(row.workspace_path || ''));
  const dispatchPrompt =
    customPrompt ||
    buildTaskDispatchPrompt(row, extraContext, {
      uiVerificationPrompt: uiPrompt,
      executionMode: effDispatch.dispatchExecutionMode || 'direct',
      isReusingSession: Boolean(effectiveTarget),
      strictAcceptance,
      dispatchPromptFast: prefs.dispatchPromptFast || '',
      dispatchPromptPlan: prefs.dispatchPromptPlan || '',
      dispatchPromptSubagent: prefs.dispatchPromptSubagent || '',
    });

  if (!effectiveTarget && options.skipQueue) {
    return {
      queueId: null,
      queued: false,
      action: 'host_new_conversation',
      targetConversationId: null,
      dispatchPrompt,
    };
  }

  const effectiveAction = effectiveTarget ? 'send_message' : 'new_conversation';
  const now = Date.now();
  const res = db
    .prepare(
      `INSERT INTO dispatch_queue (action, task_id, workspace_path, target_conversation_id, prompt, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
    )
    .run(effectiveAction, taskId, row.workspace_path, storedTarget, dispatchPrompt, now, now);

  return {
    queueId: Number(res.lastInsertRowid),
    queued: true,
    action: effectiveAction,
    targetConversationId: storedTarget,
    dispatchPrompt,
  };
}

export function readTaskDiff(db, input, options = {}) {
  const row = db
    .prepare('SELECT id, workspace_path, worktree_map_json FROM tasks WHERE id = ?')
    .get(input.taskId);
  if (!row) throw new BoardError('TASK_NOT_FOUND', `未找到任务：${input.taskId}`);

  const mirrorMap = row.worktree_map_json ? JSON.parse(String(row.worktree_map_json)) : null;
  const targetRel = input.repoRelPath || '.';
  const repos =
    mirrorMap && Array.isArray(mirrorMap.repos) && mirrorMap.repos.length > 0
      ? mirrorMap.repos.map((r) => r.relPath)
      : ['.'];

  const latestExec = db
    .prepare('SELECT id, git_stats_json FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
    .get(row.id);
  let gitStatsList = [];
  try {
    const parsed = latestExec?.git_stats_json ? JSON.parse(String(latestExec.git_stats_json)) : [];
    if (Array.isArray(parsed)) gitStatsList = parsed;
  } catch {}
  const recordedEntry = gitStatsList.find((e) => (e?.relPath || '.') === targetRel) || gitStatsList[0] || null;

  // 若活 Worktree 或活分支仍在，优先实时读取最新 Diff（开发过程中可随时刷新）
  const repoEntry =
    mirrorMap && Array.isArray(mirrorMap.repos) && mirrorMap.repos.length > 0
      ? mirrorMap.repos.find((r) => r.relPath === targetRel) || mirrorMap.repos[0]
      : null;
  const hasLiveWorktree = Boolean(repoEntry?.worktreePath && fs.existsSync(repoEntry.worktreePath));
  const hasLiveBranch = Boolean(
    repoEntry?.sourceRepoPath &&
      repoEntry?.branchName &&
      gitRefExists(repoEntry.sourceRepoPath, repoEntry.branchName)
  );

  // 分支已清理且无指定单 commit 查看时，直接秒读已归档的 .patch 快照
  if (!input.commitSha && !hasLiveWorktree && !hasLiveBranch && recordedEntry?.patchAssetId && options.assetsDir) {
    const archivedDiff = readArchivedDiffPatch(recordedEntry.patchAssetId, options.assetsDir);
    if (archivedDiff) {
      return {
        diff: archivedDiff,
        truncated: Boolean(recordedEntry.truncated),
        repoRelPath: recordedEntry.relPath || targetRel,
        repos,
        commits: Array.isArray(recordedEntry.commits) ? recordedEntry.commits : [],
        diffStat: String(recordedEntry.diffStat || ''),
        source: 'archived_snapshot',
        archived: true,
        recordedAt: recordedEntry.recordedAt || null,
        note: '已从本地变更快照读取（原临时分支已合入或清理后仍永久可查）。',
      };
    }
  }

  const diffRes = getRepoDiff(mirrorMap, {
    repoRelPath: targetRel,
    commitSha: input.commitSha,
    taskId: String(row.id),
    workspacePath: String(row.workspace_path || ''),
    recordedCommits: recordedEntry?.commits || [],
  });

  // 懒回填：命中已合入主干的提交且尚无归档时，自动落盘 .patch 快照到最新执行记录
  let archived = Boolean(recordedEntry?.patchAssetId);
  if (
    !input.commitSha &&
    diffRes.diff &&
    options.assetsDir &&
    (diffRes.source === 'commit_grep' || diffRes.source === 'recorded_commits' || !recordedEntry?.patchAssetId)
  ) {
    const saved = persistDiffSnapshotsToLatestExecution(
      db,
      String(row.id),
      [
        {
          relPath: diffRes.repoRelPath || targetRel,
          branchName: repoEntry?.branchName || recordedEntry?.branchName || '',
          commits: diffRes.commits || [],
          diffStat: diffRes.diffStat || '',
          diff: diffRes.diff,
          truncated: diffRes.truncated,
          source: diffRes.source,
        },
      ],
      options.assetsDir
    );
    if (saved.some((s) => s.patchAssetId)) {
      archived = true;
    }
  }

  return {
    ...diffRes,
    repos,
    archived,
    recordedAt: recordedEntry?.recordedAt || (archived ? Date.now() : null),
  };
}

export function backfillArchivedDiffSnapshots(db, options = {}) {
  const assetsDir = options.assetsDir;
  if (!assetsDir) return { total: 0, archived: 0, skipped: 0, missing: 0 };
  const rows = db
    .prepare("SELECT id, workspace_path, worktree_map_json FROM tasks WHERE status IN ('review', 'done') ORDER BY updated_at DESC")
    .all();
  let archived = 0;
  let skipped = 0;
  let missing = 0;

  for (const row of rows) {
    const latestExec = db
      .prepare('SELECT id, git_stats_json FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(row.id);
    if (!latestExec) {
      skipped += 1;
      continue;
    }
    let existingList = [];
    try {
      const parsed = latestExec.git_stats_json ? JSON.parse(String(latestExec.git_stats_json)) : [];
      if (Array.isArray(parsed)) existingList = parsed;
    } catch {}
    if (existingList.some((e) => e?.patchAssetId && readArchivedDiffPatch(e.patchAssetId, assetsDir))) {
      skipped += 1;
      continue;
    }
    const res = readTaskDiff(db, { taskId: row.id }, { assetsDir });
    if (res.diff && res.archived) {
      archived += 1;
    } else {
      missing += 1;
    }
  }
  return { total: rows.length, archived, skipped, missing };
}

export function readWorkspaceSpec(input) {
  return readSpecContent(String(input.workspacePath || ''), String(input.specPath || 'AGENTS.md'));
}

export function initWorkspaceAgentsSpec(db, input) {
  const res = initProjectAgentsMd(String(input.workspacePath || ''));
  return {
    ...res,
    projects: discoverProjectsAndSessions(db),
  };
}

export function appendWorkspaceSpecLesson(input) {
  return appendLessonToAgentsMd(
    String(input.workspacePath || ''),
    String(input.lessonText || ''),
    String(input.taskId || '')
  );
}
