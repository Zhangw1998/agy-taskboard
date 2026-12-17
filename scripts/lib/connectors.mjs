import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { probeAgentApiBinary } from './config-service.mjs';
import { createProjectConversationViaApi, hasConversationServiceEnv } from './conversation-api.mjs';
import { BoardError, withTransaction } from './db.mjs';
import { DEFAULT_DISPATCH_PROMPT_TEMPLATES, renderDispatchPromptTemplate } from './prompt-templates.mjs';
import { conversationExistsLocally, resolveOfficialProjectId } from './workspace-discovery.mjs';

const execFileAsync = promisify(execFile);

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_SYNC_PAGES = 20;
const CLI_CALL_TIMEOUT_MS = 45_000;
export const STALE_DIAGNOSING_MS = 20 * 60_000;

const DEFAULT_TERMINAL_STATUSES = ['resolved', 'verified', 'closed', 'done'];
const DEFAULT_REJECTED_STATUSES = ['rejected', 'wontfix', 'cancelled', 'canceled', 'duplicate'];
const SECRET_KEY_PATTERN = /(?:token|secret|password|passwd|cookie|api[_-]?key|credential|private[_-]?key|auth)/i;

function safeRealpath(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  const resolved = path.resolve(clean);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function workspaceMatchCandidates(ws) {
  const clean = String(ws || '').trim();
  if (!clean || clean === '__ALL__') return [];
  return [...new Set([path.resolve(clean), safeRealpath(clean)].filter(Boolean))];
}

export function rewindTimestampCursor(cursorStr, ms = 1000) {
  const raw = String(cursorStr || '').trim();
  if (!raw) return '';
  const spaceFmt = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(raw);
  if (spaceFmt) {
    const d = new Date(`${spaceFmt[1]}T${spaceFmt[2]}Z`);
    if (!Number.isNaN(d.getTime())) {
      const rew = new Date(d.getTime() - ms).toISOString();
      return `${rew.slice(0, 10)} ${rew.slice(11, 19)}`;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      return new Date(d.getTime() - ms).toISOString();
    }
  }
  return raw;
}

export function recoverStaleDiagnosingItems(db, nowMs = Date.now()) {
  const threshold = nowMs - STALE_DIAGNOSING_MS;
  const res = db
    .prepare(
      `UPDATE external_items
       SET triage_state = CASE WHEN diagnosis_json IS NOT NULL AND diagnosis_json != '' THEN 'triaged' ELSE 'inbox' END,
           version = version + 1,
           updated_at = ?
       WHERE triage_state = 'diagnosing' AND updated_at <= ?`
    )
    .run(nowMs, threshold);
  return Number(res?.changes || 0);
}

const CONNECTORS_README = `# Taskboard External Connectors

Place external issue/work-item connector plugins in subdirectories here:

\`\`\`
connectors/
  <plugin-id>/
    connector.json   # Manifest + configSchema
    index.mjs        # ESM plugin (or CLI command defined in connector.json)
\`\`\`

Each plugin is discovered automatically by Taskboard without restarting the host.
Secrets entered in the UI are stored only in your local SQLite database (or referenced via \`env:VAR_NAME\`) and are never written to project \`.taskboard.json\` files.

See \`docs/connectors.md\` in the Taskboard plugin repository for the full protocol specification.
`;

export function resolveConnectorsDir(dataDir) {
  return path.join(String(dataDir), 'connectors');
}

export function resolveTriageAttachmentsDir(dataDir) {
  return path.join(String(dataDir), 'attachments');
}

export function ensureConnectorsDir(dataDir) {
  const dir = resolveConnectorsDir(dataDir);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const readmePath = path.join(dir, 'README.md');
    if (!fs.existsSync(readmePath)) {
      fs.writeFileSync(readmePath, CONNECTORS_README, 'utf8');
    }
  } catch {}
  return dir;
}

export function ensureConnectorTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_connections (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      name TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      remote_project_id TEXT NOT NULL DEFAULT '',
      remote_project_name TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      auto_sync_minutes INTEGER NOT NULL DEFAULT 0,
      default_writeback_status TEXT NOT NULL DEFAULT 'resolved',
      terminal_statuses_json TEXT NOT NULL DEFAULT '["resolved","verified","closed","done"]',
      rejected_statuses_json TEXT NOT NULL DEFAULT '["rejected","wontfix","cancelled","canceled","duplicate"]',
      sync_cursor TEXT NOT NULL DEFAULT '',
      last_sync_at INTEGER,
      last_sync_error TEXT,
      status_map_json TEXT NOT NULL DEFAULT '{}',
      users_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ext_conn_ws
      ON external_connections(workspace_path, updated_at DESC);

    CREATE TABLE IF NOT EXISTS external_items (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES external_connections(id) ON DELETE CASCADE,
      plugin_id TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      remote_project_id TEXT NOT NULL DEFAULT '',
      external_key TEXT NOT NULL,
      external_url TEXT NOT NULL DEFAULT '',
      item_type TEXT NOT NULL DEFAULT 'bug',
      title TEXT NOT NULL,
      description_raw TEXT NOT NULL DEFAULT '',
      description_clean TEXT NOT NULL DEFAULT '',
      severity TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT '',
      module TEXT NOT NULL DEFAULT '',
      reporter TEXT NOT NULL DEFAULT '',
      assignee TEXT NOT NULL DEFAULT '',
      remote_status TEXT NOT NULL DEFAULT '',
      remote_status_label TEXT NOT NULL DEFAULT '',
      remote_created_at TEXT NOT NULL DEFAULT '',
      remote_modified_at TEXT NOT NULL DEFAULT '',
      triage_state TEXT NOT NULL DEFAULT 'inbox' CHECK (
        triage_state IN ('inbox', 'diagnosing', 'triaged', 'linked', 'ready_writeback', 'synced', 'ignored')
      ),
      linked_task_id TEXT,
      diagnosis_json TEXT,
      repair_note TEXT NOT NULL DEFAULT '',
      is_hydrated INTEGER NOT NULL DEFAULT 0,
      attachment_count INTEGER NOT NULL DEFAULT 0,
      writeback_at INTEGER,
      writeback_note TEXT NOT NULL DEFAULT '',
      raw_json TEXT NOT NULL DEFAULT '{}',
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(connection_id, external_key)
    );

    CREATE INDEX IF NOT EXISTS idx_ext_items_ws
      ON external_items(workspace_path, triage_state, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ext_items_conn
      ON external_items(connection_id, remote_modified_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ext_items_linked
      ON external_items(linked_task_id)
      WHERE linked_task_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS external_item_attachments (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES external_items(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      sha256 TEXT,
      local_rel_path TEXT,
      mime_type TEXT NOT NULL DEFAULT '',
      byte_size INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cached', 'failed')),
      error TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ext_att_item
      ON external_item_attachments(item_id, id ASC);

    CREATE TABLE IF NOT EXISTS standalone_dispatch_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL CHECK (action IN ('new_conversation', 'send_message')),
      workspace_path TEXT NOT NULL,
      target_conversation_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_standalone_dispatch_pending
      ON standalone_dispatch_queue(status, created_at ASC);
  `);
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

export function maskSecret(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.startsWith('env:')) return value;
  if (value.length <= 6) return `••••${value.slice(-2)}`;
  if (value.length <= 12) return `${value.slice(0, 2)}••••••${value.slice(-2)}`;
  return `${value.slice(0, 4)}••••••••${value.slice(-4)}`;
}

export function stripHtmlToText(input) {
  return String(input || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sniffMime(bytes, contentType = '') {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (ct.startsWith('image/')) return ct;
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('ascii') === 'GIF') {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return ct || 'application/octet-stream';
}

function extFromMime(mime, sourceUrl = '') {
  const map = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
  };
  if (map[mime]) return map[mime];
  const m = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(String(sourceUrl || ''));
  return m ? `.${m[1].toLowerCase()}` : '.bin';
}

function normalizeSchemaFields(rawSchema) {
  if (!Array.isArray(rawSchema)) return [];
  return rawSchema
    .filter((f) => f && typeof f === 'object' && typeof f.key === 'string' && f.key.trim())
    .map((f) => ({
      key: String(f.key).trim(),
      label: String(f.label || f.key).trim(),
      type: ['text', 'secret', 'url', 'number', 'select', 'boolean'].includes(f.type) ? f.type : 'text',
      secret: Boolean(f.secret || f.type === 'secret'),
      required: Boolean(f.required),
      placeholder: String(f.placeholder || ''),
      help: String(f.help || ''),
      default: f.default !== undefined ? f.default : '',
      envFallback: Array.isArray(f.envFallback)
        ? f.envFallback.map((e) => String(e).trim()).filter(Boolean)
        : typeof f.envFallback === 'string' && f.envFallback.trim()
          ? [f.envFallback.trim()]
          : [],
      options: Array.isArray(f.options)
        ? f.options.map((opt) =>
            typeof opt === 'string'
              ? { value: opt, label: opt }
              : { value: String(opt?.value ?? ''), label: String(opt?.label ?? opt?.value ?? '') }
          )
        : [],
    }));
}

function normalizeManifest(raw, dirName, pluginDir) {
  const id = String(raw?.id || dirName || '')
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,48}$/.test(id)) {
    throw new Error(`Invalid connector id "${id}" in ${pluginDir}`);
  }
  const type = raw?.type === 'cli' || Array.isArray(raw?.command) ? 'cli' : 'esm';
  const entry = type === 'esm' ? String(raw?.entry || 'index.mjs').trim() : '';
  const command =
    type === 'cli'
      ? Array.isArray(raw?.command)
        ? raw.command.map((s) => String(s))
        : typeof raw?.command === 'string' && raw.command.trim()
          ? [raw.command.trim()]
          : []
      : [];
  if (type === 'esm' && !entry) {
    throw new Error(`Connector "${id}" missing entry file`);
  }
  if (type === 'cli' && command.length === 0) {
    throw new Error(`CLI connector "${id}" missing command`);
  }

  return {
    id,
    name: String(raw?.name || id).trim(),
    version: String(raw?.version || '0.1.0').trim(),
    description: String(raw?.description || '').trim(),
    icon: String(raw?.icon || '').trim(),
    homepage: String(raw?.homepage || '').trim(),
    type,
    entry,
    command,
    pluginDir,
    capabilities: Array.isArray(raw?.capabilities)
      ? raw.capabilities.map((c) => String(c).trim()).filter(Boolean)
      : ['test', 'sync'],
    configSchema: normalizeSchemaFields(raw?.configSchema),
    defaultWritebackStatus: String(raw?.defaultWritebackStatus || 'resolved').trim(),
    defaultStatusMap:
      raw?.defaultStatusMap && typeof raw.defaultStatusMap === 'object' && !Array.isArray(raw.defaultStatusMap)
        ? Object.fromEntries(
            Object.entries(raw.defaultStatusMap)
              .filter(([k]) => String(k || '').trim())
              .map(([k, v]) => [String(k).trim(), String(v || k).trim()])
          )
        : {},
    defaultTerminalStatuses: Array.isArray(raw?.defaultTerminalStatuses)
      ? raw.defaultTerminalStatuses.map((s) => String(s).trim()).filter(Boolean)
      : [...DEFAULT_TERMINAL_STATUSES],
    defaultRejectedStatuses: Array.isArray(raw?.defaultRejectedStatuses)
      ? raw.defaultRejectedStatuses.map((s) => String(s).trim()).filter(Boolean)
      : [...DEFAULT_REJECTED_STATUSES],
    remoteProjectLabel: String(raw?.remoteProjectLabel || '远端项目 ID').trim(),
    remoteProjectPlaceholder: String(raw?.remoteProjectPlaceholder || '例如项目 ID 或仓库标识').trim(),
  };
}

export function listInstalledConnectors(dataDir) {
  const connectorsDir = ensureConnectorsDir(dataDir);
  const plugins = [];
  const errors = [];

  let entries = [];
  try {
    entries = fs.readdirSync(connectorsDir, { withFileTypes: true });
  } catch {
    return { dir: connectorsDir, plugins: [], errors: [] };
  }

  const dirs = entries
    .filter((ent) => ent.isDirectory() || ent.isSymbolicLink())
    .map((ent) => ent.name)
    .filter((name) => !name.startsWith('.') && !name.startsWith('_'))
    .sort((a, b) => a.localeCompare(b));

  for (const dirName of dirs) {
    const pluginDir = path.join(connectorsDir, dirName);
    const manifestPath = path.join(pluginDir, 'connector.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const manifest = normalizeManifest(raw, dirName, pluginDir);
      if (manifest.type === 'esm') {
        const entryFull = path.resolve(pluginDir, manifest.entry);
        const rel = path.relative(pluginDir, entryFull);
        if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(entryFull)) {
          throw new Error(`Entry file not found: ${manifest.entry}`);
        }
      }
      plugins.push(manifest);
    } catch (err) {
      errors.push({
        dir: dirName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { dir: connectorsDir, plugins, errors };
}

const moduleCache = new Map();

async function loadEsmAdapter(manifest) {
  const entryPath = path.resolve(manifest.pluginDir, manifest.entry);
  let mtime = 0;
  try {
    mtime = Math.trunc(fs.statSync(entryPath).mtimeMs);
  } catch {}
  const cacheKey = `${entryPath}:${mtime}`;
  let instance = moduleCache.get(cacheKey);
  if (!instance) {
    const url = `${pathToFileURL(entryPath).href}?t=${mtime}`;
    const mod = await import(url);
    const exported = mod.default && typeof mod.default === 'object' ? mod.default : mod;
    if (typeof mod.createConnector === 'function') {
      instance = await mod.createConnector({ manifest, pluginDir: manifest.pluginDir });
    } else if (typeof mod.default === 'function') {
      instance = await mod.default({ manifest, pluginDir: manifest.pluginDir });
    } else {
      instance = exported;
    }
    moduleCache.set(cacheKey, instance);
  }
  return {
    manifest,
    async call(method, config, params = {}) {
      const fn = instance && typeof instance[method] === 'function' ? instance[method] : null;
      if (!fn) {
        throw new BoardError('CONNECTOR_UNSUPPORTED', `连接器「${manifest.name}」未实现方法：${method}`);
      }
      return await fn.call(instance, config, params);
    },
    has(method) {
      return Boolean(instance && typeof instance[method] === 'function');
    },
  };
}

function loadCliAdapter(manifest) {
  return {
    manifest,
    has(method) {
      const capMap = {
        testConnection: 'test',
        listProjects: 'projects',
        listItems: 'sync',
        getItem: 'hydrate',
        downloadAttachment: 'attachments',
        listUsers: 'users',
        getStatusMap: 'status_map',
        writeback: 'writeback',
      };
      const cap = capMap[method];
      return !cap || manifest.capabilities.includes(cap);
    },
    async call(method, config, params = {}) {
      const [bin, ...baseArgs] = manifest.command;
      const inputJson = JSON.stringify({ method, config, params });
      const { stdout, stderr } = await new Promise((resolve, reject) => {
        const child = execFile(
          bin,
          baseArgs,
          {
            cwd: manifest.pluginDir,
            timeout: CLI_CALL_TIMEOUT_MS,
            maxBuffer: 24 * 1024 * 1024,
            encoding: 'utf8',
          },
          (err, out, errOut) => {
            if (err) {
              reject(new BoardError('CONNECTOR_CLI_FAILED', `CLI 连接器执行失败：${errOut || err.message}`));
              return;
            }
            resolve({ stdout: out, stderr: errOut });
          }
        );
        if (child.stdin) {
          child.stdin.write(inputJson);
          child.stdin.end();
        }
      });
      const parsed = safeJsonParse(String(stdout || '').trim(), null);
      if (!parsed || typeof parsed !== 'object') {
        throw new BoardError(
          'CONNECTOR_INVALID_RESPONSE',
          `CLI 连接器返回了非 JSON 内容：${String(stdout || stderr || '').slice(0, 200)}`
        );
      }
      if (parsed.ok === false) {
        throw new BoardError('CONNECTOR_ERROR', String(parsed.error || '连接器返回错误'));
      }
      const data = parsed.data !== undefined ? parsed.data : parsed;
      if (method === 'downloadAttachment' && data && typeof data.bytesBase64 === 'string') {
        return {
          bytes: Buffer.from(data.bytesBase64, 'base64'),
          contentType: data.contentType || 'application/octet-stream',
        };
      }
      return data;
    },
  };
}

export async function loadConnectorAdapter(dataDir, pluginId) {
  const catalog = listInstalledConnectors(dataDir);
  const manifest = catalog.plugins.find((p) => p.id === String(pluginId || '').trim());
  if (!manifest) {
    throw new BoardError(
      'CONNECTOR_NOT_FOUND',
      `未找到外部连接器插件「${pluginId}」，请确认已安装至 ${catalog.dir}/${pluginId}/connector.json`
    );
  }
  return manifest.type === 'cli' ? loadCliAdapter(manifest) : await loadEsmAdapter(manifest);
}

export function resolveEffectiveConfig(rawConfig = {}, configSchema = []) {
  const input = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const resolved = { ...input };
  const sources = {};

  for (const field of configSchema) {
    const key = field.key;
    const rawVal = input[key];
    const strVal = rawVal === undefined || rawVal === null ? '' : String(rawVal).trim();

    if (strVal.startsWith('env:')) {
      const envName = strVal.slice(4).trim();
      const envVal = envName ? String(process.env[envName] || '').trim() : '';
      resolved[key] = envVal;
      sources[key] = envVal ? `env:${envName}` : 'none';
      continue;
    }

    if (strVal !== '') {
      resolved[key] = field.type === 'number' ? Number(strVal) : field.type === 'boolean' ? rawVal === true || strVal === 'true' : rawVal;
      sources[key] = 'saved';
      continue;
    }

    let matchedEnv = '';
    let matchedEnvName = '';
    for (const envName of field.envFallback || []) {
      const candidate = String(process.env[envName] || '').trim();
      if (candidate) {
        matchedEnv = candidate;
        matchedEnvName = envName;
        break;
      }
    }
    if (matchedEnv) {
      resolved[key] = matchedEnv;
      sources[key] = `env:${matchedEnvName}`;
      continue;
    }

    if (field.default !== '' && field.default !== undefined) {
      resolved[key] = field.default;
      sources[key] = 'default';
    } else {
      resolved[key] = field.type === 'boolean' ? false : '';
      sources[key] = 'none';
    }
  }

  return { config: resolved, sources };
}

export function sanitizeConfigForUi(rawConfig = {}, configSchema = []) {
  const input = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const { config: resolved, sources } = resolveEffectiveConfig(input, configSchema);
  const safeValues = {};
  const fieldStatus = {};

  for (const field of configSchema) {
    const key = field.key;
    const src = sources[key] || 'none';
    if (field.secret) {
      const effectiveVal = String(resolved[key] || '');
      safeValues[key] = typeof input[key] === 'string' && input[key].trim().startsWith('env:') ? input[key].trim() : '';
      fieldStatus[key] = {
        configured: Boolean(effectiveVal),
        masked: effectiveVal ? maskSecret(effectiveVal) : '',
        source: src,
        hasSavedValue: Boolean(String(input[key] || '').trim()),
      };
    } else {
      safeValues[key] = input[key] !== undefined ? input[key] : field.default ?? '';
      fieldStatus[key] = {
        configured: Boolean(String(resolved[key] ?? '').trim()),
        source: src,
      };
    }
  }

  // Keep any extra non-secret custom keys
  for (const [k, v] of Object.entries(input)) {
    if (k in safeValues) continue;
    safeValues[k] = v;
  }

  return { values: safeValues, fieldStatus };
}

function mergeConfigPreservingSecrets(existingConfig = {}, incomingConfig = {}, configSchema = [], clearSecrets = []) {
  const clearSet = new Set(Array.isArray(clearSecrets) ? clearSecrets.map(String) : []);
  const secretKeys = new Set(configSchema.filter((f) => f.secret).map((f) => f.key));
  const merged = { ...(existingConfig || {}) };

  for (const [k, v] of Object.entries(incomingConfig || {})) {
    if (secretKeys.has(k)) {
      if (clearSet.has(k)) {
        merged[k] = '';
      } else if (v !== undefined && v !== null && String(v).trim() !== '') {
        merged[k] = String(v).trim();
      }
      // Empty incoming secret preserves existing secret unless explicitly cleared.
      continue;
    }
    merged[k] = v;
  }

  for (const k of clearSet) {
    if (secretKeys.has(k)) merged[k] = '';
  }
  return merged;
}

function hydrateConnectionRow(db, row, manifestMap) {
  const manifest = manifestMap.get(row.plugin_id) || null;
  const rawConfig = safeJsonParse(row.config_json, {});
  const sanitized = sanitizeConfigForUi(rawConfig, manifest?.configSchema || []);
  const countRow = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN triage_state IN ('inbox', 'triaged') THEN 1 ELSE 0 END) AS inbox_count,
         SUM(CASE WHEN triage_state IN ('diagnosing', 'linked') THEN 1 ELSE 0 END) AS active_count,
         SUM(CASE WHEN triage_state = 'ready_writeback' THEN 1 ELSE 0 END) AS writeback_count
       FROM external_items
       WHERE connection_id = ?`
    )
    .get(row.id);

  return {
    id: row.id,
    pluginId: row.plugin_id,
    pluginName: manifest?.name || row.plugin_id,
    pluginInstalled: Boolean(manifest),
    capabilities: manifest?.capabilities || [],
    name: row.name,
    workspacePath: row.workspace_path,
    remoteProjectId: row.remote_project_id || '',
    remoteProjectName: row.remote_project_name || '',
    enabled: Boolean(row.enabled),
    autoSyncMinutes: Number(row.auto_sync_minutes || 0),
    defaultWritebackStatus: row.default_writeback_status || manifest?.defaultWritebackStatus || 'resolved',
    terminalStatuses: safeJsonParse(row.terminal_statuses_json, DEFAULT_TERMINAL_STATUSES),
    rejectedStatuses: safeJsonParse(row.rejected_statuses_json, DEFAULT_REJECTED_STATUSES),
    syncCursor: row.sync_cursor || '',
    lastSyncAt: row.last_sync_at ? Number(row.last_sync_at) : null,
    lastSyncError: row.last_sync_error || '',
    statusMap: safeJsonParse(row.status_map_json, {}),
    users: safeJsonParse(row.users_json, []),
    config: sanitized.values,
    fieldStatus: sanitized.fieldStatus,
    counts: {
      total: Number(countRow?.total || 0),
      inbox: Number(countRow?.inbox_count || 0),
      active: Number(countRow?.active_count || 0),
      readyWriteback: Number(countRow?.writeback_count || 0),
    },
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listConnectorsAndConnections(db, dataDir, { workspacePath = '' } = {}) {
  const catalog = listInstalledConnectors(dataDir);
  const manifestMap = new Map(catalog.plugins.map((p) => [p.id, p]));
  const wsCandidates = workspaceMatchCandidates(workspacePath);
  const rows =
    wsCandidates.length === 2
      ? db
          .prepare('SELECT * FROM external_connections WHERE workspace_path IN (?, ?) ORDER BY updated_at DESC')
          .all(wsCandidates[0], wsCandidates[1])
      : wsCandidates.length === 1
        ? db
            .prepare('SELECT * FROM external_connections WHERE workspace_path = ? ORDER BY updated_at DESC')
            .all(wsCandidates[0])
        : db.prepare('SELECT * FROM external_connections ORDER BY updated_at DESC').all();

  return {
    connectorsDir: catalog.dir,
    plugins: catalog.plugins.map((p) => ({
      id: p.id,
      name: p.name,
      version: p.version,
      description: p.description,
      icon: p.icon,
      homepage: p.homepage,
      type: p.type,
      capabilities: p.capabilities,
      configSchema: p.configSchema,
      defaultWritebackStatus: p.defaultWritebackStatus,
      defaultStatusMap: p.defaultStatusMap,
      defaultTerminalStatuses: p.defaultTerminalStatuses,
      defaultRejectedStatuses: p.defaultRejectedStatuses,
      remoteProjectLabel: p.remoteProjectLabel,
      remoteProjectPlaceholder: p.remoteProjectPlaceholder,
    })),
    pluginErrors: catalog.errors,
    connections: rows.map((row) => hydrateConnectionRow(db, row, manifestMap)),
  };
}

export function saveConnection(db, dataDir, input = {}) {
  const pluginId = String(input.pluginId || '').trim();
  const workspacePath = String(input.workspacePath || '').trim();
  if (!pluginId) throw new BoardError('INVALID_INPUT', '请选择外部连接器插件。');
  if (!workspacePath || workspacePath === '__ALL__') {
    throw new BoardError('INVALID_INPUT', '请为连接实例选择一个具体的本地项目目录。');
  }
  const resolvedWs = path.resolve(workspacePath);
  const catalog = listInstalledConnectors(dataDir);
  const manifest = catalog.plugins.find((p) => p.id === pluginId);
  if (!manifest) {
    throw new BoardError('CONNECTOR_NOT_FOUND', `未找到已安装的连接器插件：${pluginId}`);
  }

  const existing = input.id
    ? db.prepare('SELECT * FROM external_connections WHERE id = ?').get(String(input.id))
    : null;
  const id = existing ? existing.id : `conn-${crypto.randomBytes(4).toString('hex')}`;
  const existingConfig = existing ? safeJsonParse(existing.config_json, {}) : {};
  const mergedConfig = mergeConfigPreservingSecrets(
    existingConfig,
    input.config && typeof input.config === 'object' ? input.config : {},
    manifest.configSchema,
    input.clearSecrets
  );

  const remoteProjectId = String(input.remoteProjectId ?? existing?.remote_project_id ?? '').trim();
  const remoteProjectName = String(input.remoteProjectName ?? existing?.remote_project_name ?? '').trim();
  const name =
    String(input.name || '').trim() ||
    existing?.name ||
    (remoteProjectName ? `${manifest.name} · ${remoteProjectName}` : `${manifest.name} · ${path.basename(resolvedWs)}`);
  const enabled = input.enabled === undefined ? (existing ? Boolean(existing.enabled) : true) : Boolean(input.enabled);
  const autoSyncMinutes = Math.max(
    0,
    Math.min(1440, Number(input.autoSyncMinutes ?? existing?.auto_sync_minutes ?? 0) || 0)
  );
  const defaultWritebackStatus =
    String(input.defaultWritebackStatus ?? existing?.default_writeback_status ?? manifest.defaultWritebackStatus).trim() ||
    'resolved';
  const terminalStatuses = Array.isArray(input.terminalStatuses)
    ? input.terminalStatuses.map((s) => String(s).trim()).filter(Boolean)
    : existing
      ? safeJsonParse(existing.terminal_statuses_json, manifest.defaultTerminalStatuses)
      : manifest.defaultTerminalStatuses;
  const rejectedStatuses = Array.isArray(input.rejectedStatuses)
    ? input.rejectedStatuses.map((s) => String(s).trim()).filter(Boolean)
    : existing
      ? safeJsonParse(existing.rejected_statuses_json, manifest.defaultRejectedStatuses)
      : manifest.defaultRejectedStatuses;

  const now = Date.now();
  const remoteChanged = existing && existing.remote_project_id !== remoteProjectId;

  withTransaction(db, () => {
    if (existing) {
      db.prepare(
        `UPDATE external_connections
         SET plugin_id = ?, name = ?, workspace_path = ?, remote_project_id = ?, remote_project_name = ?,
             config_json = ?, enabled = ?, auto_sync_minutes = ?, default_writeback_status = ?,
             terminal_statuses_json = ?, rejected_statuses_json = ?,
             sync_cursor = CASE WHEN ? THEN '' ELSE sync_cursor END,
             updated_at = ?
         WHERE id = ?`
      ).run(
        pluginId,
        name,
        resolvedWs,
        remoteProjectId,
        remoteProjectName,
        JSON.stringify(mergedConfig),
        enabled ? 1 : 0,
        autoSyncMinutes,
        defaultWritebackStatus,
        JSON.stringify(terminalStatuses),
        JSON.stringify(rejectedStatuses),
        remoteChanged ? 1 : 0,
        now,
        id
      );
    } else {
      db.prepare(
        `INSERT INTO external_connections (
          id, plugin_id, name, workspace_path, remote_project_id, remote_project_name,
          config_json, enabled, auto_sync_minutes, default_writeback_status,
          terminal_statuses_json, rejected_statuses_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        pluginId,
        name,
        resolvedWs,
        remoteProjectId,
        remoteProjectName,
        JSON.stringify(mergedConfig),
        enabled ? 1 : 0,
        autoSyncMinutes,
        defaultWritebackStatus,
        JSON.stringify(terminalStatuses),
        JSON.stringify(rejectedStatuses),
        now,
        now
      );
    }
  });

  const manifestMap = new Map(catalog.plugins.map((p) => [p.id, p]));
  const saved = db.prepare('SELECT * FROM external_connections WHERE id = ?').get(id);
  return hydrateConnectionRow(db, saved, manifestMap);
}

export function deleteConnection(db, connectionId) {
  const id = String(connectionId || '').trim();
  const row = db.prepare('SELECT id FROM external_connections WHERE id = ?').get(id);
  if (!row) throw new BoardError('CONNECTION_NOT_FOUND', `未找到连接配置：${id}`);
  db.prepare('DELETE FROM external_connections WHERE id = ?').run(id);
  return { deletedId: id };
}

async function resolveAdapterAndConfig(db, dataDir, { connectionId = '', pluginId = '', config = {} } = {}) {
  let connRow = null;
  if (connectionId) {
    connRow = db.prepare('SELECT * FROM external_connections WHERE id = ?').get(String(connectionId));
    if (!connRow) throw new BoardError('CONNECTION_NOT_FOUND', `未找到连接配置：${connectionId}`);
  }
  const effPluginId = String(pluginId || connRow?.plugin_id || '').trim();
  const adapter = await loadConnectorAdapter(dataDir, effPluginId);
  const savedRaw = connRow ? safeJsonParse(connRow.config_json, {}) : {};
  const mergedRaw = mergeConfigPreservingSecrets(savedRaw, config || {}, adapter.manifest.configSchema);
  const { config: effectiveConfig, sources } = resolveEffectiveConfig(mergedRaw, adapter.manifest.configSchema);
  return { connRow, adapter, effectiveConfig, sources };
}

export async function testConnectorConnection(db, dataDir, input = {}) {
  const started = Date.now();
  const { connRow, adapter, effectiveConfig, sources } = await resolveAdapterAndConfig(db, dataDir, input);
  const remoteProjectId = String(input.remoteProjectId ?? connRow?.remote_project_id ?? '').trim();
  try {
    const res = await adapter.call('testConnection', effectiveConfig, { remoteProjectId });
    return {
      ok: res?.ok !== false,
      account: String(res?.account || res?.nick || '').trim(),
      projectCount: Number(res?.projectCount ?? 0) || 0,
      workspaceVerified: Boolean(res?.workspaceVerified),
      remoteProjectName: String(res?.remoteProjectName || res?.workspaceName || '').trim(),
      message: String(res?.message || '').trim(),
      error: res?.ok === false ? String(res?.error || '连接测试失败') : '',
      latencyMs: Number(res?.latencyMs || Date.now() - started),
      sources,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - started,
      sources,
    };
  }
}

export async function listConnectorRemoteProjects(db, dataDir, input = {}) {
  const { adapter, effectiveConfig } = await resolveAdapterAndConfig(db, dataDir, input);
  if (!adapter.has('listProjects')) {
    return { projects: [], supported: false };
  }
  const rawList = await adapter.call('listProjects', effectiveConfig, {});
  const items = Array.isArray(rawList) ? rawList : Array.isArray(rawList?.projects) ? rawList.projects : [];
  return {
    supported: true,
    projects: items
      .filter((item) => item && item.id !== undefined && item.id !== null && String(item.id).trim() !== '')
      .map((item) => ({
        id: String(item.id).trim(),
        name: String(item.name || item.id).trim(),
        category: String(item.category || '').trim(),
        status: String(item.status || '').trim(),
      })),
  };
}

export async function getConnectorStatusMap(db, dataDir, input = {}) {
  const { connRow, adapter, effectiveConfig } = await resolveAdapterAndConfig(db, dataDir, input);
  const remoteProjectId = String(input.remoteProjectId ?? connRow?.remote_project_id ?? '').trim();
  const fallbackMap = {
    ...(adapter.manifest.defaultStatusMap || {}),
    ...(connRow ? safeJsonParse(connRow.status_map_json, {}) : {}),
  };
  if (!adapter.has('getStatusMap')) {
    return { supported: false, statusMap: fallbackMap };
  }
  try {
    const res = await adapter.call('getStatusMap', effectiveConfig, { remoteProjectId, force: Boolean(input.force) });
    const rawMap = res && typeof res === 'object' ? (res.map && typeof res.map === 'object' ? res.map : res) : {};
    const merged = { ...fallbackMap };
    for (const [k, v] of Object.entries(rawMap || {})) {
      const ck = String(k || '').trim();
      if (ck) merged[ck] = String(v || ck).trim();
    }
    return { supported: true, statusMap: merged };
  } catch (err) {
    return {
      supported: true,
      statusMap: fallbackMap,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}

function normalizeRemoteItem(raw, connRow, statusMap = {}) {
  const externalKey = String(raw?.externalKey ?? raw?.id ?? '').trim();
  const descriptionRaw = String(raw?.descriptionRaw ?? raw?.description ?? '');
  const descriptionClean = String(raw?.descriptionClean || '').trim() || stripHtmlToText(descriptionRaw);
  const remoteStatus = String(raw?.remoteStatus ?? raw?.status ?? '').trim();
  const remoteStatusLabel =
    String(raw?.remoteStatusLabel || '').trim() ||
    (remoteStatus && statusMap[remoteStatus]) ||
    remoteStatus;

  return {
    id: `${connRow.id}:${externalKey}`,
    connectionId: connRow.id,
    pluginId: connRow.plugin_id,
    workspacePath: connRow.workspace_path,
    remoteProjectId: String(raw?.remoteProjectId || connRow.remote_project_id || ''),
    externalKey,
    externalUrl: String(raw?.externalUrl || raw?.url || '').trim(),
    itemType: String(raw?.itemType || raw?.type || 'bug').trim() || 'bug',
    title: String(raw?.title || '(无标题)').trim(),
    descriptionRaw,
    descriptionClean,
    severity: String(raw?.severity || '').trim(),
    priority: String(raw?.priority || '').trim(),
    module: String(raw?.module || '').trim(),
    reporter: String(raw?.reporter || '').trim(),
    assignee: String(raw?.assignee || raw?.owner || '').trim(),
    remoteStatus,
    remoteStatusLabel,
    remoteCreatedAt: String(raw?.remoteCreatedAt || raw?.createdAt || '').trim(),
    remoteModifiedAt: String(raw?.remoteModifiedAt || raw?.modifiedAt || '').trim(),
    attachmentCount: Number(raw?.attachmentCount || 0) || 0,
    rawJson: JSON.stringify(raw?.raw || raw || {}),
  };
}

function deriveSyncedTriageState(existingState, remoteStatus, terminalSet, rejectedSet) {
  const rs = String(remoteStatus || '').trim().toLowerCase();
  const isTerminal = rs && terminalSet.has(rs);
  const isRejected = rs && rejectedSet.has(rs);

  if (!existingState) {
    if (isRejected) return 'ignored';
    if (isTerminal) return 'synced';
    return 'inbox';
  }
  if (isRejected) {
    return existingState === 'linked' || existingState === 'ready_writeback' ? existingState : 'ignored';
  }
  if (isTerminal) {
    return existingState === 'inbox' || existingState === 'triaged' || existingState === 'ready_writeback'
      ? 'synced'
      : existingState;
  }
  // Remote reopened while locally marked synced/ignored -> bring back to inbox
  if (existingState === 'synced' || existingState === 'ignored') {
    return 'inbox';
  }
  return existingState;
}

export async function syncConnection(db, dataDir, connectionId, { full = false } = {}) {
  const { connRow, adapter, effectiveConfig } = await resolveAdapterAndConfig(db, dataDir, { connectionId });
  const remoteProjectId = String(connRow.remote_project_id || '').trim();
  const terminalSet = new Set(
    safeJsonParse(connRow.terminal_statuses_json, DEFAULT_TERMINAL_STATUSES).map((s) => String(s).toLowerCase())
  );
  const rejectedSet = new Set(
    safeJsonParse(connRow.rejected_statuses_json, DEFAULT_REJECTED_STATUSES).map((s) => String(s).toLowerCase())
  );

  let statusMap = safeJsonParse(connRow.status_map_json, {});
  let users = safeJsonParse(connRow.users_json, []);

  try {
    if (adapter.has('getStatusMap')) {
      try {
        const res = await adapter.call('getStatusMap', effectiveConfig, { remoteProjectId, force: full });
        const mapObj = res && typeof res === 'object' ? (res.map && typeof res.map === 'object' ? res.map : res) : null;
        if (mapObj && Object.keys(mapObj).length > 0) statusMap = mapObj;
      } catch {}
    }
    if (adapter.has('listUsers') && (full || users.length === 0)) {
      try {
        const res = await adapter.call('listUsers', effectiveConfig, { remoteProjectId });
        const list = Array.isArray(res) ? res : Array.isArray(res?.users) ? res.users : [];
        if (list.length > 0) {
          users = list
            .map((u) => ({
              id: String(u?.id ?? u?.user ?? u?.name ?? '').trim(),
              name: String(u?.name ?? u?.user ?? u?.id ?? '').trim(),
              email: String(u?.email || '').trim(),
            }))
            .filter((u) => u.id);
        }
      } catch {}
    }

    const cutoff = full ? '' : String(connRow.sync_cursor || '');
    const querySince = cutoff ? rewindTimestampCursor(cutoff, 1000) : '';
    let page = 1;
    let cursor = querySince;
    let maxCursor = cutoff;
    let fetched = 0;
    let created = 0;
    let updated = 0;
    const changedIds = [];
    const now = Date.now();

    while (page <= MAX_SYNC_PAGES) {
      const res = await adapter.call('listItems', effectiveConfig, {
        remoteProjectId,
        since: querySince || undefined,
        cursor: cursor || undefined,
        page,
        limit: 200,
        full,
      });
      const list = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
      if (list.length === 0) break;

      let reachedCutoff = false;
      withTransaction(db, () => {
        for (const raw of list) {
          const item = normalizeRemoteItem(raw, connRow, statusMap);
          if (!item.externalKey) continue;
          if (cutoff && item.remoteModifiedAt && item.remoteModifiedAt < cutoff) {
            reachedCutoff = true;
            continue;
          }
          const existing = db
            .prepare(
              'SELECT id, triage_state, linked_task_id, is_hydrated, attachment_count, remote_modified_at, remote_status, title, version FROM external_items WHERE id = ?'
            )
            .get(item.id);
          if (
            cutoff &&
            item.remoteModifiedAt === cutoff &&
            existing &&
            existing.remote_modified_at === item.remoteModifiedAt &&
            existing.remote_status === item.remoteStatus &&
            existing.title === item.title
          ) {
            continue;
          }
          const nextState = deriveSyncedTriageState(
            existing?.triage_state || null,
            item.remoteStatus,
            terminalSet,
            rejectedSet
          );

          if (existing) {
            db.prepare(
              `UPDATE external_items
               SET external_url = CASE WHEN ? != '' THEN ? ELSE external_url END,
                   item_type = ?,
                   title = ?,
                   description_raw = CASE WHEN is_hydrated = 1 AND ? = '' THEN description_raw ELSE ? END,
                   description_clean = CASE WHEN is_hydrated = 1 AND ? = '' THEN description_clean ELSE ? END,
                   severity = ?,
                   priority = ?,
                   module = ?,
                   reporter = ?,
                   assignee = ?,
                   remote_status = ?,
                   remote_status_label = ?,
                   remote_created_at = ?,
                   remote_modified_at = ?,
                   triage_state = ?,
                   attachment_count = MAX(attachment_count, ?),
                   raw_json = ?,
                   version = version + 1,
                   updated_at = ?
               WHERE id = ?`
            ).run(
              item.externalUrl,
              item.externalUrl,
              item.itemType,
              item.title,
              item.descriptionRaw,
              item.descriptionRaw,
              item.descriptionClean,
              item.descriptionClean,
              item.severity,
              item.priority,
              item.module,
              item.reporter,
              item.assignee,
              item.remoteStatus,
              item.remoteStatusLabel,
              item.remoteCreatedAt,
              item.remoteModifiedAt,
              nextState,
              item.attachmentCount,
              item.rawJson,
              now,
              item.id
            );
            if (existing.linked_task_id && item.remoteStatus) {
              db.prepare('UPDATE tasks SET remote_status = ? WHERE id = ?').run(
                item.remoteStatus,
                existing.linked_task_id
              );
            }
            updated++;
          } else {
            db.prepare(
              `INSERT INTO external_items (
                id, connection_id, plugin_id, workspace_path, remote_project_id,
                external_key, external_url, item_type, title, description_raw, description_clean,
                severity, priority, module, reporter, assignee, remote_status, remote_status_label,
                remote_created_at, remote_modified_at, triage_state, attachment_count, raw_json,
                version, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
            ).run(
              item.id,
              item.connectionId,
              item.pluginId,
              item.workspacePath,
              item.remoteProjectId,
              item.externalKey,
              item.externalUrl,
              item.itemType,
              item.title,
              item.descriptionRaw,
              item.descriptionClean,
              item.severity,
              item.priority,
              item.module,
              item.reporter,
              item.assignee,
              item.remoteStatus,
              item.remoteStatusLabel,
              item.remoteCreatedAt,
              item.remoteModifiedAt,
              nextState,
              item.attachmentCount,
              item.rawJson,
              now,
              now
            );
            created++;
          }
          changedIds.push(item.id);
          if (item.remoteModifiedAt && item.remoteModifiedAt > maxCursor) {
            maxCursor = item.remoteModifiedAt;
          }
          fetched++;
        }
      });

      if (res && typeof res === 'object' && res.nextCursor && res.nextCursor !== cursor) {
        cursor = String(res.nextCursor);
        if (cursor > maxCursor) maxCursor = cursor;
      }
      const hasMore =
        res && typeof res === 'object' && typeof res.hasMore === 'boolean'
          ? res.hasMore
          : !reachedCutoff && list.length >= 200;
      if (!hasMore) break;
      page++;
    }

    db.prepare(
      `UPDATE external_connections
       SET sync_cursor = ?, last_sync_at = ?, last_sync_error = NULL,
           status_map_json = ?, users_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(maxCursor, now, JSON.stringify(statusMap), JSON.stringify(users), now, connRow.id);

    return {
      ok: true,
      connectionId: connRow.id,
      fetched,
      created,
      updated,
      changedIds,
      syncCursor: maxCursor,
      syncedAt: now,
      full,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare('UPDATE external_connections SET last_sync_error = ?, updated_at = ? WHERE id = ?').run(
      msg.slice(0, 500),
      Date.now(),
      connRow.id
    );
    throw err;
  }
}

async function cacheAttachmentFile({ db, dataDir, adapter, effectiveConfig, itemRow, att, index, force = false }) {
  const attId = `${itemRow.id}:${index}`;
  const existing = db.prepare('SELECT * FROM external_item_attachments WHERE id = ?').get(attId);
  const attachDir = resolveTriageAttachmentsDir(dataDir);
  if (
    !force &&
    existing &&
    existing.status === 'cached' &&
    existing.local_rel_path &&
    fs.existsSync(path.join(attachDir, existing.local_rel_path))
  ) {
    return existing;
  }

  const sourceUrl = String(att?.sourceUrl || att?.downloadUrl || att?.url || '').trim();
  const name = String(att?.name || path.basename(sourceUrl.split('?')[0] || '') || `attachment-${index + 1}`).trim();
  const now = Date.now();

  try {
    let bytes = null;
    let contentType = String(att?.mimeType || '');

    if (adapter.has('downloadAttachment')) {
      const dl = await adapter.call('downloadAttachment', effectiveConfig, {
        remoteProjectId: itemRow.remote_project_id,
        externalKey: itemRow.external_key,
        sourceUrl,
        downloadUrl: att?.downloadUrl || '',
        attachment: att,
      });
      if (dl && dl.bytes) {
        bytes = Buffer.isBuffer(dl.bytes) ? dl.bytes : Buffer.from(dl.bytes);
        contentType = dl.contentType || contentType;
      }
    } else if (/^https?:\/\//i.test(att?.downloadUrl || sourceUrl)) {
      const targetUrl = att?.downloadUrl || sourceUrl;
      const resp = await fetch(targetUrl, { signal: AbortSignal.timeout(30_000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      bytes = Buffer.from(await resp.arrayBuffer());
      contentType = resp.headers.get('content-type') || contentType;
    }

    if (!bytes || bytes.length === 0) {
      throw new Error('未能获取附件内容');
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`附件体积超过上限（${Math.round(bytes.length / 1024 / 1024)}MB > 10MB）`);
    }

    const mime = sniffMime(bytes, contentType);
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const ext = extFromMime(mime, att?.downloadUrl || sourceUrl);
    const fileName = `${sha}${ext}`;
    fs.mkdirSync(attachDir, { recursive: true });
    const fullPath = path.join(attachDir, fileName);
    if (!fs.existsSync(fullPath)) {
      fs.writeFileSync(fullPath, bytes);
    }

    db.prepare(
      `INSERT INTO external_item_attachments (
        id, item_id, name, source_url, sha256, local_rel_path, mime_type, byte_size, status, error, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cached', NULL, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        source_url = excluded.source_url,
        sha256 = excluded.sha256,
        local_rel_path = excluded.local_rel_path,
        mime_type = excluded.mime_type,
        byte_size = excluded.byte_size,
        status = 'cached',
        error = NULL`
    ).run(attId, itemRow.id, name, sourceUrl, sha, fileName, mime, bytes.length, now);

    return db.prepare('SELECT * FROM external_item_attachments WHERE id = ?').get(attId);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    db.prepare(
      `INSERT INTO external_item_attachments (
        id, item_id, name, source_url, status, error, created_at
      ) VALUES (?, ?, ?, ?, 'failed', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        source_url = excluded.source_url,
        status = 'failed',
        error = excluded.error`
    ).run(attId, itemRow.id, name, sourceUrl, errMsg.slice(0, 300), now);
    return db.prepare('SELECT * FROM external_item_attachments WHERE id = ?').get(attId);
  }
}

export async function hydrateExternalItem(db, dataDir, itemId, { force = false } = {}) {
  const row = db.prepare('SELECT * FROM external_items WHERE id = ?').get(String(itemId || ''));
  if (!row) throw new BoardError('ITEM_NOT_FOUND', `未找到外部工单：${itemId}`);
  if (row.is_hydrated && !force) {
    return getExternalItemDetail(db, dataDir, row.id);
  }

  const { connRow, adapter, effectiveConfig } = await resolveAdapterAndConfig(db, dataDir, {
    connectionId: row.connection_id,
  });
  const statusMap = safeJsonParse(connRow.status_map_json, {});

  if (!adapter.has('getItem')) {
    db.prepare('UPDATE external_items SET is_hydrated = 1, updated_at = ? WHERE id = ?').run(Date.now(), row.id);
    return getExternalItemDetail(db, dataDir, row.id);
  }

  const res = await adapter.call('getItem', effectiveConfig, {
    remoteProjectId: row.remote_project_id,
    externalKey: row.external_key,
  });
  const remoteRaw = res && typeof res === 'object' ? (res.item || res) : null;
  const attachments = Array.isArray(res?.attachments) ? res.attachments : [];

  let cachedCount = 0;
  const activeAttIds = new Set();
  for (let i = 0; i < attachments.length; i++) {
    activeAttIds.add(`${row.id}:${i}`);
    const savedAtt = await cacheAttachmentFile({
      db,
      dataDir,
      adapter,
      effectiveConfig,
      itemRow: row,
      att: attachments[i],
      index: i,
      force,
    });
    if (savedAtt?.status === 'cached') cachedCount++;
  }
  if (Array.isArray(res?.attachments)) {
    const existingAttRows = db.prepare('SELECT id FROM external_item_attachments WHERE item_id = ?').all(row.id);
    for (const oldAtt of existingAttRows) {
      if (!activeAttIds.has(oldAtt.id)) {
        db.prepare('DELETE FROM external_item_attachments WHERE id = ?').run(oldAtt.id);
      }
    }
  }

  const now = Date.now();
  if (remoteRaw && typeof remoteRaw === 'object') {
    const norm = normalizeRemoteItem({ ...remoteRaw, externalKey: row.external_key }, connRow, statusMap);
    db.prepare(
      `UPDATE external_items
       SET external_url = CASE WHEN ? != '' THEN ? ELSE external_url END,
           title = CASE WHEN ? != '' THEN ? ELSE title END,
           description_raw = CASE WHEN ? != '' THEN ? ELSE description_raw END,
           description_clean = CASE WHEN ? != '' THEN ? ELSE description_clean END,
           severity = CASE WHEN ? != '' THEN ? ELSE severity END,
           priority = CASE WHEN ? != '' THEN ? ELSE priority END,
           module = CASE WHEN ? != '' THEN ? ELSE module END,
           reporter = CASE WHEN ? != '' THEN ? ELSE reporter END,
           assignee = CASE WHEN ? != '' THEN ? ELSE assignee END,
           remote_status = CASE WHEN ? != '' THEN ? ELSE remote_status END,
           remote_status_label = CASE WHEN ? != '' THEN ? ELSE remote_status_label END,
           remote_modified_at = CASE WHEN ? != '' THEN ? ELSE remote_modified_at END,
           attachment_count = ?,
           is_hydrated = 1,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`
    ).run(
      norm.externalUrl,
      norm.externalUrl,
      norm.title,
      norm.title,
      norm.descriptionRaw,
      norm.descriptionRaw,
      norm.descriptionClean,
      norm.descriptionClean,
      norm.severity,
      norm.severity,
      norm.priority,
      norm.priority,
      norm.module,
      norm.module,
      norm.reporter,
      norm.reporter,
      norm.assignee,
      norm.assignee,
      norm.remoteStatus,
      norm.remoteStatus,
      norm.remoteStatusLabel,
      norm.remoteStatusLabel,
      norm.remoteModifiedAt,
      norm.remoteModifiedAt,
      Math.max(cachedCount, attachments.length, Number(row.attachment_count || 0)),
      now,
      row.id
    );
  } else {
    db.prepare('UPDATE external_items SET is_hydrated = 1, attachment_count = ?, updated_at = ? WHERE id = ?').run(
      Math.max(cachedCount, attachments.length),
      now,
      row.id
    );
  }

  return getExternalItemDetail(db, dataDir, row.id);
}

export function readExternalAttachmentDataUrl(db, dataDir, attachmentId) {
  const att = db.prepare('SELECT * FROM external_item_attachments WHERE id = ?').get(String(attachmentId || ''));
  if (!att) throw new BoardError('ATTACHMENT_NOT_FOUND', `未找到附件：${attachmentId}`);
  if (!att.local_rel_path || att.status !== 'cached') {
    throw new BoardError('ATTACHMENT_NOT_CACHED', att.error || '附件尚未缓存，请先刷新详情。');
  }
  const attachDir = resolveTriageAttachmentsDir(dataDir);
  const fullPath = path.resolve(attachDir, att.local_rel_path);
  const rel = path.relative(attachDir, fullPath);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(fullPath)) {
    throw new BoardError('ATTACHMENT_MISSING', '本地附件缓存文件不存在。');
  }
  const stat = fs.statSync(fullPath);
  if (stat.size > MAX_ATTACHMENT_BYTES) {
    throw new BoardError('ATTACHMENT_TOO_LARGE', '附件文件过大，无法内联预览。');
  }
  const mime = att.mime_type || 'application/octet-stream';
  const buf = fs.readFileSync(fullPath);
  return {
    id: att.id,
    itemId: att.item_id,
    name: att.name,
    mimeType: mime,
    byteSize: stat.size,
    localPath: fullPath,
    isImage: mime.startsWith('image/'),
    dataUrl: mime.startsWith('image/') ? `data:${mime};base64,${buf.toString('base64')}` : '',
  };
}

function computeEffectiveStage(row) {
  const triage = String(row.triage_state || 'inbox');
  const linkedStatus = String(row.linked_task_status || '');
  if (triage === 'synced') return 'synced';
  if (triage === 'ignored') return 'ignored';
  if (triage === 'ready_writeback') return 'ready_writeback';
  if (triage === 'linked') {
    if (linkedStatus === 'review' || linkedStatus === 'done') return 'ready_writeback';
    return 'in_progress';
  }
  if (triage === 'diagnosing') return 'in_progress';
  return 'inbox';
}

function computeStageDetailLabel(row, effectiveStage) {
  const triage = String(row.triage_state || 'inbox');
  const linkedStatus = String(row.linked_task_status || '');
  if (effectiveStage === 'synced') return row.writeback_at ? '已回写远端' : '远端已完结';
  if (effectiveStage === 'ignored') return '已忽略';
  if (effectiveStage === 'ready_writeback') {
    if (linkedStatus === 'done') return '任务已完成 · 待回写';
    if (linkedStatus === 'review') return '任务待确认 · 待回写';
    return '待回写远端';
  }
  if (triage === 'diagnosing') return 'AI 分析中';
  if (triage === 'linked') {
    if (linkedStatus === 'in_progress') return '修复中';
    const dispStatus = String(row.linked_task_dispatch_status || '');
    if (dispStatus === 'pending' || dispStatus === 'processing' || dispStatus === 'done') {
      return '已派发 · 待领取';
    }
    if (dispStatus === 'failed') return '派发失败';
    return '已入看板待处理';
  }
  if (triage === 'triaged') return '已诊断';
  return '未诊断';
}

function formatExternalItemRow(row) {
  const effectiveStage = computeEffectiveStage(row);
  const diagnosis = safeJsonParse(row.diagnosis_json, null);
  return {
    id: row.id,
    connectionId: row.connection_id,
    connectionName: row.connection_name || '',
    pluginId: row.plugin_id,
    workspacePath: row.workspace_path,
    remoteProjectId: row.remote_project_id || '',
    externalKey: row.external_key,
    externalUrl: row.external_url || '',
    itemType: row.item_type || 'bug',
    title: row.title,
    descriptionClean: row.description_clean || '',
    severity: row.severity || '',
    priority: row.priority || '',
    module: row.module || '',
    reporter: row.reporter || '',
    assignee: row.assignee || '',
    remoteStatus: row.remote_status || '',
    remoteStatusLabel: row.remote_status_label || row.remote_status || '',
    remoteCreatedAt: row.remote_created_at || '',
    remoteModifiedAt: row.remote_modified_at || '',
    triageState: row.triage_state,
    effectiveStage,
    stageLabel: computeStageDetailLabel(row, effectiveStage),
    linkedTaskId: row.linked_task_id || null,
    linkedTaskTitle: row.linked_task_title || '',
    linkedTaskStatus: row.linked_task_status || '',
    linkedTaskBranch: row.linked_task_branch || '',
    linkedTaskDispatchStatus: row.linked_task_dispatch_status || '',
    linkedTaskDispatchedAt: row.linked_task_dispatched_at ? Number(row.linked_task_dispatched_at) : null,
    linkedTaskDispatched: Boolean(
      row.linked_task_id &&
        (row.linked_task_status === 'in_progress' ||
          row.linked_task_status === 'review' ||
          row.linked_task_status === 'done' ||
          ['pending', 'processing', 'done'].includes(String(row.linked_task_dispatch_status || '')))
    ),
    diagnosis,
    repairNote: row.repair_note || '',
    isHydrated: Boolean(row.is_hydrated),
    attachmentCount: Number(row.attachment_count || 0),
    writebackAt: row.writeback_at ? Number(row.writeback_at) : null,
    writebackNote: row.writeback_note || '',
    version: Number(row.version || 1),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listExternalItems(db, options = {}) {
  recoverStaleDiagnosingItems(db);
  const wsCandidates = workspaceMatchCandidates(options.workspacePath);
  const connId = String(options.connectionId || '').trim();
  const stageFilter = String(options.stage || '').trim();
  const keepItemId = String(options.keepItemId || '').trim();
  const search = String(options.search || '').trim().toLowerCase();
  const severityFilter = String(options.severity || '').trim();
  const remoteStatusFilter = String(options.remoteStatus || '').trim();
  const assigneeFilter = String(options.assignee || '').trim();
  const sort = String(options.sort || 'modified_desc');

  const where = [];
  const params = [];
  if (wsCandidates.length === 2) {
    where.push('i.workspace_path IN (?, ?)');
    params.push(wsCandidates[0], wsCandidates[1]);
  } else if (wsCandidates.length === 1) {
    where.push('i.workspace_path = ?');
    params.push(wsCandidates[0]);
  }
  if (connId) {
    where.push('i.connection_id = ?');
    params.push(connId);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const rawRows = db
    .prepare(
      `SELECT i.*,
              c.name AS connection_name,
              t.title AS linked_task_title,
              t.status AS linked_task_status,
              t.branch_name AS linked_task_branch,
              (SELECT dq.status FROM dispatch_queue dq
               WHERE dq.task_id = i.linked_task_id
                 AND dq.prompt NOT LIKE '%独立只读代码复审%'
                 AND dq.prompt NOT LIKE '%code-reviewer%'
               ORDER BY dq.id DESC LIMIT 1) AS linked_task_dispatch_status,
              (SELECT dq.created_at FROM dispatch_queue dq
               WHERE dq.task_id = i.linked_task_id
                 AND dq.prompt NOT LIKE '%独立只读代码复审%'
                 AND dq.prompt NOT LIKE '%code-reviewer%'
               ORDER BY dq.id DESC LIMIT 1) AS linked_task_dispatched_at
       FROM external_items i
       LEFT JOIN external_connections c ON c.id = i.connection_id
       LEFT JOIN tasks t ON t.id = i.linked_task_id
       ${whereSql}
       ORDER BY i.remote_modified_at DESC, i.updated_at DESC`
    )
    .all(...params);

  const allItems = rawRows.map(formatExternalItemRow);

  const facetSeverities = new Set();
  const facetStatuses = new Map();
  const facetAssignees = new Set();
  for (const item of allItems) {
    if (item.severity) facetSeverities.add(item.severity);
    if (item.remoteStatus) facetStatuses.set(item.remoteStatus, item.remoteStatusLabel || item.remoteStatus);
    if (item.assignee) facetAssignees.add(item.assignee);
  }

  // Filter by shared non-stage criteria first so stage badge counts reflect active search/filters
  const preStage = allItems.filter((item) => {
    if (severityFilter && item.severity !== severityFilter) return false;
    if (remoteStatusFilter && item.remoteStatus !== remoteStatusFilter) return false;
    if (assigneeFilter && item.assignee !== assigneeFilter) return false;
    if (search) {
      const hay = [
        item.externalKey,
        item.title,
        item.module,
        item.assignee,
        item.reporter,
        item.linkedTaskId,
        item.diagnosis?.category,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const counts = {
    inbox: 0,
    in_progress: 0,
    ready_writeback: 0,
    synced: 0,
    ignored: 0,
    total: preStage.length,
  };
  for (const item of preStage) {
    if (item.effectiveStage in counts) counts[item.effectiveStage]++;
  }

  let filtered =
    stageFilter && stageFilter !== 'all'
      ? preStage.filter((i) => i.effectiveStage === stageFilter || (keepItemId && i.id === keepItemId && i.triageState === 'diagnosing'))
      : preStage;

  if (sort === 'updated_desc') {
    filtered = [...filtered].sort((a, b) => b.updatedAt - a.updatedAt);
  } else if (sort === 'created_desc') {
    filtered = [...filtered].sort((a, b) => String(b.remoteCreatedAt).localeCompare(String(a.remoteCreatedAt)));
  } else if (sort === 'key_asc') {
    filtered = [...filtered].sort((a, b) => String(a.externalKey).localeCompare(String(b.externalKey)));
  } else {
    filtered = [...filtered].sort(
      (a, b) => String(b.remoteModifiedAt).localeCompare(String(a.remoteModifiedAt)) || b.updatedAt - a.updatedAt
    );
  }

  return {
    items: filtered,
    counts,
    facets: {
      severities: [...facetSeverities].sort(),
      remoteStatuses: [...facetStatuses.entries()].map(([value, label]) => ({ value, label })),
      assignees: [...facetAssignees].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    },
  };
}

export function getExternalItemDetail(db, dataDir, itemId) {
  recoverStaleDiagnosingItems(db);
  const row = db
    .prepare(
      `SELECT i.*,
              c.name AS connection_name,
              c.default_writeback_status,
              c.status_map_json,
              c.users_json,
              t.title AS linked_task_title,
              t.status AS linked_task_status,
              t.branch_name AS linked_task_branch,
              (SELECT dq.status FROM dispatch_queue dq
               WHERE dq.task_id = i.linked_task_id
                 AND dq.prompt NOT LIKE '%独立只读代码复审%'
                 AND dq.prompt NOT LIKE '%code-reviewer%'
               ORDER BY dq.id DESC LIMIT 1) AS linked_task_dispatch_status,
              (SELECT dq.created_at FROM dispatch_queue dq
               WHERE dq.task_id = i.linked_task_id
                 AND dq.prompt NOT LIKE '%独立只读代码复审%'
                 AND dq.prompt NOT LIKE '%code-reviewer%'
               ORDER BY dq.id DESC LIMIT 1) AS linked_task_dispatched_at
       FROM external_items i
       LEFT JOIN external_connections c ON c.id = i.connection_id
       LEFT JOIN tasks t ON t.id = i.linked_task_id
       WHERE i.id = ?`
    )
    .get(String(itemId || ''));
  if (!row) throw new BoardError('ITEM_NOT_FOUND', `未找到外部工单：${itemId}`);

  const item = formatExternalItemRow(row);
  const attachDir = resolveTriageAttachmentsDir(dataDir);
  const attachments = db
    .prepare('SELECT * FROM external_item_attachments WHERE item_id = ? ORDER BY id ASC')
    .all(row.id)
    .map((a) => ({
      id: a.id,
      name: a.name,
      sourceUrl: a.source_url,
      sha256: a.sha256 || '',
      mimeType: a.mime_type || '',
      byteSize: Number(a.byte_size || 0),
      status: a.status,
      error: a.error || '',
      isImage: String(a.mime_type || '').startsWith('image/'),
      localPath: a.local_rel_path ? path.join(attachDir, a.local_rel_path) : '',
    }));

  let linkedReport = null;
  if (row.linked_task_id) {
    const execRow = db
      .prepare(
        `SELECT state, report_json, finished_at
         FROM executions
         WHERE task_id = ? AND report_json IS NOT NULL
         ORDER BY started_at DESC
         LIMIT 1`
      )
      .get(row.linked_task_id);
    if (execRow?.report_json) {
      const parsed = safeJsonParse(execRow.report_json, null);
      if (parsed) {
        linkedReport = {
          state: execRow.state,
          summary: String(parsed.summary || ''),
          verification: String(parsed.verification || ''),
          files: Array.isArray(parsed.files) ? parsed.files : [],
          finishedAt: execRow.finished_at ? Number(execRow.finished_at) : null,
        };
      }
    }
  }

  return {
    item,
    attachments,
    linkedReport,
    connectionMeta: {
      id: row.connection_id,
      name: row.connection_name || '',
      defaultWritebackStatus: row.default_writeback_status || 'resolved',
      statusMap: safeJsonParse(row.status_map_json, {}),
      users: safeJsonParse(row.users_json, []),
    },
  };
}

export function updateExternalItemLocal(db, dataDir, itemId, patch = {}) {
  const row = db.prepare('SELECT * FROM external_items WHERE id = ?').get(String(itemId || ''));
  if (!row) throw new BoardError('ITEM_NOT_FOUND', `未找到外部工单：${itemId}`);
  if (patch.ifVersion !== undefined && patch.ifVersion !== null && Number(patch.ifVersion) !== Number(row.version)) {
    throw new BoardError('VERSION_CONFLICT', '该工单已被其他操作更新，请刷新后重试。');
  }

  const nextNote = patch.repairNote !== undefined ? String(patch.repairNote || '') : row.repair_note;
  const allowedStates = new Set(['inbox', 'diagnosing', 'triaged', 'linked', 'ready_writeback', 'synced', 'ignored']);
  let nextState = row.triage_state;
  if (patch.triageState !== undefined && allowedStates.has(String(patch.triageState))) {
    nextState = String(patch.triageState);
  }

  db.prepare(
    `UPDATE external_items
     SET repair_note = ?, triage_state = ?, version = version + 1, updated_at = ?
     WHERE id = ?`
  ).run(nextNote, nextState, Date.now(), row.id);

  return getExternalItemDetail(db, dataDir, row.id);
}

export function saveExternalItemDiagnosis(db, dataDir, input = {}) {
  const itemId = String(input.itemId || '').trim();
  const row = db.prepare('SELECT * FROM external_items WHERE id = ?').get(itemId);
  if (!row) throw new BoardError('ITEM_NOT_FOUND', `未找到外部工单：${itemId}`);

  const suspectedFiles = Array.isArray(input.suspectedFiles)
    ? input.suspectedFiles.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 20)
    : [];
  const fixSteps = Array.isArray(input.fixSteps)
    ? input.fixSteps.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 10)
    : [];
  const rawConfidence = Number(input.confidence);
  const confidence = Number.isFinite(rawConfidence) ? Math.max(0, Math.min(100, Math.round(rawConfidence))) : 60;
  const riskLevel = ['high', 'medium', 'low'].includes(input.riskLevel) ? input.riskLevel : 'medium';
  const fixTrack = input.fixTrack === 'slow' ? 'slow' : 'fast';
  const manualReview =
    typeof input.manualReview === 'boolean' ? input.manualReview : confidence < 60 || suspectedFiles.length === 0;
  const manualReviewReason =
    String(input.manualReviewReason || '').trim() ||
    (manualReview ? (confidence < 60 ? '诊断置信度较低，建议人工复核' : '尚未定位到明确源码文件') : '');

  const diagnosis = {
    category: String(input.category || '待确认').trim() || '待确认',
    confidence,
    suspectedFiles,
    fixTrack,
    riskLevel,
    rootCauseSummary: String(input.rootCauseSummary || '').trim(),
    fixSteps,
    verification: String(input.verification || '').trim(),
    manualReview,
    manualReviewReason,
    diagnosedAt: Date.now(),
  };

  const nextState =
    row.triage_state === 'inbox' || row.triage_state === 'diagnosing' ? 'triaged' : row.triage_state;

  db.prepare(
    `UPDATE external_items
     SET diagnosis_json = ?, triage_state = ?, version = version + 1, updated_at = ?
     WHERE id = ?`
  ).run(JSON.stringify(diagnosis), nextState, Date.now(), row.id);

  return getExternalItemDetail(db, dataDir, row.id);
}

function isSidecarHeartbeatActive(db, nowMs = Date.now()) {
  if (!db) return false;
  try {
    const row = db.prepare("SELECT value_json, updated_at FROM board_settings WHERE key = 'dispatcher_heartbeat'").get();
    if (!row?.value_json) return false;
    const parsed = safeJsonParse(String(row.value_json), null);
    const updatedAt = Number(parsed?.updatedAt || row.updated_at || 0);
    return updatedAt > 0 && nowMs - updatedAt < 60_000;
  } catch {
    return false;
  }
}

export async function dispatchStandalonePrompt(
  db,
  { workspacePath = '', prompt = '', title = '', targetConversationId = '' } = {}
) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new BoardError('INVALID_INPUT', '派发内容不能为空。');
  const convId = String(targetConversationId || '').trim();
  const wantsProjectNew = convId === '__PROJECT_NEW__';
  const canSendToExisting = Boolean(convId && !wantsProjectNew && conversationExistsLocally(convId));
  const action = canSendToExisting ? 'send_message' : 'new_conversation';
  const cleanTitle = String(title || '').trim().slice(0, 80);
  const wsPath = workspacePath ? String(workspacePath) : process.cwd();
  const storedTarget = canSendToExisting ? convId : wantsProjectNew ? '__PROJECT_NEW__' : null;

  if (wantsProjectNew && hasConversationServiceEnv()) {
    const projectId = resolveOfficialProjectId(wsPath);
    if (projectId) {
      const created = await createProjectConversationViaApi({
        projectId,
        title: cleanTitle,
        prompt: cleanPrompt,
      });
      return {
        ok: true,
        queued: false,
        createdInProject: true,
        action: 'new_project_conversation',
        targetConversationId: created.conversationId || null,
      };
    }
  }

  // Prefer routing through the sidecar daemon so `agentapi send-message --as-user`
  // or `ConversationService/CreateConversation` runs with sidecar privileges.
  if (db && isSidecarHeartbeatActive(db)) {
    ensureConnectorTables(db);
    const now = Date.now();
    const res = db
      .prepare(
        `INSERT INTO standalone_dispatch_queue (action, workspace_path, target_conversation_id, title, prompt, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(action, wsPath, storedTarget, cleanTitle, cleanPrompt, now, now);
    return {
      ok: true,
      queued: true,
      queueId: Number(res.lastInsertRowid),
      action,
      targetConversationId: storedTarget,
    };
  }

  const probe = probeAgentApiBinary();
  if (!probe.available) {
    throw new BoardError(
      'AGENT_API_UNAVAILABLE',
      `未检测到后台派发命令行工具 (${probe.binary})，无法投递到指定项目会话。`
    );
  }
  const cwd = wsPath && fs.existsSync(wsPath) ? wsPath : process.cwd();
  if (canSendToExisting) {
    try {
      await execFileAsync(probe.binary, ['send-message', '--as-user', convId, cleanPrompt], { cwd, timeout: 30_000 });
    } catch (err) {
      const msg = String(err?.stderr || err?.message || err);
      if (/as-user|sidecar|unknown flag|unrecognized/i.test(msg)) {
        await execFileAsync(probe.binary, ['send-message', convId, cleanPrompt], { cwd, timeout: 30_000 });
      } else {
        throw err;
      }
    }
  } else {
    const args = ['new-conversation', ...(cleanTitle ? [`--title=${cleanTitle}`] : []), '--', cleanPrompt];
    await execFileAsync(probe.binary, args, { cwd, timeout: 30_000 });
  }
  return {
    ok: true,
    queued: false,
    action,
    targetConversationId: canSendToExisting ? convId : null,
  };
}

export function prepareTriageDiagnoseDispatch(db, dataDir, { itemIds = [], extraInstruction = '' } = {}) {
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : [itemIds]).map((s) => String(s || '').trim()).filter(Boolean))];
  if (ids.length === 0) throw new BoardError('INVALID_INPUT', '请至少选择一条外部工单进行 AI 分析。');

  const rows = [];
  for (const id of ids) {
    const r = db.prepare('SELECT * FROM external_items WHERE id = ?').get(id);
    if (!r) throw new BoardError('ITEM_NOT_FOUND', `未找到外部工单：${id}`);
    rows.push(r);
  }

  const wsSet = new Set(rows.map((r) => r.workspace_path));
  if (wsSet.size > 1) {
    throw new BoardError('MIXED_WORKSPACES', '批量分析仅支持同一本地项目下的外部工单。');
  }
  const workspacePath = rows[0].workspace_path;

  const now = Date.now();
  withTransaction(db, () => {
    for (const r of rows) {
      if (r.triage_state === 'inbox' || r.triage_state === 'triaged') {
        db.prepare("UPDATE external_items SET triage_state = 'diagnosing', version = version + 1, updated_at = ? WHERE id = ?").run(
          now,
          r.id
        );
      }
    }
  });

  const itemSummaryLines = rows.map(
    (r, idx) => `${idx + 1}. itemId=\`${r.id}\` | 远端编号 #${r.external_key} | 标题：${r.title}`
  );

  const extraText = String(extraInstruction || '').trim();
  let customTriageTpl = '';
  try {
    const prefRow = db.prepare("SELECT value_json FROM board_settings WHERE key = 'preferences'").get();
    if (prefRow?.value_json) {
      const parsedPrefs = JSON.parse(String(prefRow.value_json));
      customTriageTpl = String(parsedPrefs?.dispatchPromptTriage || '').trim();
    }
  } catch {}
  const triageTpl = customTriageTpl || DEFAULT_DISPATCH_PROMPT_TEMPLATES.triage;
  const prompt = renderDispatchPromptTemplate(triageTpl, {
    workspacePath,
    itemCount: String(rows.length),
    itemList: itemSummaryLines.join('\n'),
    extraInstruction: extraText ? `\n\n补充约束：${extraText}` : '',
  });

  return {
    workspacePath,
    itemIds: ids,
    prompt,
  };
}

export function promoteExternalItemsToTask(db, dataDir, input = {}, helpers = {}) {
  const { createTaskFn, enqueueTaskDispatchFn } = helpers;
  if (typeof createTaskFn !== 'function') {
    throw new Error('createTaskFn helper is required');
  }

  const ids = [...new Set((Array.isArray(input.itemIds) ? input.itemIds : [input.itemId]).map((s) => String(s || '').trim()).filter(Boolean))];
  if (ids.length === 0) throw new BoardError('INVALID_INPUT', '请选择要转入看板的外部工单。');

  const details = ids.map((id) => getExternalItemDetail(db, dataDir, id));
  const wsSet = new Set(details.map((d) => d.item.workspacePath));
  if (wsSet.size > 1) {
    throw new BoardError('MIXED_WORKSPACES', '批量合并修复仅支持同一本地项目下的工单。');
  }
  const workspacePath = details[0].item.workspacePath;

  // Single item already linked to an active task -> reuse
  if (details.length === 1 && details[0].item.linkedTaskId) {
    const existingTask = db.prepare('SELECT id, status FROM tasks WHERE id = ?').get(details[0].item.linkedTaskId);
    if (existingTask && existingTask.status !== 'archived') {
      let dispatchResult = null;
      if (input.dispatchNow && typeof enqueueTaskDispatchFn === 'function') {
        dispatchResult = enqueueTaskDispatchFn(
          db,
          existingTask.id,
          input.targetConversationId ? 'send_message' : 'new_conversation',
          input.targetConversationId || null,
          '',
          '',
          { skipQueue: Boolean(input.skipQueue) }
        );
      }
      return {
        reused: true,
        taskId: existingTask.id,
        itemIds: ids,
        dispatchResult,
      };
    }
  }

  const isBatch = details.length > 1;
  const first = details[0].item;
  const firstDiag = first.diagnosis;

  const title =
    String(input.title || '').trim() ||
    (isBatch
      ? `批量修复 ${details.length} 条外部工单（#${details
          .slice(0, 3)
          .map((d) => d.item.externalKey)
          .join(', #')}${details.length > 3 ? '…' : ''}）`
      : `[#${first.externalKey}] ${first.title}`);

  const descSections = [];
  const filesSet = new Set();
  const checklist = [];

  for (const d of details) {
    const it = d.item;
    const diag = it.diagnosis;
    descSections.push(`### 外部工单 #${it.externalKey}：${it.title}`);
    const metaBits = [
      `来源：${it.connectionName || it.pluginId}`,
      it.remoteStatusLabel ? `远端状态：${it.remoteStatusLabel}` : '',
      it.severity ? `严重度：${it.severity}` : '',
      it.module ? `模块：${it.module}` : '',
      it.externalUrl ? `链接：${it.externalUrl}` : '',
    ].filter(Boolean);
    if (metaBits.length) descSections.push(`- ${metaBits.join(' · ')}`);
    if (it.descriptionClean) {
      descSections.push('', it.descriptionClean.slice(0, isBatch ? 1200 : 3500));
    }
    if (it.repairNote) {
      descSections.push('', `**人工补充说明**：${it.repairNote}`);
    }
    if (diag) {
      if (diag.rootCauseSummary) descSections.push('', `**AI 根因分析（置信度 ${diag.confidence}%）**：${diag.rootCauseSummary}`);
      if (Array.isArray(diag.suspectedFiles) && diag.suspectedFiles.length) {
        for (const f of diag.suspectedFiles) filesSet.add(f);
        descSections.push(`- 疑似文件：${diag.suspectedFiles.map((f) => `\`${f}\``).join(', ')}`);
      }
      if (diag.verification) {
        descSections.push(`- 建议验证：${diag.verification}`);
      }
      if (!isBatch && Array.isArray(diag.fixSteps)) {
        for (const step of diag.fixSteps.slice(0, 4)) checklist.push(step);
      }
    }
    const cachedImgs = d.attachments.filter((a) => a.status === 'cached' && a.localPath);
    if (cachedImgs.length > 0) {
      descSections.push(
        `- 本地缓存截图（可用 \`read_file\` 查看）：\n${cachedImgs.map((a) => `  - ${a.name}: \`${a.localPath}\``).join('\n')}`
      );
    }
    if (isBatch) {
      checklist.push(`修复并验证 #${it.externalKey}：${it.title.slice(0, 60)}`);
    }
    descSections.push('');
  }

  const inferredTrack =
    input.track ||
    (isBatch ? 'slow' : firstDiag?.fixTrack === 'slow' ? 'slow' : undefined);
  const inferredPriority =
    input.priority ||
    (details.some((d) => d.item.diagnosis?.riskLevel === 'high' || /fatal|critical|严重|致命|高/i.test(d.item.severity))
      ? 'urgent'
      : 'normal');
  const inferredScenario =
    first.itemType === 'story' || first.itemType === 'feature' ? 'feature' : 'bugfix';

  const taskInput = {
    workspacePath,
    title,
    description: descSections.join('\n').trim(),
    scenario: inferredScenario,
    track: inferredTrack,
    priority: inferredPriority,
    isolationMode: input.isolationMode || undefined,
    modelName: input.modelName || undefined,
    module: !isBatch ? first.module || undefined : undefined,
    files: [...filesSet].slice(0, 12),
    tags: ['外部 Bug', '缺陷修复'],
    checklist: checklist.slice(0, 6),
    ...(!isBatch
      ? {
          externalSourceId: first.pluginId,
          externalKey: first.externalKey,
          remoteStatus: first.remoteStatus || undefined,
        }
      : {}),
  };

  let createdTask;
  try {
    createdTask = createTaskFn(db, taskInput);
  } catch (err) {
    // If single externalSourceId+externalKey already exists in tasks, link to that existing task.
    if (!isBatch && err instanceof BoardError && err.code === 'DUPLICATE_SOURCE') {
      const existing = db
        .prepare('SELECT id FROM tasks WHERE external_source_id = ? AND external_key = ?')
        .get(first.pluginId, first.externalKey);
      if (existing) {
        createdTask = { id: existing.id };
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  const now = Date.now();
  withTransaction(db, () => {
    for (const d of details) {
      db.prepare(
        `UPDATE external_items
         SET linked_task_id = ?, triage_state = 'linked', version = version + 1, updated_at = ?
         WHERE id = ?`
      ).run(createdTask.id, now, d.item.id);
    }
  });

  let dispatchResult = null;
  if (input.dispatchNow && typeof enqueueTaskDispatchFn === 'function') {
    dispatchResult = enqueueTaskDispatchFn(
      db,
      createdTask.id,
      input.targetConversationId ? 'send_message' : 'new_conversation',
      input.targetConversationId || null,
      '',
      '',
      { skipQueue: Boolean(input.skipQueue) }
    );
  }

  return {
    reused: false,
    taskId: createdTask.id,
    task: createdTask,
    itemIds: ids,
    dispatchResult,
  };
}

export async function writebackExternalItems(db, dataDir, input = {}) {
  const ids = [...new Set((Array.isArray(input.itemIds) ? input.itemIds : [input.itemId]).map((s) => String(s || '').trim()).filter(Boolean))];
  if (ids.length === 0) throw new BoardError('INVALID_INPUT', '请至少选择一条外部工单执行回写。');

  const markSynced = input.markSynced !== false;
  const results = [];
  let succeeded = 0;
  let failed = 0;

  for (const itemId of ids) {
    try {
      const row = db.prepare('SELECT * FROM external_items WHERE id = ?').get(itemId);
      if (!row) throw new BoardError('ITEM_NOT_FOUND', `未找到外部工单：${itemId}`);
      const { connRow, adapter, effectiveConfig } = await resolveAdapterAndConfig(db, dataDir, {
        connectionId: row.connection_id,
      });
      if (!adapter.has('writeback')) {
        throw new BoardError('CONNECTOR_UNSUPPORTED', `连接器「${adapter.manifest.name}」不支持远端回写操作。`);
      }

      const targetStatus =
        input.status !== undefined
          ? String(input.status || '').trim()
          : markSynced
            ? String(connRow.default_writeback_status || 'resolved').trim()
            : '';
      const comment = String(input.comment || '').trim();
      const assignee = input.assignee !== undefined ? String(input.assignee || '').trim() : undefined;
      const fields = input.fields && typeof input.fields === 'object' ? input.fields : undefined;

      const wbRes = await adapter.call('writeback', effectiveConfig, {
        remoteProjectId: row.remote_project_id,
        externalKey: row.external_key,
        status: targetStatus || undefined,
        comment: comment || undefined,
        assignee,
        fields,
      });

      const statusMap = safeJsonParse(connRow.status_map_json, {});
      const nextRemoteStatus = String(wbRes?.remoteStatus || targetStatus || row.remote_status || '');
      const nextRemoteLabel =
        String(wbRes?.remoteStatusLabel || '').trim() ||
        (nextRemoteStatus && statusMap[nextRemoteStatus]) ||
        nextRemoteStatus;
      const nextAssignee = assignee !== undefined && assignee !== '' ? assignee : row.assignee;
      const now = Date.now();
      const nextTriageState = markSynced ? 'synced' : row.triage_state;

      withTransaction(db, () => {
        db.prepare(
          `UPDATE external_items
           SET remote_status = ?, remote_status_label = ?, assignee = ?,
               triage_state = ?, writeback_at = ?, writeback_note = ?,
               version = version + 1, updated_at = ?
           WHERE id = ?`
        ).run(
          nextRemoteStatus,
          nextRemoteLabel,
          nextAssignee,
          nextTriageState,
          now,
          comment || row.writeback_note || '',
          now,
          row.id
        );

        if (row.linked_task_id) {
          db.prepare('UPDATE tasks SET remote_status = ? WHERE id = ?').run(nextRemoteStatus, row.linked_task_id);
          const noteParts = [
            `外部工单 #${row.external_key} 已人工确认并回写远端`,
            nextRemoteStatus ? `状态：${nextRemoteLabel || nextRemoteStatus}` : '',
            assignee ? `转交：${assignee}` : '',
          ].filter(Boolean);
          db.prepare(
            `INSERT INTO comments (id, task_id, author, body, delivered, created_at)
             VALUES (?, ?, 'system', ?, 1, ?)`
          ).run(`c-wb-${crypto.randomBytes(4).toString('hex')}`, row.linked_task_id, noteParts.join(' · '), now);
        }
      });

      succeeded++;
      results.push({
        itemId,
        externalKey: row.external_key,
        ok: true,
        remoteStatus: nextRemoteStatus,
        remoteStatusLabel: nextRemoteLabel,
        message: String(wbRes?.message || ''),
      });
    } catch (err) {
      failed++;
      results.push({
        itemId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { succeeded, failed, results };
}

export function getTriageSummary(db) {
  recoverStaleDiagnosingItems(db);
  const connRow = db
    .prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled FROM external_connections')
    .get();
  const rows = db
    .prepare(
      `SELECT i.id, i.connection_id, i.plugin_id, i.workspace_path, i.external_key, i.title,
              i.severity, i.module, i.remote_status, i.remote_status_label,
              i.triage_state, i.linked_task_id, i.diagnosis_json, i.writeback_at, i.updated_at,
              c.name AS connection_name,
              t.status AS linked_task_status, t.title AS linked_task_title
       FROM external_items i
       LEFT JOIN external_connections c ON c.id = i.connection_id
       LEFT JOIN tasks t ON t.id = i.linked_task_id
       ORDER BY i.updated_at DESC`
    )
    .all();
  const totals = { inbox: 0, in_progress: 0, ready_writeback: 0, synced: 0, ignored: 0, total: rows.length };
  const byWorkspace = {};
  const actionable = [];
  const stageRank = (r, stage) => {
    if (stage === 'ready_writeback') return 0;
    if (r.triage_state === 'diagnosing') return 1;
    if (r.triage_state === 'triaged') return 2;
    if (stage === 'in_progress') return 3;
    if (stage === 'inbox') return 4;
    return 9;
  };

  for (const r of rows) {
    const stage = computeEffectiveStage(r);
    if (stage in totals) totals[stage]++;
    const ws = String(r.workspace_path || '');
    if (ws) {
      const keys = [...new Set([ws, safeRealpath(ws)].filter(Boolean))];
      for (const k of keys) {
        if (!byWorkspace[k]) {
          byWorkspace[k] = { inbox: 0, in_progress: 0, ready_writeback: 0, synced: 0, ignored: 0, total: 0 };
        }
        byWorkspace[k].total++;
        if (stage in byWorkspace[k]) byWorkspace[k][stage]++;
      }
    }
    if (stage !== 'synced' && stage !== 'ignored') {
      const diag = safeJsonParse(r.diagnosis_json, null);
      actionable.push({
        id: r.id,
        connectionId: r.connection_id,
        connectionName: r.connection_name || r.plugin_id,
        pluginId: r.plugin_id,
        workspacePath: ws,
        externalKey: r.external_key,
        title: r.title,
        severity: r.severity || '',
        module: r.module || '',
        remoteStatusLabel: r.remote_status_label || r.remote_status || '',
        triageState: r.triage_state,
        effectiveStage: stage,
        stageLabel: computeStageDetailLabel(r, stage),
        linkedTaskId: r.linked_task_id || null,
        linkedTaskStatus: r.linked_task_status || '',
        linkedTaskTitle: r.linked_task_title || '',
        diagnosis: diag
          ? {
              category: diag.category || '',
              confidence: Number(diag.confidence ?? 0),
              riskLevel: diag.riskLevel || 'medium',
              suspectedFiles: Array.isArray(diag.suspectedFiles) ? diag.suspectedFiles.slice(0, 3) : [],
              rootCauseSummary: String(diag.rootCauseSummary || '').slice(0, 220),
              manualReview: Boolean(diag.manualReview),
            }
          : null,
        updatedAt: Number(r.updated_at || 0),
        _rank: stageRank(r, stage),
      });
    }
  }

  actionable.sort((a, b) => a._rank - b._rank || b.updatedAt - a.updatedAt);
  const topItems = actionable.slice(0, 16).map(({ _rank, ...rest }) => rest);

  return {
    connectionsTotal: Number(connRow?.total || 0),
    connectionsEnabled: Number(connRow?.enabled || 0),
    counts: totals,
    byWorkspace,
    topItems,
  };
}

export function exportConnectorsForBackup(db, dataDir = '') {
  ensureConnectorTables(db);
  const manifestMap = new Map();
  if (dataDir) {
    try {
      const cat = listInstalledConnectors(dataDir);
      for (const p of cat.plugins) manifestMap.set(p.id, p);
    } catch {}
  }
  const connRows = db.prepare('SELECT * FROM external_connections ORDER BY created_at ASC').all();
  const sanitizedConnections = connRows.map((row) => {
    const rawCfg = safeJsonParse(row.config_json, {});
    const schema = manifestMap.get(row.plugin_id)?.configSchema || [];
    const schemaSecretKeys = new Set(schema.filter((f) => f.secret).map((f) => f.key));
    const cleanCfg = {};
    let secretsStripped = false;
    for (const [k, v] of Object.entries(rawCfg || {})) {
      const isSecret = schemaSecretKeys.has(k) || SECRET_KEY_PATTERN.test(k);
      if (isSecret) {
        const sVal = String(v ?? '').trim();
        if (sVal.startsWith('env:')) {
          cleanCfg[k] = sVal;
        } else {
          cleanCfg[k] = '';
          if (sVal) secretsStripped = true;
        }
      } else {
        cleanCfg[k] = v;
      }
    }
    return {
      ...row,
      config_json: JSON.stringify(cleanCfg),
      secrets_stripped: secretsStripped ? 1 : 0,
    };
  });

  const itemRows = db
    .prepare('SELECT * FROM external_items ORDER BY created_at ASC')
    .all()
    .map((row) => ({
      ...row,
      triage_state:
        row.triage_state === 'diagnosing'
          ? row.diagnosis_json
            ? 'triaged'
            : 'inbox'
          : row.triage_state,
    }));

  return {
    externalConnections: sanitizedConnections,
    externalItems: itemRows,
  };
}

export function importConnectorsFromBackup(db, payload = {}) {
  ensureConnectorTables(db);
  const conns = Array.isArray(payload.externalConnections) ? payload.externalConnections : [];
  const items = Array.isArray(payload.externalItems) ? payload.externalItems : [];
  let importedConnections = 0;
  let importedItems = 0;

  const upsertConn = db.prepare(
    `INSERT INTO external_connections (
      id, plugin_id, name, workspace_path, remote_project_id, remote_project_name,
      config_json, enabled, auto_sync_minutes, default_writeback_status,
      terminal_statuses_json, rejected_statuses_json, sync_cursor, last_sync_at,
      last_sync_error, status_map_json, users_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      plugin_id = excluded.plugin_id,
      name = excluded.name,
      workspace_path = excluded.workspace_path,
      remote_project_id = excluded.remote_project_id,
      remote_project_name = excluded.remote_project_name,
      config_json = excluded.config_json,
      enabled = excluded.enabled,
      auto_sync_minutes = excluded.auto_sync_minutes,
      default_writeback_status = excluded.default_writeback_status,
      terminal_statuses_json = excluded.terminal_statuses_json,
      rejected_statuses_json = excluded.rejected_statuses_json,
      status_map_json = excluded.status_map_json,
      users_json = excluded.users_json,
      updated_at = excluded.updated_at`
  );

  for (const c of conns) {
    if (!c?.id || !c?.plugin_id || !c?.workspace_path) continue;
    const existing = db.prepare('SELECT config_json, enabled FROM external_connections WHERE id = ?').get(String(c.id));
    const incomingCfg = safeJsonParse(c.config_json, {});
    const mergedCfg = { ...incomingCfg };
    let hasRetainedSecrets = false;
    if (existing) {
      const prevCfg = safeJsonParse(existing.config_json, {});
      for (const [k, prevVal] of Object.entries(prevCfg)) {
        if ((mergedCfg[k] === '' || mergedCfg[k] === undefined) && String(prevVal || '').trim() !== '') {
          mergedCfg[k] = prevVal;
          hasRetainedSecrets = true;
        }
      }
    }
    const stripped = Boolean(c.secrets_stripped) && !hasRetainedSecrets;
    const enabledVal = stripped ? 0 : Number(c.enabled ?? 1) ? 1 : 0;
    const now = Date.now();
    upsertConn.run(
      String(c.id),
      String(c.plugin_id),
      String(c.name || c.plugin_id),
      String(c.workspace_path),
      String(c.remote_project_id || ''),
      String(c.remote_project_name || ''),
      JSON.stringify(mergedCfg),
      enabledVal,
      Number(c.auto_sync_minutes || 0),
      String(c.default_writeback_status || 'resolved'),
      typeof c.terminal_statuses_json === 'string'
        ? c.terminal_statuses_json
        : JSON.stringify(DEFAULT_TERMINAL_STATUSES),
      typeof c.rejected_statuses_json === 'string'
        ? c.rejected_statuses_json
        : JSON.stringify(DEFAULT_REJECTED_STATUSES),
      String(c.sync_cursor || ''),
      c.last_sync_at ? Number(c.last_sync_at) : null,
      stripped ? '已从备份恢复连接配置，请重新填写密钥后启用' : c.last_sync_error || null,
      typeof c.status_map_json === 'string' ? c.status_map_json : '{}',
      typeof c.users_json === 'string' ? c.users_json : '[]',
      Number(c.created_at || now),
      Number(c.updated_at || now)
    );
    importedConnections++;
  }

  const validConnIds = new Set(
    db.prepare('SELECT id FROM external_connections').all().map((r) => String(r.id))
  );
  const validTaskIds = new Set(
    db.prepare('SELECT id FROM tasks').all().map((r) => String(r.id))
  );
  const allowedTriageStates = new Set([
    'inbox',
    'triaged',
    'linked',
    'ready_writeback',
    'synced',
    'ignored',
  ]);

  const upsertItem = db.prepare(
    `INSERT INTO external_items (
      id, connection_id, plugin_id, workspace_path, remote_project_id,
      external_key, external_url, item_type, title, description_raw, description_clean,
      severity, priority, module, reporter, assignee, remote_status, remote_status_label,
      remote_created_at, remote_modified_at, triage_state, linked_task_id, diagnosis_json,
      repair_note, is_hydrated, attachment_count, writeback_at, writeback_note, raw_json,
      version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      description_raw = excluded.description_raw,
      description_clean = excluded.description_clean,
      severity = excluded.severity,
      priority = excluded.priority,
      module = excluded.module,
      reporter = excluded.reporter,
      assignee = excluded.assignee,
      remote_status = excluded.remote_status,
      remote_status_label = excluded.remote_status_label,
      remote_modified_at = excluded.remote_modified_at,
      triage_state = excluded.triage_state,
      linked_task_id = excluded.linked_task_id,
      diagnosis_json = COALESCE(excluded.diagnosis_json, external_items.diagnosis_json),
      repair_note = CASE WHEN excluded.repair_note != '' THEN excluded.repair_note ELSE external_items.repair_note END,
      writeback_at = COALESCE(excluded.writeback_at, external_items.writeback_at),
      writeback_note = CASE WHEN excluded.writeback_note != '' THEN excluded.writeback_note ELSE external_items.writeback_note END,
      updated_at = excluded.updated_at`
  );

  for (const it of items) {
    if (!it?.id || !it?.connection_id || !it?.external_key || !validConnIds.has(String(it.connection_id))) continue;
    const rawState = String(it.triage_state || 'inbox');
    const normState = allowedTriageStates.has(rawState)
      ? rawState
      : it.diagnosis_json
        ? 'triaged'
        : 'inbox';
    const linkedTask = it.linked_task_id && validTaskIds.has(String(it.linked_task_id)) ? String(it.linked_task_id) : null;
    const now = Date.now();
    upsertItem.run(
      String(it.id),
      String(it.connection_id),
      String(it.plugin_id || ''),
      String(it.workspace_path || ''),
      String(it.remote_project_id || ''),
      String(it.external_key),
      String(it.external_url || ''),
      String(it.item_type || 'bug'),
      String(it.title || '(无标题)'),
      String(it.description_raw || ''),
      String(it.description_clean || ''),
      String(it.severity || ''),
      String(it.priority || ''),
      String(it.module || ''),
      String(it.reporter || ''),
      String(it.assignee || ''),
      String(it.remote_status || ''),
      String(it.remote_status_label || ''),
      String(it.remote_created_at || ''),
      String(it.remote_modified_at || ''),
      normState,
      linkedTask,
      it.diagnosis_json || null,
      String(it.repair_note || ''),
      0,
      Number(it.attachment_count || 0),
      it.writeback_at ? Number(it.writeback_at) : null,
      String(it.writeback_note || ''),
      typeof it.raw_json === 'string' ? it.raw_json : '{}',
      Number(it.version || 1),
      Number(it.created_at || now),
      Number(it.updated_at || now)
    );
    importedItems++;
  }

  return { importedConnections, importedItems };
}

export async function runDueConnectorSyncs(db, dataDir, nowMs = Date.now()) {
  const rows = db
    .prepare(
      `SELECT id, auto_sync_minutes, last_sync_at
       FROM external_connections
       WHERE enabled = 1 AND auto_sync_minutes > 0`
    )
    .all();

  const summary = [];
  for (const row of rows) {
    const intervalMs = Math.max(1, Number(row.auto_sync_minutes || 0)) * 60_000;
    const lastSyncAt = Number(row.last_sync_at || 0);
    if (lastSyncAt > 0 && nowMs - lastSyncAt < intervalMs) continue;
    try {
      const res = await syncConnection(db, dataDir, row.id, { full: false });
      summary.push({ connectionId: row.id, ok: true, fetched: res.fetched });
    } catch (err) {
      summary.push({
        connectionId: row.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return summary;
}
