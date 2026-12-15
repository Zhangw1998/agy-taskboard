import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const configRevision = text => createHash('sha256').update(text).digest('hex');

export const PROJECT_CONFIG_FILENAME = '.taskboard.json';

export const COMPLETE_POLICIES = new Set(['ui_only', 'chat_confirmed', 'auto_on_pass']);
export const DISPATCH_TARGETS = new Set(['project', 'dispatcher']);

// Decisions belong to the selected workspace. Worktree copies may predate a policy change.
export function resolveAgentPolicy(prefs, config) {
  if (config?.parseError) return { agentCompletePolicy: 'ui_only', allowAgentMergeWorktree: false };
  const local = config?.exists ? config : {};
  const globalPolicy = COMPLETE_POLICIES.has(prefs.agentCompletePolicy) ? prefs.agentCompletePolicy : 'chat_confirmed';
  return {
    agentCompletePolicy: COMPLETE_POLICIES.has(local.agentCompletePolicy) ? local.agentCompletePolicy : globalPolicy,
    allowAgentMergeWorktree: local.allowAgentMergeWorktree ?? Boolean(prefs.allowAgentMergeWorktree),
  };
}

export const DEFAULT_ARTIFACT_GROUPS = [
  { key: 'heatmap', icon: '🔍', title: '视觉对比 / Diff', emptyHint: '暂无视觉对比图', badge: '🔍 视觉对比' },
  { key: 'device', icon: '🖼️', title: '界面截图 / 预览', emptyHint: '暂无界面截图', badge: '🖼️ 界面截图' },
];

export const DEFAULT_DIFF_RISK_CONFIG = {
  maxFiles: 12,
  maxChangedLines: 500,
  highRiskPaths: [
    'migrations/',
    'migration',
    'schema',
    'auth/',
    'security/',
    'permission',
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'build.gradle',
    'settings.gradle',
    'go.mod',
    'Cargo.toml',
    'Dockerfile',
    '.github/workflows/',
    'hooks.json',
    'mcp_config.json',
    'plugin.json',
  ],
};

const MAX_GATE_OUTPUT_CHARS = 2400;

function normalizeGateDef(raw, idx) {
  if (!raw || typeof raw !== 'object') return null;
  const command = String(raw.command || '').trim();
  if (!command) return null;
  const id = String(raw.id || `gate-${idx + 1}`)
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .slice(0, 40) || `gate-${idx + 1}`;
  const name = String(raw.name || id).trim().slice(0, 60);
  const timeoutSec = Math.min(Math.max(Number(raw.timeoutSec) || 120, 5), 600);
  const required = raw.required !== false;
  const whenTags = Array.isArray(raw.whenTags)
    ? raw.whenTags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const cwd = raw.cwd ? String(raw.cwd).trim() : '';
  return { id, name, command, timeoutSec, required, whenTags, cwd };
}

function normalizeArtifactGroups(rawGroups) {
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    return DEFAULT_ARTIFACT_GROUPS.map((g) => ({ ...g }));
  }
  const byKey = new Map(DEFAULT_ARTIFACT_GROUPS.map((g) => [g.key, { ...g }]));
  for (const item of rawGroups) {
    if (!item || typeof item !== 'object') continue;
    const rawKey = String(item.key || '').trim().toLowerCase();
    const mappedKey =
      rawKey === 'heatmap' || rawKey === 'diff' || rawKey === 'comparison'
        ? 'heatmap'
        : rawKey === 'device' || rawKey === 'screenshot' || rawKey === 'preview'
          ? 'device'
          : '';
    if (!mappedKey) continue;
    const base = byKey.get(mappedKey);
    const title = String(item.title || base.title).trim();
    const icon = String(item.icon || base.icon).trim();
    byKey.set(mappedKey, {
      key: mappedKey,
      icon,
      title,
      emptyHint: String(item.emptyHint || `暂无${title}`).trim(),
      badge: String(item.badge || `${icon} ${title}`).trim(),
    });
  }
  return [byKey.get('heatmap'), byKey.get('device')];
}

/**
 * Loads optional `.taskboard.json` from worktree root (if active) or workspace root.
 * Never throws: malformed JSON is surfaced via `parseError` without breaking workflows.
 */
export function loadProjectConfig(workspacePath, worktreeRoot = '') {
  const candidates = [];
  if (worktreeRoot && fs.existsSync(worktreeRoot)) {
    candidates.push(path.join(path.resolve(String(worktreeRoot)), PROJECT_CONFIG_FILENAME));
  }
  if (workspacePath && fs.existsSync(workspacePath)) {
    const wsFile = path.join(path.resolve(String(workspacePath)), PROJECT_CONFIG_FILENAME);
    if (!candidates.includes(wsFile)) candidates.push(wsFile);
  }

  const foundPath = candidates.find((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });

  const emptyConfig = {
    exists: false,
    revision: 'missing',
    configPath: '',
    parseError: '',
    defaultIsolation: '',
    defaultTrack: '',
    defaultDispatchTarget: '',
    defaultConversationId: '',
    agentCompletePolicy: '',
    allowAgentMergeWorktree: undefined,
    uiVerification: {
      prompt: '',
      artifactGroups: DEFAULT_ARTIFACT_GROUPS.map((g) => ({ ...g })),
    },
    qualityGates: [],
    diffRisk: {
      maxFiles: DEFAULT_DIFF_RISK_CONFIG.maxFiles,
      maxChangedLines: DEFAULT_DIFF_RISK_CONFIG.maxChangedLines,
      highRiskPaths: [...DEFAULT_DIFF_RISK_CONFIG.highRiskPaths],
    },
  };

  if (!foundPath) return emptyConfig;

  let raw;
  try {
    const text = fs.readFileSync(foundPath, 'utf8');
    emptyConfig.revision = configRevision(text);
    raw = JSON.parse(text);
  } catch (err) {
    return {
      ...emptyConfig,
      exists: true,
      configPath: foundPath,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...emptyConfig,
      exists: true,
      configPath: foundPath,
      parseError: '.taskboard.json 根节点必须为 JSON 对象。',
    };
  }

  const qualityGates = Array.isArray(raw.qualityGates)
    ? raw.qualityGates.map(normalizeGateDef).filter(Boolean).slice(0, 12)
    : [];

  let acceptance = null;
  if (raw.acceptance !== undefined) {
    const ids = raw.acceptance?.requiredGates;
    const tags = raw.acceptance?.whenTags;
    const valid = Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.trim()) &&
      (tags === undefined || (Array.isArray(tags) && tags.every(t => typeof t === 'string' && t.trim())));
    acceptance = {
      requiredGates: valid ? ids.map(id => id.trim()) : [],
      whenTags: valid && tags ? tags.map(t => t.trim().toLowerCase()) : [],
    };
  }
  const uiRaw = raw.uiVerification && typeof raw.uiVerification === 'object' ? raw.uiVerification : {};
  const riskRaw = raw.diffRisk && typeof raw.diffRisk === 'object' ? raw.diffRisk : {};

  const customHighRiskPaths = Array.isArray(riskRaw.highRiskPaths)
    ? riskRaw.highRiskPaths.map((x) => String(x || '').trim()).filter(Boolean)
    : null;

  return {
    exists: true,
    revision: emptyConfig.revision,
    configPath: foundPath,
    parseError: '',
    defaultIsolation: raw.defaultIsolation === 'worktree' || raw.defaultIsolation === 'direct' ? raw.defaultIsolation : '',
    defaultTrack: raw.defaultTrack === 'fast' || raw.defaultTrack === 'slow' ? raw.defaultTrack : '',
    defaultDispatchTarget: DISPATCH_TARGETS.has(raw.defaultDispatchTarget) ? raw.defaultDispatchTarget : '',
    defaultConversationId: typeof raw.defaultConversationId === 'string' ? raw.defaultConversationId.trim() : '',
    agentCompletePolicy: ['ui_only', 'chat_confirmed', 'auto_on_pass'].includes(raw.agentCompletePolicy)
      ? raw.agentCompletePolicy
      : '',
    allowAgentMergeWorktree:
      typeof raw.allowAgentMergeWorktree === 'boolean' ? raw.allowAgentMergeWorktree : undefined,
    uiVerification: {
      prompt: String(uiRaw.prompt || '').trim(),
      artifactGroups: normalizeArtifactGroups(uiRaw.artifactGroups),
    },
    acceptance,
    qualityGates,
    diffRisk: {
      maxFiles: Math.min(Math.max(Number(riskRaw.maxFiles) || DEFAULT_DIFF_RISK_CONFIG.maxFiles, 1), 200),
      maxChangedLines: Math.min(
        Math.max(Number(riskRaw.maxChangedLines) || DEFAULT_DIFF_RISK_CONFIG.maxChangedLines, 20),
        10000
      ),
      highRiskPaths: customHighRiskPaths || [...DEFAULT_DIFF_RISK_CONFIG.highRiskPaths],
    },
  };
}

function truncateTail(text, maxChars = MAX_GATE_OUTPUT_CHARS) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (s.length <= maxChars) return s;
  return `…(truncated ${s.length - maxChars} chars)\n${s.slice(-maxChars)}`;
}

/**
 * Executes configured project quality gates inside the task's working directory.
 * Returns real exit codes, durations, and captured output tails.
 */
export function runProjectQualityGates(projectConfig, workingDir, taskTags = []) {
  const gates = Array.isArray(projectConfig?.qualityGates) ? projectConfig.qualityGates : [];
  if (gates.length === 0 || !workingDir || !fs.existsSync(workingDir)) {
    return {
      ran: false,
      allPassed: true,
      requiredPassed: true,
      status: 'none',
      ranAt: Date.now(),
      results: [],
    };
  }

  const normalizedTags = new Set(
    (Array.isArray(taskTags) ? taskTags : []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
  );
  const applicable = gates.filter((g) => {
    if (!g.whenTags || g.whenTags.length === 0) return true;
    return g.whenTags.some((wt) => normalizedTags.has(wt));
  });

  if (applicable.length === 0) {
    return {
      ran: false,
      allPassed: true,
      requiredPassed: true,
      status: 'none',
      ranAt: Date.now(),
      results: [],
    };
  }

  const results = [];
  const rootDir = path.resolve(String(workingDir));
  const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';

  for (const gate of applicable) {
    const startedAt = Date.now();
    const shellArgs = process.platform === 'win32' ? ['/c', gate.command] : ['-lc', gate.command];
    try {
      const gateCwd = path.resolve(rootDir, gate.cwd || '.');
      const rel = path.relative(rootDir, gateCwd);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ||
          !fs.existsSync(gateCwd) || !fs.statSync(gateCwd).isDirectory()) {
        throw new Error('门禁工作目录无效，请核对项目配置中的 cwd。');
      }
      const stdout = execFileSync(shellBin, shellArgs, {
        cwd: gateCwd,
        encoding: 'utf8',
        timeout: gate.timeoutSec * 1000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      results.push({
        id: gate.id,
        name: gate.name,
        command: gate.command,
        required: gate.required,
        passed: true,
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        output: truncateTail(stdout, 1000),
      });
    } catch (err) {
      const exitCode = typeof err?.status === 'number' ? err.status : 1;
      const timedOut = Boolean(err?.code === 'ETIMEDOUT' || err?.killed || err?.signal === 'SIGTERM');
      const combined = [err?.stdout ? String(err.stdout) : '', err?.stderr ? String(err.stderr) : '']
        .filter(Boolean)
        .join('\n');
      results.push({
        id: gate.id,
        name: gate.name,
        command: gate.command,
        required: gate.required,
        passed: false,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: truncateTail(combined || (err instanceof Error ? err.message : String(err))),
      });
    }
  }

  const allPassed = results.every((r) => r.passed);
  const requiredPassed = results.filter((r) => r.required).every((r) => r.passed);

  return {
    ran: true,
    allPassed,
    requiredPassed,
    status: requiredPassed ? 'passed' : 'failed',
    ranAt: Date.now(),
    results,
  };
}

const CODE_SMELL_RULES = [
  {
    id: 'type-suppression',
    severity: 'major',
    label: '绕过类型或静态检查',
    regex: /(@ts-ignore|@ts-nocheck|eslint-disable(?!-next-line\s+no-unused-vars)|@Suppress\s*\(|@SuppressWarnings)/,
  },
  {
    id: 'debug-statement',
    severity: 'minor',
    label: '遗留调试日志/断点',
    regex: /\b(console\.log|debugger)\b/,
    skipTestFiles: true,
  },
  {
    id: 'empty-catch',
    severity: 'major',
    label: '疑似空 catch 吞异常',
    regex: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/,
  },
  {
    id: 'todo-marker',
    severity: 'minor',
    label: '新增 TODO/FIXME/HACK 标记',
    regex: /\b(TODO|FIXME|HACK|XXX)\b/,
  },
];

function isTestLikePath(filePath) {
  const lower = String(filePath || '').toLowerCase();
  return (
    /(?:^|\/)(?:__tests__|tests?|spec|fixtures|mocks)\//.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(lower)
  );
}

/**
 * Pure fast static risk & redline scanner on unified git diff text.
 */
export function analyzeDiffRisk(diffText, options = {}) {
  const riskCfg = options.diffRisk || DEFAULT_DIFF_RISK_CONFIG;
  const maxFiles = Number(riskCfg.maxFiles) || DEFAULT_DIFF_RISK_CONFIG.maxFiles;
  const maxChangedLines = Number(riskCfg.maxChangedLines) || DEFAULT_DIFF_RISK_CONFIG.maxChangedLines;
  const highRiskPaths = Array.isArray(riskCfg.highRiskPaths)
    ? riskCfg.highRiskPaths.map((p) => String(p).toLowerCase())
    : DEFAULT_DIFF_RISK_CONFIG.highRiskPaths.map((p) => p.toLowerCase());
  const isUiTask = Boolean(options.isUiTask);

  const raw = String(diffText || '');
  if (!raw.trim()) {
    const level = isUiTask ? 'medium' : 'low';
    return {
      level,
      filesCount: 0,
      additions: 0,
      deletions: 0,
      highRiskFiles: [],
      findings: [],
      reasons: isUiTask ? ['含 UI 标签（需人工看图确认）'] : [],
    };
  }

  const files = [];
  const findings = [];
  let currentFile = null;
  let totalAdd = 0;
  let totalDel = 0;
  const seenFindingKeys = new Set();

  const lines = raw.split('\n');
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const filePath = m ? m[2] : line.slice('diff --git '.length).trim();
      const lowerPath = filePath.toLowerCase();
      const matchedRiskPatterns = highRiskPaths.filter((pat) => lowerPath.includes(pat));
      currentFile = {
        path: filePath,
        additions: 0,
        deletions: 0,
        highRisk: matchedRiskPatterns.length > 0,
        riskReasons: matchedRiskPatterns,
      };
      files.push(currentFile);
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith('+') && !line.startsWith('+++')) {
      totalAdd += 1;
      currentFile.additions += 1;
      const addedContent = line.slice(1);
      const isTest = isTestLikePath(currentFile.path);
      for (const rule of CODE_SMELL_RULES) {
        if (rule.skipTestFiles && isTest) continue;
        if (rule.regex.test(addedContent)) {
          const dedupKey = `${currentFile.path}:${rule.id}`;
          if (!seenFindingKeys.has(dedupKey) && findings.length < 25) {
            seenFindingKeys.add(dedupKey);
            findings.push({
              ruleId: rule.id,
              severity: rule.severity,
              label: rule.label,
              file: currentFile.path,
              snippet: addedContent.trim().slice(0, 120),
            });
          }
        }
      }
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      totalDel += 1;
      currentFile.deletions += 1;
    }
  }

  const highRiskFiles = files.filter((f) => f.highRisk).map((f) => f.path);
  const reasons = [];
  let level = 'low';

  const bumpLevel = (target) => {
    const order = { low: 0, medium: 1, high: 2 };
    if (order[target] > order[level]) level = target;
  };

  if (highRiskFiles.length > 0) {
    bumpLevel('high');
    reasons.push(`涉及 ${highRiskFiles.length} 个高风险文件（${highRiskFiles.slice(0, 3).join(', ')}${highRiskFiles.length > 3 ? '…' : ''}）`);
  }
  if (files.length > maxFiles) {
    bumpLevel('high');
    reasons.push(`改动文件数偏多（${files.length} 个，阈值 ${maxFiles}）`);
  }
  if (totalAdd + totalDel > maxChangedLines) {
    bumpLevel('high');
    reasons.push(`变更行数较大（+${totalAdd} / -${totalDel}，阈值 ${maxChangedLines}）`);
  }
  const majorFindings = findings.filter((f) => f.severity === 'major');
  if (majorFindings.length > 0) {
    bumpLevel('medium');
    reasons.push(`检测到 ${majorFindings.length} 项代码红线提示（如绕过检查或空 catch）`);
  }
  if (isUiTask) {
    bumpLevel('medium');
    reasons.push('含 UI 标签（建议看图验收）');
  }

  return {
    level,
    filesCount: files.length,
    additions: totalAdd,
    deletions: totalDel,
    highRiskFiles,
    findings,
    reasons,
  };
}
