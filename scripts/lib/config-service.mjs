import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BoardError, isNativeSqliteAvailable } from './db.mjs';
import { hasConversationServiceEnv } from './conversation-api.mjs';
import {
  DEFAULT_DIFF_RISK_CONFIG,
  COMPLETE_POLICIES as VALID_COMPLETE_POLICIES,
  DISPATCH_TARGETS as VALID_DISPATCH_TARGETS,
  resolveAgentPolicy,
  configRevision,
  loadProjectConfig,
  PROJECT_CONFIG_FILENAME,
} from './project-config.mjs';
import { discoverProjectSpecs } from './spec.mjs';
import { deriveProjectIssueKey, getPreferences } from './state-machine.mjs';

const VALID_ISOLATION_MODES = new Set(['worktree', 'direct']);
const VALID_TRACKS = new Set(['fast', 'slow']);

function requireConfig(valid, message) {
  if (!valid) throw new BoardError('INVALID_PROJECT_CONFIG', message);
}

function sanitizeQualityGatesForSave(rawGates, previous = []) {
  requireConfig(Array.isArray(rawGates) && rawGates.length <= 12, '单个项目最多配置 12 条门禁。');
  const seen = new Set();
  const prior = new Map(previous.map((g, i) => [g?.id || 'gate-' + (i + 1), g]));
  return rawGates.map((item, i) => {
    const id = String(item?.id ?? 'gate-' + (i + 1)).trim();
    requireConfig(/^[a-zA-Z0-9._-]{1,40}$/.test(id), '门禁 ID 需为 1 至 40 个字母、数字、点、横线或下划线。');
    requireConfig(!seen.has(id.toLowerCase()), '门禁 ID 重复，请修改 ' + id);
    seen.add(id.toLowerCase());
    const command = String(item?.command || '').trim();
    requireConfig(command, '请填写门禁 ' + id + ' 的执行命令。');
    const gate = { ...prior.get(item.originalId || id), id, command };
    gate.name = String(item.name ?? gate.name ?? id).trim().slice(0, 60) || id;
    gate.timeoutSec = Math.min(Math.max(Number(item.timeoutSec ?? gate.timeoutSec) || 120, 5), 600);
    gate.required = (item.required ?? gate.required) !== false;
    if ('whenTags' in item) {
      const tags = Array.isArray(item.whenTags) ? item.whenTags : String(item.whenTags || '').split(/[,，、;；]+/);
      gate.whenTags = [...new Set(tags.map(t => String(t).trim()).filter(Boolean))];
      if (!gate.whenTags.length) delete gate.whenTags;
    }
    if ('cwd' in item) {
      gate.cwd = String(item.cwd || '').trim();
      if (!gate.cwd) delete gate.cwd;
    }
    return gate;
  });
}

/**
 * Computes effective settings and override attribution between global preferences
 * and a project's `.taskboard.json`.
 */
export function buildPolicyOverrideMatrix(globalPrefs, projCfg) {
  const p = globalPrefs || {};
  const c = projCfg || {};
  const agent = resolveAgentPolicy(p, c);
  const hasProj = Boolean(c.exists && !c.parseError);

  const isolationOverridden = hasProj && VALID_ISOLATION_MODES.has(c.defaultIsolation);
  const trackOverridden = hasProj && VALID_TRACKS.has(c.defaultTrack);
  const dispatchTargetOverridden = hasProj && VALID_DISPATCH_TARGETS.has(c.defaultDispatchTarget);
  const completeOverridden = hasProj && VALID_COMPLETE_POLICIES.has(c.agentCompletePolicy);
  const mergeOverridden = hasProj && typeof c.allowAgentMergeWorktree === 'boolean';
  const uiPromptOverridden = hasProj && Boolean(c.uiVerification?.prompt);
  const globalDispatchTarget = VALID_DISPATCH_TARGETS.has(p.defaultDispatchTarget) ? p.defaultDispatchTarget : 'project';

  const fields = {
    defaultIsolation: {
      globalValue: p.defaultIsolation || 'worktree',
      projectValue: isolationOverridden ? c.defaultIsolation : '',
      effectiveValue: isolationOverridden ? c.defaultIsolation : p.defaultIsolation || 'worktree',
      overriddenBy: isolationOverridden ? 'project' : 'global',
    },
    defaultTrack: {
      globalValue: p.defaultTrack || 'fast',
      projectValue: trackOverridden ? c.defaultTrack : '',
      effectiveValue: trackOverridden ? c.defaultTrack : p.defaultTrack || 'fast',
      overriddenBy: trackOverridden ? 'project' : 'global',
    },
    defaultDispatchTarget: {
      globalValue: globalDispatchTarget,
      projectValue: dispatchTargetOverridden ? c.defaultDispatchTarget : '',
      effectiveValue: dispatchTargetOverridden ? c.defaultDispatchTarget : globalDispatchTarget,
      overriddenBy: dispatchTargetOverridden ? 'project' : 'global',
    },
    agentCompletePolicy: {
      globalValue: p.agentCompletePolicy || 'chat_confirmed',
      projectValue: completeOverridden ? c.agentCompletePolicy : '',
      effectiveValue: agent.agentCompletePolicy,
      overriddenBy: completeOverridden ? 'project' : 'global',
    },
    allowAgentMergeWorktree: {
      globalValue: Boolean(p.allowAgentMergeWorktree),
      projectValue: mergeOverridden ? c.allowAgentMergeWorktree : null,
      effectiveValue: agent.allowAgentMergeWorktree,
      overriddenBy: mergeOverridden ? 'project' : 'global',
    },
    uiVerificationPrompt: {
      globalValue: String(p.uiVerificationPrompt || ''),
      projectValue: uiPromptOverridden ? c.uiVerification.prompt : '',
      effectiveValue: uiPromptOverridden ? c.uiVerification.prompt : String(p.uiVerificationPrompt || ''),
      overriddenBy: uiPromptOverridden ? 'project' : 'global',
    },
  };

  const overriddenKeys = Object.entries(fields)
    .filter(([, meta]) => meta.overriddenBy === 'project')
    .map(([key]) => key);

  return { fields, overriddenKeys };
}

/**
 * Inspects a workspace's `.taskboard.json`, `AGENTS.md`, and effective override matrix.
 */
export function inspectProjectConfig(db, workspacePath) {
  const cleanWs = String(workspacePath || '').trim();
  const prefs = getPreferences(db);
  if (!cleanWs || cleanWs === '__ALL__' || !fs.existsSync(cleanWs)) {
    return {
      hasWorkspace: false,
      workspacePath: '',
      projectName: '',
      projectKey: '',
      configFilePath: '',
      exists: false,
      parseError: '',
      hasAgentsMd: false,
      agentsMdLines: 0,
      specFiles: [],
      config: null,
      overrideMatrix: buildPolicyOverrideMatrix(prefs, null),
    };
  }

  const resolvedWs = path.resolve(cleanWs);
  const projectName = path.basename(resolvedWs);
  const projectKey = deriveProjectIssueKey(projectName);
  const configFilePath = path.join(resolvedWs, PROJECT_CONFIG_FILENAME);
  const loaded = loadProjectConfig(resolvedWs);
  const specInfo = discoverProjectSpecs(resolvedWs);

  let agentsMdLines = 0;
  const agentsPath = path.join(resolvedWs, 'AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    try {
      agentsMdLines = fs.readFileSync(agentsPath, 'utf8').split('\n').length;
    } catch {}
  }

  return {
    hasWorkspace: true,
    workspacePath: resolvedWs,
    projectName,
    projectKey,
    configFilePath,
    exists: loaded.exists,
    revision: loaded.revision,
    parseError: loaded.parseError || '',
    hasAgentsMd: Boolean(specInfo.hasAgentsMd),
    agentsMdLines,
    specFiles: specInfo.specFiles || [],
    config: {
      defaultIsolation: loaded.defaultIsolation || '',
      defaultTrack: loaded.defaultTrack || '',
      defaultDispatchTarget: loaded.defaultDispatchTarget || '',
      defaultConversationId: loaded.defaultConversationId || '',
      agentCompletePolicy: loaded.agentCompletePolicy || '',
      allowAgentMergeWorktree:
        typeof loaded.allowAgentMergeWorktree === 'boolean' ? loaded.allowAgentMergeWorktree : null,
      uiVerificationPrompt: loaded.uiVerification?.prompt || '',
      qualityGates: loaded.qualityGates || [],
      acceptance: loaded.acceptance || null,
      diffRisk: loaded.diffRisk || { ...DEFAULT_DIFF_RISK_CONFIG },
    },
    overrideMatrix: buildPolicyOverrideMatrix(prefs, loaded),
  };
}

/**
 * Validates and persists `.taskboard.json` for a target project workspace.
 */
export function saveProjectConfig(db, input = {}) {
  const rawWs = String(input.workspacePath || '').trim();
  if (!rawWs || rawWs === '__ALL__' || !path.isAbsolute(rawWs) || !fs.existsSync(rawWs)) {
    throw new BoardError('INVALID_WORKSPACE', '请先选择一个有效的本地项目目录。');
  }
  const resolvedWs = path.resolve(rawWs);
  const configFilePath = path.join(resolvedWs, PROJECT_CONFIG_FILENAME);

  const exists = fs.existsSync(configFilePath);
  const text = exists ? fs.readFileSync(configFilePath, 'utf8') : null;
  if (input.revision !== undefined && input.revision !== (exists ? configRevision(text) : 'missing')) {
    throw new BoardError('CONFIG_CHANGED', '项目配置已变化，请重新加载后再操作。');
  }
  let existingRaw = {};
  if (exists) {
    try { existingRaw = JSON.parse(text); }
    catch { throw new BoardError('INVALID_PROJECT_CONFIG', '项目配置无法解析，已保留原文件，请先修复 JSON。'); }
    requireConfig(existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw),
      '配置根节点必须为 JSON 对象，已保留原文件。');
  }
  if (input.resetAll === true) {
    if (exists) fs.unlinkSync(configFilePath);
    return inspectProjectConfig(db, resolvedWs);
  }

  const next = { ...existingRaw };

  // 1. Policy overrides (empty string / 'inherit' / null clears project override so global applies)
  if ('defaultIsolation' in input) {
    if (VALID_ISOLATION_MODES.has(input.defaultIsolation)) {
      next.defaultIsolation = input.defaultIsolation;
    } else {
      delete next.defaultIsolation;
    }
  }

  if ('defaultTrack' in input) {
    if (VALID_TRACKS.has(input.defaultTrack)) {
      next.defaultTrack = input.defaultTrack;
    } else {
      delete next.defaultTrack;
    }
  }

  if ('defaultDispatchTarget' in input) {
    if (VALID_DISPATCH_TARGETS.has(input.defaultDispatchTarget)) {
      next.defaultDispatchTarget = input.defaultDispatchTarget;
    } else {
      delete next.defaultDispatchTarget;
    }
  }

  if ('defaultConversationId' in input) {
    const cid = String(input.defaultConversationId || '').trim();
    if (cid) {
      next.defaultConversationId = cid;
    } else {
      delete next.defaultConversationId;
    }
  }

  if ('agentCompletePolicy' in input) {
    if (VALID_COMPLETE_POLICIES.has(input.agentCompletePolicy)) {
      next.agentCompletePolicy = input.agentCompletePolicy;
    } else {
      delete next.agentCompletePolicy;
    }
  }

  if ('allowAgentMergeWorktree' in input) {
    if (typeof input.allowAgentMergeWorktree === 'boolean') {
      next.allowAgentMergeWorktree = input.allowAgentMergeWorktree;
    } else if (input.allowAgentMergeWorktree === 'true' || input.allowAgentMergeWorktree === 'false') {
      next.allowAgentMergeWorktree = input.allowAgentMergeWorktree === 'true';
    } else {
      delete next.allowAgentMergeWorktree;
    }
  }

  // 2. Quality gates
  if ('qualityGates' in input) {
    requireConfig(!next.qualityGates || Array.isArray(next.qualityGates), '请先修复 qualityGates。');
    const gates = sanitizeQualityGatesForSave(input.qualityGates, next.qualityGates);
    if (gates.length > 0) {
      next.qualityGates = gates;
    } else {
      delete next.qualityGates;
    }
  }

  // 3. Strict acceptance (optional update, otherwise preserved)
  if ('strictAcceptance' in input) {
    if (input.strictAcceptance && input.strictAcceptance.enabled) {
      const reqGates = Array.isArray(input.strictAcceptance.requiredGates)
        ? input.strictAcceptance.requiredGates.map((g) => String(g || '').trim()).filter(Boolean)
        : (next.qualityGates || []).filter((g) => g.required !== false).map((g) => g.id);
      const whenTags = Array.isArray(input.strictAcceptance.whenTags)
        ? input.strictAcceptance.whenTags.map((t) => String(t || '').trim()).filter(Boolean)
        : [];
      const accObj = { ...next.acceptance, requiredGates: reqGates };
      delete accObj.whenTags;
      if (whenTags.length > 0) accObj.whenTags = whenTags;
      next.acceptance = accObj;
    } else if (input.strictAcceptance && input.strictAcceptance.enabled === false) {
      delete next.acceptance;
    }
  }

  if ('acceptance' in next && ('qualityGates' in input || 'strictAcceptance' in input)) {
    const ids = next.acceptance?.requiredGates;
    const known = new Set((next.qualityGates || []).map((g, i) => g.id || 'gate-' + (i + 1)));
    requireConfig(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length &&
      ids.every(id => known.has(id)), '严格验收必须引用现有门禁，检查 ID 是否遗漏、重复或已改名。');
  }

  // 4. UI verification prompt (preserve custom artifactGroups if present)
  if ('uiVerificationPrompt' in input) {
    const prompt = String(input.uiVerificationPrompt || '').trim();
    const prevUi = next.uiVerification && typeof next.uiVerification === 'object' ? { ...next.uiVerification } : {};
    if (prompt) {
      prevUi.prompt = prompt;
      next.uiVerification = prevUi;
    } else {
      delete prevUi.prompt;
      if (Object.keys(prevUi).length > 0) {
        next.uiVerification = prevUi;
      } else {
        delete next.uiVerification;
      }
    }
  }

  // 5. Diff risk thresholds
  if (input.diffRisk && typeof input.diffRisk === 'object') {
    const maxFiles = Math.min(
      Math.max(Number(input.diffRisk.maxFiles) || DEFAULT_DIFF_RISK_CONFIG.maxFiles, 1),
      200
    );
    const maxChangedLines = Math.min(
      Math.max(Number(input.diffRisk.maxChangedLines) || DEFAULT_DIFF_RISK_CONFIG.maxChangedLines, 20),
      10000
    );
    const prevRisk = next.diffRisk && typeof next.diffRisk === 'object' ? { ...next.diffRisk } : {};
    const isDefaultFiles = maxFiles === DEFAULT_DIFF_RISK_CONFIG.maxFiles;
    const isDefaultLines = maxChangedLines === DEFAULT_DIFF_RISK_CONFIG.maxChangedLines;
    if (Array.isArray(input.diffRisk.highRiskPaths)) {
      const cleanedPaths = input.diffRisk.highRiskPaths.map((p) => String(p || '').trim()).filter(Boolean);
      if (cleanedPaths.length > 0) {
        prevRisk.highRiskPaths = cleanedPaths;
      } else {
        delete prevRisk.highRiskPaths;
      }
    }
    if (!isDefaultFiles || !isDefaultLines || prevRisk.highRiskPaths) {
      prevRisk.maxFiles = maxFiles;
      prevRisk.maxChangedLines = maxChangedLines;
      next.diffRisk = prevRisk;
    } else {
      delete next.diffRisk;
    }
  }

  const meaningfulKeys = Object.keys(next).filter((k) => k !== '$schema');
  if (meaningfulKeys.length === 0) {
    if (fs.existsSync(configFilePath)) {
      fs.unlinkSync(configFilePath);
    }
    return inspectProjectConfig(db, resolvedWs);
  }

  fs.writeFileSync(configFilePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return inspectProjectConfig(db, resolvedWs);
}

/**
 * Checks whether the `agentapi` CLI binary is available on the host machine.
 */
export function probeAgentApiBinary() {
  const configured = String(process.env.AGENTAPI_BIN || 'agentapi').trim() || 'agentapi';
  if (path.isAbsolute(configured)) {
    try {
      fs.accessSync(configured, fs.constants.X_OK);
      return { available: true, binary: configured };
    } catch {
      return { available: false, binary: configured };
    }
  }
  const pathDirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, configured);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return { available: true, binary: candidate };
    } catch {}
  }
  try {
    const found = execFileSync('/usr/bin/which', [configured], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim();
    if (found) return { available: true, binary: found };
  } catch {}
  return { available: false, binary: configured };
}

/**
 * Summarizes backend runtime health: SQLite driver, Sidecar heartbeat, AgentAPI CLI, and dispatch queue.
 */
export function getRuntimeHealth(db, dataDir = '') {
  const agentApi = probeAgentApiBinary();
  let heartbeat = null;
  try {
    const row = db.prepare("SELECT value_json, updated_at FROM board_settings WHERE key = 'dispatcher_heartbeat'").get();
    if (row?.value_json) {
      const parsed = JSON.parse(String(row.value_json));
      const updatedAt = Number(parsed.updatedAt || row.updated_at || 0);
      const ageMs = updatedAt ? Math.max(0, Date.now() - updatedAt) : Infinity;
      heartbeat = {
        active: ageMs < 60_000,
        pid: parsed.pid || null,
        updatedAt,
        ageMs: Number.isFinite(ageMs) ? ageMs : null,
        agentApiAvailable:
          typeof parsed.agentApiAvailable === 'boolean' ? parsed.agentApiAvailable : agentApi.available,
        conversationApiAvailable: Boolean(parsed.conversationApiAvailable),
      };
    }
  } catch {}

  let queue = { pending: 0, processing: 0, failed: 0, lastError: '' };
  try {
    const counts = db
      .prepare('SELECT status, COUNT(*) AS cnt FROM dispatch_queue GROUP BY status')
      .all();
    for (const r of counts) {
      if (r.status === 'pending') queue.pending = Number(r.cnt || 0);
      else if (r.status === 'processing') queue.processing = Number(r.cnt || 0);
      else if (r.status === 'failed') queue.failed = Number(r.cnt || 0);
    }
    if (queue.failed > 0) {
      const lastFail = db
        .prepare("SELECT error FROM dispatch_queue WHERE status = 'failed' AND error IS NOT NULL ORDER BY updated_at DESC LIMIT 1")
        .get();
      if (lastFail?.error) queue.lastError = String(lastFail.error).slice(0, 200);
    }
  } catch {}

  return {
    nodeVersion: process.version,
    sqliteEngine: isNativeSqliteAvailable() ? 'node:sqlite' : 'sqlite3-cli',
    dataDir: String(dataDir || ''),
    agentApi,
    projectNewConversationAvailable: Boolean(
      hasConversationServiceEnv() || (heartbeat?.active && heartbeat?.conversationApiAvailable)
    ),
    dispatcher: heartbeat || {
      active: false,
      pid: null,
      updatedAt: 0,
      ageMs: null,
      agentApiAvailable: agentApi.available,
      conversationApiAvailable: false,
    },
    queue,
  };
}
