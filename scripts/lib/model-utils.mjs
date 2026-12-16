import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_REASONING_EFFORTS = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);

export const EFFORT_SHORT_LABELS = {
  auto: '自动',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};

export const EFFORT_OPTION_LABELS = {
  auto: '自动',
  low: '低 (Low)',
  medium: '中 (Medium)',
  high: '高 (High)',
  xhigh: '超高 (Extra)',
  max: '最大 (Max)',
};

// Dynamically discovered via `agy models`, session history, and existing tasks.
// Kept empty by default so the plugin stays model-agnostic across environments.
export const DEFAULT_AGENT_MODELS = [];

const EXACT_LABELS = new Map([
  ['orchestrator', 'Orchestrator'],
]);

const DISPLAY_TO_CANONICAL = new Map(
  [...EXACT_LABELS.entries()].map(([id, label]) => [label.toLowerCase(), id])
);

export function getSupportedEffortsForModel(rawModelId) {
  const id = String(rawModelId || '').trim().toLowerCase();
  if (!id || id === 'auto' || id === 'inherit') {
    return ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
  }
  if (id.includes('orchestrator')) {
    return ['auto', 'medium', 'high'];
  }
  if (id.startsWith('claude-')) {
    return ['auto', 'low', 'medium', 'high', 'max'];
  }
  if (id.startsWith('gemini-')) {
    return ['auto', 'low', 'medium', 'high', 'xhigh'];
  }
  return ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
}

export function normalizeEffortValue(rawEffort) {
  const s = String(rawEffort || '').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'default' || s === 'inherit' || s === '自动') return 'auto';
  if (s === 'extra') return 'xhigh';
  if (VALID_REASONING_EFFORTS.has(s)) return s;
  return 'auto';
}

export function inferModelTier(rawModelId, reasoningEffort = 'auto') {
  const s = String(rawModelId || '').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'inherit' || s === 'default') {
    if (reasoningEffort === 'high' || reasoningEffort === 'xhigh' || reasoningEffort === 'max') {
      return 'pro';
    }
    if (reasoningEffort === 'low') {
      return 'flash';
    }
    return 'inherit';
  }
  if (s === 'flash') return 'flash';
  if (s === 'pro') return 'pro';
  if (/(?:^|[-_/\s])(flash|haiku|lite|mini|nano|fast)(?:$|[-_/\s])/.test(s)) {
    return 'flash';
  }
  return 'pro';
}

export function stripRuntimeVariantSuffix(raw) {
  let s = String(raw || '')
    .trim()
    .replace(/^models\//i, '')
    .trim();
  if (!s) return '';
  s = s.replace(/-tiered(?=-|$)/gi, '');
  s = s.replace(/-\d{8}$/, '');
  return s;
}

/**
 * Splits a potentially suffixed model identifier (e.g. `model-name-high` or `model-name-xhigh`)
 * into `{ baseId, extractedEffort }`.
 */
export function splitModelAndEffortSuffix(raw) {
  const cleaned = stripRuntimeVariantSuffix(raw);
  if (!cleaned) return { baseId: '', extractedEffort: '' };
  const lower = cleaned.toLowerCase();
  if (lower === 'auto' || lower === 'inherit' || lower === 'default' || lower === '自动') {
    return { baseId: '', extractedEffort: '' };
  }
  if (DISPLAY_TO_CANONICAL.has(lower)) {
    return { baseId: DISPLAY_TO_CANONICAL.get(lower), extractedEffort: '' };
  }

  const m = lower.match(/^(.*?)-(low|medium|high|xhigh|extra|max|thinking)$/);
  if (m && m[1]) {
    const baseCandidate = DISPLAY_TO_CANONICAL.get(m[1]) || m[1];
    const effRaw = m[2] === 'extra' ? 'xhigh' : m[2] === 'thinking' ? 'high' : m[2];
    return { baseId: baseCandidate, extractedEffort: effRaw };
  }

  return { baseId: DISPLAY_TO_CANONICAL.get(lower) || lower, extractedEffort: '' };
}

export function normalizeBaseModelId(raw) {
  return splitModelAndEffortSuffix(raw).baseId;
}

export function canonicalizeModelId(raw) {
  return splitModelAndEffortSuffix(raw).baseId;
}

export function formatModelLabel(rawModel) {
  const raw = stripRuntimeVariantSuffix(rawModel);
  if (!raw) return '自动';
  const lower = raw.toLowerCase();
  if (lower === 'auto' || lower === 'inherit' || lower === 'default') {
    return '自动';
  }

  if (EXACT_LABELS.has(lower)) {
    return EXACT_LABELS.get(lower);
  }

  if (/\s/.test(raw) && /[A-Z]/.test(raw)) {
    return raw.replace(/\s+Tiered\b/gi, '').trim();
  }

  const { baseId, extractedEffort } = splitModelAndEffortSuffix(lower);
  const base = baseId || lower;
  const effSuffix =
    extractedEffort && extractedEffort !== 'medium' && EFFORT_SHORT_LABELS[extractedEffort]
      ? ` · ${EFFORT_SHORT_LABELS[extractedEffort]}`
      : '';

  if (EXACT_LABELS.has(base)) {
    return `${EXACT_LABELS.get(base)}${effSuffix}`;
  }

  let m = base.match(/^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/);
  if (m) {
    const family = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    return `Claude ${family} ${m[2]}.${m[3]}${effSuffix}`;
  }

  m = base.match(/^claude-(\d+)-(\d+)-(opus|sonnet|haiku)$/);
  if (m) {
    const family = m[3].charAt(0).toUpperCase() + m[3].slice(1);
    return `Claude ${m[1]}.${m[2]} ${family}${effSuffix}`;
  }

  m = base.match(/^gemini-(\d+(?:\.\d+)?)-([a-z0-9-]+)$/);
  if (m) {
    const ver = m[1];
    const rest = m[2]
      .split('-')
      .filter((tok) => tok && tok !== 'preview' && tok !== 'latest' && tok !== 'tiered')
      .map((tok) => tok.charAt(0).toUpperCase() + tok.slice(1))
      .join(' ');
    return `Gemini ${ver}${rest ? ` ${rest}` : ''}${effSuffix}`;
  }

  m = base.match(/^gemma-(\d+)-(\d+b)(?:-[a-z0-9]+)?$/);
  if (m) {
    return `Gemma ${m[1]} ${m[2].toUpperCase()}${effSuffix}`;
  }

  const generic = base
    .split(/[-_]+/)
    .filter((tok) => tok && tok !== 'tiered')
    .map((tok) => {
      if (/^(gpt|o\d+|ai|llm|vl)$/i.test(tok)) return tok.toUpperCase();
      if (/^\d+b$/i.test(tok)) return tok.toUpperCase();
      return tok.charAt(0).toUpperCase() + tok.slice(1);
    })
    .join(' ');

  return `${generic || raw}${effSuffix}`;
}

/**
 * Normalizes model + reasoningEffort from UI or Agent tool inputs.
 */
export function normalizeModelSelection(
  rawModel,
  rawTier,
  fallbackModelName = '',
  fallbackTier = 'inherit',
  rawEffort = undefined,
  fallbackEffort = 'auto'
) {
  let mStr = String(rawModel ?? '').trim();
  const tStr = String(rawTier ?? '').trim().toLowerCase();

  if (mStr.startsWith('model:')) {
    mStr = mStr.slice(6).trim();
  } else if (mStr.startsWith('tier:')) {
    const tierPart = mStr.slice(5).toLowerCase();
    const eff = rawEffort !== undefined ? normalizeEffortValue(rawEffort) : normalizeEffortValue(fallbackEffort);
    return {
      modelName: '',
      modelTier: tierPart === 'pro' || tierPart === 'flash' ? tierPart : 'inherit',
      reasoningEffort: eff,
    };
  }

  const mLower = mStr.toLowerCase();
  if (mLower === 'auto' || mLower === 'inherit' || mLower === 'default' || mLower === '自动') {
    const eff = rawEffort !== undefined ? normalizeEffortValue(rawEffort) : 'auto';
    return {
      modelName: '',
      modelTier: inferModelTier('', eff),
      reasoningEffort: eff,
    };
  }

  if (mLower === 'pro' || mLower === 'flash') {
    const eff = rawEffort !== undefined ? normalizeEffortValue(rawEffort) : normalizeEffortValue(fallbackEffort);
    return { modelName: '', modelTier: mLower, reasoningEffort: eff };
  }

  if (mStr) {
    const { baseId, extractedEffort } = splitModelAndEffortSuffix(mStr);
    const eff =
      rawEffort !== undefined && String(rawEffort).trim() !== ''
        ? normalizeEffortValue(rawEffort)
        : extractedEffort
          ? normalizeEffortValue(extractedEffort)
          : normalizeEffortValue(fallbackEffort);
    if (baseId) {
      const supported = getSupportedEffortsForModel(baseId);
      const clampedEffort = supported.includes(eff) ? eff : 'auto';
      return {
        modelName: baseId,
        modelTier: inferModelTier(baseId, clampedEffort),
        reasoningEffort: clampedEffort,
      };
    }
  }

  const resolvedEffort =
    rawEffort !== undefined ? normalizeEffortValue(rawEffort) : normalizeEffortValue(fallbackEffort);

  if (rawModel === undefined && fallbackModelName) {
    const { baseId } = splitModelAndEffortSuffix(fallbackModelName);
    if (baseId) {
      const supported = getSupportedEffortsForModel(baseId);
      const clampedEffort = supported.includes(resolvedEffort) ? resolvedEffort : 'auto';
      return {
        modelName: baseId,
        modelTier: inferModelTier(baseId, clampedEffort),
        reasoningEffort: clampedEffort,
      };
    }
  }

  if (tStr === 'pro' || tStr === 'flash' || tStr === 'inherit') {
    return {
      modelName: '',
      modelTier: tStr === 'inherit' ? inferModelTier('', resolvedEffort) : tStr,
      reasoningEffort: resolvedEffort,
    };
  }

  return {
    modelName: '',
    modelTier:
      fallbackTier === 'pro' || fallbackTier === 'flash'
        ? fallbackTier
        : inferModelTier('', resolvedEffort),
    reasoningEffort: resolvedEffort,
  };
}

export function encodeModelSelectValue(modelTier, modelName) {
  const cleanName = canonicalizeModelId(modelName);
  if (cleanName) return cleanName;
  return 'auto';
}

let cachedCliModels = null;
let cachedCliModelsAt = 0;
let cliModelsRefreshInFlight = false;

const CLI_MODELS_CACHE_KEY = 'cli_models_cache';
const CLI_MODELS_TTL_MS = 5 * 60_000;

function parseCliModelsOutput(rawOut) {
  const discovered = [];
  const cleanOut = String(rawOut || '').replace(/\x1b\[[0-9;]*m/g, '');
  const idMatches = cleanOut.match(
    /\b(?:gemini-[a-z0-9.-]+|claude-[a-z0-9.-]+|gemma-[a-z0-9.-]+|orchestrator)\b/gi
  );
  if (idMatches) {
    for (const token of idMatches) {
      const lowerTok = token.toLowerCase();
      if (lowerTok.includes('image') || lowerTok.includes('embedding')) continue;
      const baseId = normalizeBaseModelId(lowerTok);
      if (!baseId) continue;
      const label = formatModelLabel(baseId);
      const existing = discovered.find((m) => m.id === baseId || m.label === label);
      if (existing) {
        if (!Array.isArray(existing.rawIds)) existing.rawIds = [];
        if (!existing.rawIds.includes(lowerTok)) existing.rawIds.push(lowerTok);
      } else {
        discovered.push({
          id: baseId,
          label,
          tier: inferModelTier(baseId),
          efforts: getSupportedEffortsForModel(baseId),
          rawIds: [lowerTok],
        });
      }
    }
  }
  return discovered;
}

function readPersistedCliModels(boardDb) {
  if (!boardDb) return null;
  try {
    const row = boardDb
      .prepare('SELECT value_json, updated_at FROM board_settings WHERE key = ?')
      .get(CLI_MODELS_CACHE_KEY);
    if (!row?.value_json) return null;
    const parsed = JSON.parse(String(row.value_json));
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return {
      models: parsed.filter((m) => m && typeof m.id === 'string' && typeof m.label === 'string'),
      updatedAt: Number(row.updated_at || 0),
    };
  } catch {
    return null;
  }
}

function writePersistedCliModels(boardDb, models) {
  if (!boardDb || !Array.isArray(models) || models.length === 0) return;
  try {
    boardDb
      .prepare(
        `INSERT INTO board_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(CLI_MODELS_CACHE_KEY, JSON.stringify(models), Date.now());
  } catch {}
}

function resolveCandidateAgyBins() {
  const home = os.homedir();
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const raw = [
    process.env.AGY_BIN,
    ...pathDirs.map((d) => path.join(d, 'agy')),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    path.join(home, '.local', 'bin', 'agy'),
    '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
  ].filter(Boolean);

  const unique = [];
  const seenReal = new Set();
  for (const bin of raw) {
    if (!fs.existsSync(bin)) continue;
    let real = bin;
    try {
      real = fs.realpathSync(bin);
    } catch {}
    if (seenReal.has(real)) continue;
    seenReal.add(real);
    unique.push(bin);
  }
  return unique;
}

function refreshAntigravityCliModelsAsync(boardDb) {
  if (cliModelsRefreshInFlight || process.env.TASKBOARD_SKIP_CLI_MODEL_PROBE === '1') return;
  const bins = resolveCandidateAgyBins();
  if (bins.length === 0) return;

  cliModelsRefreshInFlight = true;
  let idx = 0;

  const tryNext = () => {
    if (idx >= bins.length) {
      cachedCliModelsAt = Date.now();
      cliModelsRefreshInFlight = false;
      return;
    }
    const bin = bins[idx++];
    try {
      const child = execFile(
        bin,
        ['models'],
        {
          encoding: 'utf8',
          timeout: 1800,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024,
        },
        (err, stdout) => {
          if (!err && stdout) {
            const discovered = parseCliModelsOutput(stdout);
            if (discovered.length > 0) {
              cachedCliModels = discovered;
              cachedCliModelsAt = Date.now();
              writePersistedCliModels(boardDb, discovered);
              cliModelsRefreshInFlight = false;
              return;
            }
          }
          // Only try another binary path if this one wasn't executable/found; do not chain timeouts.
          if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
            tryNext();
            return;
          }
          cachedCliModelsAt = Date.now();
          cliModelsRefreshInFlight = false;
        }
      );
      child.unref?.();
    } catch {
      tryNext();
    }
  };

  tryNext();
}

function queryAntigravityCliModels(boardDb) {
  const now = Date.now();
  if (cachedCliModels === null) {
    const persisted = readPersistedCliModels(boardDb);
    if (persisted?.models?.length) {
      cachedCliModels = persisted.models;
      cachedCliModelsAt = persisted.updatedAt || 0;
    }
  }
  if (now - cachedCliModelsAt >= CLI_MODELS_TTL_MS) {
    refreshAntigravityCliModelsAsync(boardDb);
  }
  return Array.isArray(cachedCliModels) ? cachedCliModels : [];
}

export function discoverModelContext(boardDb) {
  const cliModels = queryAntigravityCliModels(boardDb);
  const baseList = cliModels.length > 0 ? [...cliModels] : DEFAULT_AGENT_MODELS.map((m) => ({ ...m }));
  const byLabel = new Set(baseList.map((m) => m.label.toLowerCase()));
  const byId = new Set(baseList.map((m) => m.id.toLowerCase()));

  try {
    const rows = boardDb
      .prepare(
        "SELECT model_name FROM session_bindings WHERE model_name != '' ORDER BY updated_at DESC LIMIT 100"
      )
      .all();

    for (const r of rows) {
      const baseId = normalizeBaseModelId(r.model_name);
      if (!baseId || baseId.includes('image')) continue;
      const label = formatModelLabel(baseId);
      if (!byId.has(baseId.toLowerCase()) && !byLabel.has(label.toLowerCase())) {
        byId.add(baseId.toLowerCase());
        byLabel.add(label.toLowerCase());
        baseList.push({
          id: baseId,
          label,
          tier: inferModelTier(baseId),
          efforts: getSupportedEffortsForModel(baseId),
        });
      }
    }
  } catch {}

  try {
    const taskModelRows = boardDb
      .prepare("SELECT DISTINCT model_name FROM tasks WHERE model_name != '' ORDER BY updated_at DESC LIMIT 50")
      .all();
    for (const r of taskModelRows) {
      const baseId = normalizeBaseModelId(r.model_name);
      if (!baseId || baseId.includes('image')) continue;
      const label = formatModelLabel(baseId);
      if (!byId.has(baseId.toLowerCase()) && !byLabel.has(label.toLowerCase())) {
        byId.add(baseId.toLowerCase());
        byLabel.add(label.toLowerCase());
        baseList.push({
          id: baseId,
          label,
          tier: inferModelTier(baseId),
          efforts: getSupportedEffortsForModel(baseId),
        });
      }
    }
  } catch {}

  return {
    models: baseList,
    effortLabels: EFFORT_OPTION_LABELS,
  };
}

export function getCachedCliModels(boardDb) {
  if (Array.isArray(cachedCliModels) && cachedCliModels.length > 0) {
    return cachedCliModels;
  }
  const persisted = readPersistedCliModels(boardDb);
  return Array.isArray(persisted?.models) ? persisted.models : [];
}

/**
 * Resolves the exact `--model=<id>` argument for `agentapi new-conversation`
 * and `agentapi send-message --as-user`. Returns `""` when default/auto should be used.
 */
export function resolveAgentApiModelArg(row = {}, availableModels = []) {
  if (!row || typeof row !== 'object') return '';
  const baseId = canonicalizeModelId(row.model_name ?? row.modelName ?? '');
  const effort = normalizeEffortValue(row.reasoning_effort ?? row.reasoningEffort ?? 'auto');
  const tier = String(row.model_tier || row.modelTier || 'inherit').trim().toLowerCase();

  if (baseId) {
    const matched = Array.isArray(availableModels)
      ? availableModels.find((m) => m && String(m.id || '').toLowerCase() === baseId.toLowerCase())
      : null;
    const rawIds = Array.isArray(matched?.rawIds)
      ? matched.rawIds.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
      : [];

    if (effort !== 'auto') {
      if (baseId.includes('orchestrator')) return baseId;
      const candidate = `${baseId}-${effort}`;
      if (rawIds.length > 0) {
        if (rawIds.includes(candidate)) return candidate;
        if (rawIds.includes(baseId)) return baseId;
      }
      return candidate;
    }

    if (rawIds.length > 0) {
      if (rawIds.includes(baseId)) return baseId;
      if (rawIds.includes(`${baseId}-medium`)) return `${baseId}-medium`;
      if (rawIds.includes(`${baseId}-high`)) return `${baseId}-high`;
      return rawIds[0];
    }
    return baseId;
  }

  if (effort === 'high' || effort === 'xhigh' || effort === 'max') return 'pro';
  if (effort === 'low') return 'flash';
  if (tier === 'pro' || tier === 'flash') return tier;
  return '';
}

export function resolveTaskModelDisplay(row) {
  const modelTier = row.model_tier || row.modelTier || 'inherit';
  const explicitName = canonicalizeModelId(row.model_name ?? row.modelName ?? '');
  const effort = normalizeEffortValue(row.reasoning_effort ?? row.reasoningEffort ?? 'auto');
  const effortShort = effort !== 'auto' ? EFFORT_SHORT_LABELS[effort] || effort : '';

  if (explicitName) {
    const baseLabel = formatModelLabel(explicitName);
    const fullDisplay = effortShort ? `${baseLabel} · ${effortShort}` : baseLabel;
    return {
      modelTier,
      modelName: explicitName,
      reasoningEffort: effort,
      selectValue: explicitName,
      modelDisplay: fullDisplay,
      isAuto: false,
      modelTooltip: effortShort
        ? `指定模型：${baseLabel}（思考强度：${EFFORT_OPTION_LABELS[effort] || effortShort}）`
        : `指定模型：${baseLabel}（思考强度：自动）`,
    };
  }

  if (effortShort) {
    return {
      modelTier,
      modelName: '',
      reasoningEffort: effort,
      selectValue: 'auto',
      modelDisplay: `自动 · ${effortShort}`,
      isAuto: false,
      modelTooltip: `模型由 Agent 自动决定，思考强度：${EFFORT_OPTION_LABELS[effort] || effortShort}`,
    };
  }

  return {
    modelTier,
    modelName: '',
    reasoningEffort: 'auto',
    selectValue: 'auto',
    modelDisplay: '自动',
    isAuto: true,
    modelTooltip: '自动（模型与思考强度均由 Agent 自动决定）',
  };
}
