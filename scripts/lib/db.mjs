import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

let NativeDatabaseSync = null;
try {
  NativeDatabaseSync = require('node:sqlite').DatabaseSync;
} catch {
  NativeDatabaseSync = null;
}

function toSqlLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number' || typeof val === 'bigint') {
    return Number.isFinite(Number(val)) ? String(val) : 'NULL';
  }
  if (Buffer.isBuffer(val)) {
    return `X'${val.toString('hex')}'`;
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

function bindPositionalSql(sql, params) {
  let paramIdx = 0;
  let inQuote = false;
  let out = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inQuote && sql[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        inQuote = !inQuote;
      }
    } else if (ch === '?' && !inQuote) {
      out += toSqlLiteral(params[paramIdx]);
      paramIdx += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

class SqliteCliFallback {
  constructor(dbPath) {
    this.dbPath = dbPath;
  }

  exec(sql) {
    const trimmed = sql.trim().toUpperCase();
    if (
      trimmed.startsWith('BEGIN') ||
      trimmed === 'COMMIT' ||
      trimmed === 'ROLLBACK' ||
      trimmed.startsWith('SAVEPOINT ') ||
      trimmed.startsWith('RELEASE SAVEPOINT ') ||
      trimmed.startsWith('ROLLBACK TO SAVEPOINT ')
    ) {
      return;
    }
    execFileSync('sqlite3', ['-bail', this.dbPath], {
      input: `PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = 5000;\n${sql};\n`,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  prepare(sql) {
    const dbPath = this.dbPath;
    return {
      all(...params) {
        const bound = bindPositionalSql(sql, params);
        const stdout = execFileSync('sqlite3', ['-json', dbPath], {
          input: `PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = 5000;\n${bound};\n`,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        }).trim();
        return stdout ? JSON.parse(stdout) : [];
      },
      get(...params) {
        const rows = this.all(...params);
        return rows.length > 0 ? rows[0] : undefined;
      },
      run(...params) {
        const bound = bindPositionalSql(sql, params);
        const stdout = execFileSync('sqlite3', ['-json', dbPath], {
          input: `PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = 5000;\n${bound};\nSELECT last_insert_rowid() AS lastInsertRowid, changes() AS changes;\n`,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        }).trim();
        const parsed = stdout ? JSON.parse(stdout) : [];
        const meta = parsed[parsed.length - 1] || { lastInsertRowid: 0, changes: 0 };
        return {
          lastInsertRowid: Number(meta.lastInsertRowid || 0),
          changes: Number(meta.changes || 0),
        };
      },
    };
  }

  close() {}
}

export class BoardError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BoardError';
    this.code = code;
    this.details = details;
  }
}

export const TASK_STATUS_ALIASES = Object.freeze({
  pending: 'pending',
  todo: 'pending',
  backlog: 'pending',
  in_progress: 'in_progress',
  review: 'review',
  in_review: 'review',
  plan_review: 'review',
  done: 'done',
  archived: 'archived',
});

export function normalizeTaskStatus(raw, fallback = '') {
  const key = String(raw || '').trim().toLowerCase();
  return TASK_STATUS_ALIASES[key] || fallback;
}

export const DEFAULT_PREFERENCES = {
  theme: 'auto', // 'auto' | 'light' | 'dark'
  defaultLayout: 'overview', // 'overview' | 'kanban' | 'list'
  compactMode: false,
  autoRefreshBoard: true,
  expandUiArtifactsByDefault: false,
  showModelOnCards: true,
  sortBy: 'priority_updated', // 'priority_updated' | 'updated_desc' | 'updated_asc' | 'created_desc' | 'created_asc' | 'id_asc' | 'id_desc' | 'status_asc'
  doneColumnLimit: 50,
  collapseDone: false,
  collapsedColumns: [],
  defaultWorkspace: '',
  defaultTrack: 'fast',
  defaultModelTier: 'inherit',
  defaultModelName: '',
  defaultReasoningEffort: 'auto', // 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  defaultIsolation: 'worktree',
  branchPreset: 'task/slug-id',
  branchPrefix: 'feat',
  autoBindAgentsMd: true,
  allowClaimFromLinkedRoots: false,
  enableDependencies: true,
  gateAgentClaim: true,
  gateManualDispatch: true,
  gateCronDispatch: true,
  gateRejectWake: true,
  enableWorktreeFence: true,
  enableStopGate: true,
  agentCompletePolicy: 'chat_confirmed', // 'ui_only' | 'chat_confirmed' | 'auto_on_pass'
  allowAgentMergeWorktree: false,
  uiVerificationPrompt: '',
  autoCaptureSessions: false,
};

export const TAG_COLOR_KEYS = ['purple', 'emerald', 'cyan', 'amber', 'blue', 'indigo', 'slate', 'rose'];

export const DEFAULT_TAG_CATALOG = [
  { name: 'UI', color: 'purple' },
  { name: '业务逻辑', color: 'emerald' },
  { name: '数据/接口', color: 'cyan' },
  { name: '架构/工程', color: 'amber' },
  { name: '测试/验收', color: 'blue' },
  { name: 'SDK/平台', color: 'indigo' },
  { name: '文档/规范', color: 'slate' },
  { name: '缺陷修复', color: 'rose' },
];

export const BUILTIN_TEMPLATES = [
  {
    id: 'tpl-feature-slow',
    name: '新功能 (Spec)',
    summary: '先结合项目规范输出目标、边界与涉及文件方案，确认后再编码',
    category: '功能研发',
    track: 'slow',
    model_tier: 'inherit',
    model_name: '',
    reasoning_effort: 'auto',
    priority: 'normal',
    isolation_mode: 'worktree',
    title_prefix: '',
    description:
      '## 功能目标\n- \n\n## 不在本次范围\n- \n\n## 交互与接口约定\n- ',
    prompt:
      '先阅读项目根目录 AGENTS.md 与关联 Spec 文档，梳理现有代码结构后调用 taskboard_submit_plan 提交修改方案（包含：1.修改目标与非目标 2.涉及文件清单 3.核心实现思路 4.分步验证方式），等待用户确认后再编写代码。若需求有调整，同步更新对应 Spec。',
    dod_json: JSON.stringify([
      '修改方案已通过确认且符合项目 AGENTS.md 规范',
      '核心逻辑与关键边界场景自测通过',
      '如有新增架构约定或接口变动已同步更新 Spec 文档',
    ]),
    tags_json: JSON.stringify(['业务逻辑']),
  },
  {
    id: 'tpl-bugfix-fast',
    name: '缺陷修复',
    summary: '定位真实触发根因并排查相邻同类隐患，修复后完成回归验证',
    category: '缺陷修复',
    track: 'fast',
    model_tier: 'inherit',
    model_name: '',
    reasoning_effort: 'auto',
    priority: 'urgent',
    isolation_mode: 'worktree',
    title_prefix: '',
    description:
      '## 问题现象\n- \n\n## 复现步骤\n1. \n\n## 期望结果\n- ',
    prompt:
      '先阅读 AGENTS.md 并定位问题的真实触发根因（不要只做表面兜底），同时检查相邻模块是否存在同类隐患；修复后运行静态检查与相关测试，在报告中说明完整调用链与可沉淀到 AGENTS.md 的防踩坑经验。',
    dod_json: JSON.stringify([
      '定位到明确触发根因并排查相邻代码无同类隐患',
      '静态类型与语法检查零新增报错',
      '复现路径与回归测试验证通过',
    ]),
    tags_json: JSON.stringify(['缺陷修复']),
  },
  {
    id: 'tpl-refactor-safe',
    name: '重构优化',
    summary: '保持外部接口契约不变，先确认调用链影响面再分步重构',
    category: '架构质量',
    track: 'slow',
    model_tier: 'inherit',
    model_name: '',
    reasoning_effort: 'high',
    priority: 'normal',
    isolation_mode: 'worktree',
    title_prefix: '',
    description:
      '## 重构目标模块\n- \n\n## 必须保持不变的外部行为\n- ',
    prompt:
      '先梳理上下游调用链影响范围，提交分步重构方案等待确认；实施过程中严格保持对外契约兼容，每步运行测试确保零回归。',
    dod_json: JSON.stringify([
      '上下游调用链梳理完整且对外行为保持一致',
      '原有与补充单元测试全部通过',
      '无遗留废弃引用或死代码',
    ]),
    tags_json: JSON.stringify(['架构/工程']),
  },
  {
    id: 'tpl-ui-polish',
    name: '界面精修',
    summary: '针对布局间距、暗色主题、状态反馈与多语言展示做精细打磨',
    category: '界面体验',
    track: 'fast',
    model_tier: 'inherit',
    model_name: '',
    reasoning_effort: 'auto',
    priority: 'normal',
    isolation_mode: 'worktree',
    title_prefix: '',
    description:
      '## 目标页面 / 组件\n- \n\n## 视觉与交互调整项\n- \n\n## 适配注意点（响应式 / 暗色 / 多语言）\n- ',
    prompt:
      '复用项目现有设计变量与组件规范，避免硬编码颜色与尺寸；完成后核对浅色/深色模式、窄屏滚动与空数据/长文本边界状态。',
    dod_json: JSON.stringify([
      '复用宿主与项目统一设计变量，无硬编码突兀样式',
      '空状态、加载态与长文本溢出处理正常',
      '浅色/深色主题及不同窗口宽度下布局正常',
    ]),
    tags_json: JSON.stringify(['UI']),
  },
  {
    id: 'tpl-issue-triage',
    name: '问题排查',
    summary: '只读不改源码，快速定位触发链路、可疑文件位置与修复建议',
    category: '问题分析',
    track: 'fast',
    model_tier: 'inherit',
    model_name: '',
    reasoning_effort: 'high',
    priority: 'normal',
    isolation_mode: 'direct',
    title_prefix: '',
    description: '## 待排查现象或反馈单信息\n- ',
    prompt:
      '保持源码只读，追踪相关调用链，定位可疑源码文件与具体函数位置，分析可能原因与推荐修改方案，并将结论更新回任务报告。',
    dod_json: JSON.stringify([
      '定位到具体源码文件、函数与触发路径',
      '给出清晰的修复方案建议与风险评估',
    ]),
    tags_json: JSON.stringify(['缺陷修复']),
  },
  {
    id: 'tpl-spec-init',
    name: '梳理规范',
    summary: '扫描仓库结构、构建命令与工程约定，生成或精炼根目录 AGENTS.md',
    category: '项目规范',
    track: 'fast',
    model_tier: 'inherit',
    model_name: '',
    reasoning_effort: 'auto',
    priority: 'low',
    isolation_mode: 'direct',
    title_prefix: '',
    description:
      '## 规范整理重点\n- 梳理目录职责、常用构建测试命令与核心编码约定，写入根目录 AGENTS.md。',
    prompt:
      '通读仓库配置文件、目录结构与现有文档，在项目根目录生成或更新精简实用的单文件 AGENTS.md（控制在精炼可读篇幅内，只写对后续编码真正有约束力的信息）。',
    dod_json: JSON.stringify([
      '准确记录项目的构建、检查与测试命令',
      '清晰说明核心目录职责与架构边界约束',
    ]),
    tags_json: JSON.stringify(['文档/规范']),
  },
];

const RUNTIME_POINTER_PATH = path.join(os.homedir(), '.gemini', 'taskboard-runtime.json');

export function resolveDataDir(options = {}) {
  const fromArgOrEnv =
    options.explicitDir ||
    process.env.TASKBOARD_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    '';

  if (fromArgOrEnv && !fromArgOrEnv.includes('${')) {
    const resolved = path.resolve(fromArgOrEnv);
    if (options.persistPointer) {
      try {
        fs.mkdirSync(path.dirname(RUNTIME_POINTER_PATH), { recursive: true });
        const tmpFile = `${RUNTIME_POINTER_PATH}.${process.pid}.tmp`;
        fs.writeFileSync(
          tmpFile,
          JSON.stringify({ dataDir: resolved, updatedAt: Date.now() }, null, 2),
          'utf8'
        );
        fs.renameSync(tmpFile, RUNTIME_POINTER_PATH);
      } catch {}
    }
    return resolved;
  }

  try {
    if (fs.existsSync(RUNTIME_POINTER_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(RUNTIME_POINTER_PATH, 'utf8'));
      if (parsed && typeof parsed.dataDir === 'string' && parsed.dataDir.trim()) {
        return path.resolve(parsed.dataDir);
      }
    }
  } catch {}

  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'taskboard');
}

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS board_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_bindings (
  conversation_id TEXT PRIMARY KEY,
  workspace_path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_bindings_ws
  ON session_bindings(workspace_path, updated_at DESC);

CREATE TABLE IF NOT EXISTS task_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '自定义',
  track TEXT NOT NULL DEFAULT 'fast' CHECK (track IN ('fast', 'slow')),
  model_tier TEXT NOT NULL DEFAULT 'inherit' CHECK (model_tier IN ('inherit', 'pro', 'flash')),
  model_name TEXT NOT NULL DEFAULT '',
  reasoning_effort TEXT NOT NULL DEFAULT 'auto',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal', 'low')),
  isolation_mode TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation_mode IN ('worktree', 'direct')),
  title_prefix TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  dod_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  builtin INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_path TEXT NOT NULL,
  module TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  spec_path TEXT,
  lessons_note TEXT,
  track TEXT NOT NULL DEFAULT 'fast' CHECK (track IN ('fast', 'slow')),
  model_tier TEXT NOT NULL DEFAULT 'inherit' CHECK (model_tier IN ('inherit', 'pro', 'flash')),
  model_name TEXT NOT NULL DEFAULT '',
  reasoning_effort TEXT NOT NULL DEFAULT 'auto',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'in_progress', 'review', 'done', 'archived')
  ),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal', 'low')),
  isolation_mode TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation_mode IN ('worktree', 'direct')),
  branch_name TEXT,
  worktree_map_json TEXT,
  plan_markdown TEXT,
  plan_approved INTEGER NOT NULL DEFAULT 0,
  dod_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  waiting_human INTEGER,
  waiting_reason TEXT,
  active_conversation_id TEXT,
  target_conversation_id TEXT,
  cron_expr TEXT,
  cron_policy TEXT NOT NULL DEFAULT 'spawn_next' CHECK (cron_policy IN ('spawn_next', 'reset_todo')),
  last_cron_minute INTEGER,
  external_source_id TEXT,
  external_key TEXT,
  remote_status TEXT,
  completed_source TEXT,
  completed_note TEXT,
  completed_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_external
  ON tasks(external_source_id, external_key)
  WHERE external_source_id IS NOT NULL AND external_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_board
  ON tasks(workspace_path, status, priority, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_active_conv
  ON tasks(active_conversation_id)
  WHERE active_conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  PRIMARY KEY (task_id, depends_on_id),
  CHECK (task_id != depends_on_id)
);

CREATE TABLE IF NOT EXISTS executions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  agent_role TEXT NOT NULL DEFAULT 'task-worker',
  model_name TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'canceled')),
  report_json TEXT,
  git_stats_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_executions_task
  ON executions(task_id, started_at DESC);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('user', 'agent', 'system')),
  conversation_id TEXT,
  body TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comments_task
  ON comments(task_id, created_at ASC);

CREATE TABLE IF NOT EXISTS attachments (
  sha256 TEXT PRIMARY KEY,
  ext TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  source_url TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dispatch_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL CHECK (action IN ('new_conversation', 'send_message')),
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_path TEXT NOT NULL,
  target_conversation_id TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dispatch_pending
  ON dispatch_queue(status, created_at ASC);
`;

function deriveLegacyMigrationKey(workspacePath) {
  const rawName = path.basename(String(workspacePath || '')) || 'TASK';
  const spaced = rawName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
  if (!spaced) return 'TASK';
  const words = spaced.split(/\s+/).filter(Boolean);
  if (words.length === 1) {
    const w = words[0].toUpperCase();
    return w.length >= 2 && w.length <= 5 ? w : w.length > 5 ? w.slice(0, 4) : 'TASK';
  }
  if (words.length >= 3) {
    return words
      .slice(0, 4)
      .map((w) => w[0].toUpperCase())
      .join('');
  }
  const w1 = words[0].toUpperCase();
  const w2 = words[1].toUpperCase();
  return w1.length + w2.length <= 5 ? `${w1}${w2}` : w1.length <= 3 ? `${w1}${w2[0]}` : `${w1.slice(0, 3)}${w2[0]}`;
}

function migrateLegacyRandomTaskIds(db) {
  try {
    const legacyRows = db
      .prepare(
        "SELECT id, workspace_path FROM tasks WHERE id GLOB 't-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND worktree_map_json IS NULL ORDER BY created_at ASC"
      )
      .all();
    if (legacyRows.length === 0) return;

    if (NativeDatabaseSync) {
      db.exec('PRAGMA foreign_keys = OFF');
    }

    try {
      for (const row of legacyRows) {
        const oldId = String(row.id);
        const prefix = deriveLegacyMigrationKey(row.workspace_path);
        const seqKey = `seq:${prefix}`;
        let nextNum = 1;
        const seqRow = db.prepare('SELECT value_json FROM board_settings WHERE key = ?').get(seqKey);
        if (seqRow?.value_json) {
          const parsed = Number(JSON.parse(String(seqRow.value_json)));
          if (Number.isInteger(parsed) && parsed >= 1) nextNum = parsed + 1;
        }
        while (db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(`${prefix}-${nextNum}`)) {
          nextNum += 1;
        }
        const newId = `${prefix}-${nextNum}`;

        if (NativeDatabaseSync) {
          db.prepare('UPDATE tasks SET id = ?, updated_at = ? WHERE id = ?').run(newId, Date.now(), oldId);
          db.prepare('UPDATE task_dependencies SET task_id = ? WHERE task_id = ?').run(newId, oldId);
          db.prepare('UPDATE task_dependencies SET depends_on_id = ? WHERE depends_on_id = ?').run(newId, oldId);
          db.prepare('UPDATE executions SET task_id = ? WHERE task_id = ?').run(newId, oldId);
          db.prepare('UPDATE comments SET task_id = ? WHERE task_id = ?').run(newId, oldId);
          db.prepare('UPDATE dispatch_queue SET task_id = ? WHERE task_id = ?').run(newId, oldId);
        } else {
          execFileSync('sqlite3', ['-bail', db.dbPath], {
            input: [
              'PRAGMA foreign_keys = OFF;',
              'BEGIN IMMEDIATE;',
              `UPDATE tasks SET id = ${toSqlLiteral(newId)}, updated_at = ${Date.now()} WHERE id = ${toSqlLiteral(oldId)};`,
              `UPDATE task_dependencies SET task_id = ${toSqlLiteral(newId)} WHERE task_id = ${toSqlLiteral(oldId)};`,
              `UPDATE task_dependencies SET depends_on_id = ${toSqlLiteral(newId)} WHERE depends_on_id = ${toSqlLiteral(oldId)};`,
              `UPDATE executions SET task_id = ${toSqlLiteral(newId)} WHERE task_id = ${toSqlLiteral(oldId)};`,
              `UPDATE comments SET task_id = ${toSqlLiteral(newId)} WHERE task_id = ${toSqlLiteral(oldId)};`,
              `UPDATE dispatch_queue SET task_id = ${toSqlLiteral(newId)} WHERE task_id = ${toSqlLiteral(oldId)};`,
              'COMMIT;',
            ].join('\n'),
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        }

        db.prepare(
          `INSERT INTO board_settings (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
        ).run(seqKey, JSON.stringify(nextNum), Date.now());
      }
    } finally {
      if (NativeDatabaseSync) {
        db.exec('PRAGMA foreign_keys = ON');
      }
    }
  } catch {}
}

export function normalizeModuleName(raw) {
  const clean = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .replace(/^[:/\s-]+|[:/\s-]+$/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 24);
  if (!clean) return '';
  return /^[A-Za-z0-9._-]+$/.test(clean) ? clean.toLowerCase() : clean;
}

const IGNORED_SPEC_MODULE_STEMS = new Set(['agents', 'readme', 'index', 'overview', 'rollout-plan', 'template']);

export function inferTaskModule(taskId = '', specPath = '') {
  const idStr = String(taskId || '').trim();
  const idMatch = idStr.match(/^[A-Z0-9]+-([A-Z][A-Z0-9_]{1,15})-\d+$/i);
  if (idMatch) {
    return normalizeModuleName(idMatch[1]);
  }
  const normalizedSpec = String(specPath || '').replace(/\\/g, '/').trim();
  if (
    normalizedSpec &&
    normalizedSpec.includes('/') &&
    !normalizedSpec.includes('/00-global/') &&
    !normalizedSpec.startsWith('00-global/')
  ) {
    const stem = path.basename(normalizedSpec, path.extname(normalizedSpec)).toLowerCase();
    if (stem && !stem.startsWith('_') && !IGNORED_SPEC_MODULE_STEMS.has(stem)) {
      return normalizeModuleName(stem);
    }
  }
  return '';
}

function backfillTaskModules(db) {
  try {
    const rows = db.prepare("SELECT id, spec_path FROM tasks WHERE COALESCE(module, '') = ''").all();
    if (rows.length === 0) return;
    const upd = db.prepare('UPDATE tasks SET module = ? WHERE id = ?');
    for (const row of rows) {
      const mod = inferTaskModule(row.id, row.spec_path);
      if (mod) {
        upd.run(mod, row.id);
      }
    }
  } catch {}
}

function ensureColumn(db, tableName, colName, colDef) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!cols.some((c) => String(c.name) === colName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
    }
  } catch {}
}

const FOUR_COL_TASKS_COLUMNS = [
  'id',
  'workspace_path',
  'module',
  'title',
  'description',
  'prompt',
  'spec_path',
  'lessons_note',
  'track',
  'model_tier',
  'model_name',
  'reasoning_effort',
  'status',
  'priority',
  'isolation_mode',
  'branch_name',
  'worktree_map_json',
  'plan_markdown',
  'plan_approved',
  'dod_json',
  'tags_json',
  'waiting_human',
  'waiting_reason',
  'active_conversation_id',
  'target_conversation_id',
  'cron_expr',
  'cron_policy',
  'last_cron_minute',
  'external_source_id',
  'external_key',
  'remote_status',
  'completed_source',
  'completed_note',
  'completed_at',
  'version',
  'created_at',
  'updated_at',
];

function migrateTaskStatusToFourColumns(db, dbPath) {
  const tableRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get();
  const tableSql = String(tableRow?.sql || '');
  const needsTableRebuild =
    tableSql.includes("'backlog'") ||
    tableSql.includes("'plan_review'") ||
    tableSql.includes("'in_review'") ||
    tableSql.includes("'todo'");

  if (needsTableRebuild) {
    if (dbPath && fs.existsSync(dbPath)) {
      if (NativeDatabaseSync) {
        try {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } catch {}
      }
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = `${dbPath}.bak.4col_${ts}`;
      fs.copyFileSync(dbPath, backupPath);
    }

    const colList = FOUR_COL_TASKS_COLUMNS.join(', ');
    const selectList = FOUR_COL_TASKS_COLUMNS.map((col) =>
      col === 'status'
        ? `CASE status
             WHEN 'backlog' THEN 'pending'
             WHEN 'todo' THEN 'pending'
             WHEN 'plan_review' THEN 'review'
             WHEN 'in_review' THEN 'review'
             WHEN 'pending' THEN 'pending'
             WHEN 'in_progress' THEN 'in_progress'
             WHEN 'review' THEN 'review'
             WHEN 'done' THEN 'done'
             WHEN 'archived' THEN 'archived'
             ELSE 'pending'
           END`
        : col
    ).join(', ');

    const rebuildSql = `
CREATE TABLE tasks_4col_new (
  id TEXT PRIMARY KEY,
  workspace_path TEXT NOT NULL,
  module TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  spec_path TEXT,
  lessons_note TEXT,
  track TEXT NOT NULL DEFAULT 'fast' CHECK (track IN ('fast', 'slow')),
  model_tier TEXT NOT NULL DEFAULT 'inherit' CHECK (model_tier IN ('inherit', 'pro', 'flash')),
  model_name TEXT NOT NULL DEFAULT '',
  reasoning_effort TEXT NOT NULL DEFAULT 'auto',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'in_progress', 'review', 'done', 'archived')
  ),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal', 'low')),
  isolation_mode TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation_mode IN ('worktree', 'direct')),
  branch_name TEXT,
  worktree_map_json TEXT,
  plan_markdown TEXT,
  plan_approved INTEGER NOT NULL DEFAULT 0,
  dod_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  waiting_human INTEGER,
  waiting_reason TEXT,
  active_conversation_id TEXT,
  target_conversation_id TEXT,
  cron_expr TEXT,
  cron_policy TEXT NOT NULL DEFAULT 'spawn_next' CHECK (cron_policy IN ('spawn_next', 'reset_todo')),
  last_cron_minute INTEGER,
  external_source_id TEXT,
  external_key TEXT,
  remote_status TEXT,
  completed_source TEXT,
  completed_note TEXT,
  completed_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO tasks_4col_new (${colList})
SELECT ${selectList} FROM tasks;

DROP TABLE tasks;
ALTER TABLE tasks_4col_new RENAME TO tasks;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_external
  ON tasks(external_source_id, external_key)
  WHERE external_source_id IS NOT NULL AND external_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_board
  ON tasks(workspace_path, status, priority, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_active_conv
  ON tasks(active_conversation_id)
  WHERE active_conversation_id IS NOT NULL;
`;

    if (NativeDatabaseSync) {
      db.exec('PRAGMA foreign_keys = OFF');
      try {
        db.exec(`BEGIN IMMEDIATE;\n${rebuildSql}\nCOMMIT;`);
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {}
        throw err;
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new BoardError('MIGRATION_FK_ERROR', '4 列状态迁移后外键校验失败', { fkViolations });
      }
    } else {
      execFileSync('sqlite3', ['-bail', db.dbPath], {
        input: `PRAGMA foreign_keys = OFF;\nBEGIN IMMEDIATE;\n${rebuildSql}\nCOMMIT;\nPRAGMA foreign_keys = ON;\n`,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
  }

  // Normalize saved preferences collapsedColumns / collapseBacklog
  try {
    const prefRow = db.prepare("SELECT value_json FROM board_settings WHERE key = 'preferences'").get();
    if (prefRow?.value_json) {
      const parsed = JSON.parse(String(prefRow.value_json));
      if (parsed && typeof parsed === 'object') {
        let changed = false;
        if ('collapseBacklog' in parsed) {
          delete parsed.collapseBacklog;
          changed = true;
        }
        if (Array.isArray(parsed.collapsedColumns)) {
          const validBoardCols = new Set(['pending', 'in_progress', 'review', 'done']);
          const nextCols = [];
          for (const rawCol of parsed.collapsedColumns) {
            if (rawCol === 'backlog' || rawCol === 'plan_review') {
              changed = true;
              continue;
            }
            const mapped = normalizeTaskStatus(rawCol, '');
            if (mapped && validBoardCols.has(mapped)) {
              if (mapped !== rawCol) changed = true;
              if (!nextCols.includes(mapped)) nextCols.push(mapped);
            } else {
              changed = true;
            }
          }
          if (changed || nextCols.length !== parsed.collapsedColumns.length) {
            parsed.collapsedColumns = nextCols;
            changed = true;
          }
        }
        if (changed) {
          db.prepare('UPDATE board_settings SET value_json = ?, updated_at = ? WHERE key = ?').run(
            JSON.stringify(parsed),
            Date.now(),
            'preferences'
          );
        }
      }
    }
  } catch {}
}

function ensureMigrationsAndSeeds(db, dbPath) {
  ensureColumn(db, 'task_templates', 'summary', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'task_templates', 'model_tier', "TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn(db, 'task_templates', 'model_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'task_templates', 'reasoning_effort', "TEXT NOT NULL DEFAULT 'auto'");
  ensureColumn(db, 'task_templates', 'tags_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'tasks', 'module', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'tasks', 'spec_path', 'TEXT');
  ensureColumn(db, 'tasks', 'tags_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'tasks', 'lessons_note', 'TEXT');
  ensureColumn(db, 'tasks', 'model_tier', "TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn(db, 'tasks', 'model_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'tasks', 'reasoning_effort', "TEXT NOT NULL DEFAULT 'auto'");
  ensureColumn(db, 'tasks', 'completed_source', 'TEXT');
  ensureColumn(db, 'tasks', 'completed_note', 'TEXT');
  ensureColumn(db, 'tasks', 'completed_at', 'INTEGER');
  ensureColumn(db, 'executions', 'model_name', "TEXT NOT NULL DEFAULT ''");

  migrateTaskStatusToFourColumns(db, dbPath);
  migrateLegacyRandomTaskIds(db);
  backfillTaskModules(db);

  try {
    db.prepare("DELETE FROM task_templates WHERE id = 'tpl-tapd-triage' AND builtin = 1").run();
  } catch {}

  try {
    const now = Date.now();
    const upsertBuiltin = db.prepare(
      `INSERT INTO task_templates
       (id, name, summary, category, track, model_tier, model_name, reasoning_effort, priority, isolation_mode, title_prefix, description, prompt, dod_json, tags_json, builtin, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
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
         updated_at = excluded.updated_at
       WHERE task_templates.builtin = 1`
    );
    for (const tpl of BUILTIN_TEMPLATES) {
      upsertBuiltin.run(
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
  } catch {}
}

export function openBoardDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const assetsDir = path.join(dataDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const dbPath = path.join(dataDir, 'taskboard.db');
  const db = NativeDatabaseSync ? new NativeDatabaseSync(dbPath) : new SqliteCliFallback(dbPath);
  db.exec(SCHEMA_SQL);
  ensureMigrationsAndSeeds(db, dbPath);
  return { db, dbPath, assetsDir };
}

let txDepth = 0;
export function withTransaction(db, fn) {
  const spName = `sp_board_${txDepth}`;
  if (txDepth === 0) {
    db.exec('BEGIN IMMEDIATE');
  } else {
    db.exec(`SAVEPOINT ${spName}`);
  }
  txDepth += 1;
  try {
    const result = fn();
    txDepth -= 1;
    if (txDepth === 0) {
      db.exec('COMMIT');
    } else {
      db.exec(`RELEASE SAVEPOINT ${spName}`);
    }
    return result;
  } catch (err) {
    txDepth -= 1;
    try {
      if (txDepth === 0) {
        db.exec('ROLLBACK');
      } else {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        db.exec(`RELEASE SAVEPOINT ${spName}`);
      }
    } catch {}
    throw err;
  }
}

export function assertVersion(actualVersion, ifVersion, taskId) {
  if (ifVersion !== undefined && ifVersion !== null && Number(ifVersion) !== actualVersion) {
    throw new BoardError(
      'VERSION_CONFLICT',
      `任务 ${taskId} 已被其他操作更新（期望版本 ${ifVersion}，当前版本 ${actualVersion}），请刷新后重试。`,
      { taskId, expectedVersion: Number(ifVersion), actualVersion }
    );
  }
}

export function wouldCreateCycle(db, taskId, candidateDepIds) {
  const uniqueDeps = [...new Set(candidateDepIds)];
  if (uniqueDeps.includes(taskId)) return true;
  const stmt = db.prepare('SELECT depends_on_id FROM task_dependencies WHERE task_id = ?');
  const visited = new Set();
  const queue = [...uniqueDeps];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    if (current === taskId) return true;
    visited.add(current);

    const rows = stmt.all(current);
    for (const row of rows) {
      const next = String(row.depends_on_id);
      if (next === taskId) return true;
      if (!visited.has(next)) queue.push(next);
    }
  }
  return false;
}
