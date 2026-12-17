#!/usr/bin/env node
import { claimAutoTask, startAutoRun, stopAutoRun } from './lib/auto-run.mjs';
import { overviewDigest, progressChanges } from './lib/progress.mjs';
import { checkFeatureTasks, saveTaskCheck } from './lib/task-check.mjs';
import { IMPLEMENTATION_STAGES } from './lib/feature-assessment.mjs';
import { projectInventory, projectWorkPlan, createInventoryTask, organizeFeatures, assessFeatures } from './lib/inventory.mjs';
import { listFeatures, saveFeature, FEATURE_STATES } from './lib/features.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoardError, openBoardDb, resolveDataDir } from './lib/db.mjs';
import {
  DEFAULT_DISPATCH_PROMPT_TEMPLATES,
  DISPATCH_PROMPT_PLACEHOLDERS,
  agentApprovePlan,
  agentCompleteTask,
  appendWorkspaceSpecLesson,
  buildUiVerificationGuidance,
  claimTask,
  createTask,
  deleteTagDefinition,
  deleteTemplate,
  enqueueCodeReviewDispatch,
  enqueueTaskDispatch,
  exportFullBackup,
  flagHumanOrComment,
  getAgentPolicy,
  getModelCatalog,
  getPreferences,
  getProjectPreferencesMap,
  getTagCatalog,
  getTaskDetail,
  importFullBackup,
  initWorkspaceAgentsSpec,
  isUiTaggedTask,
  listTasks,
  listOverviewTasks,
  listTemplates,
  pinWorkspace,
  readReportArtifactsPreview,
  readTaskDiff,
  readWorkspaceSpec,
  resetProjectPreferences,
  resetTagCatalog,
  resetTemplate,
  savePreferences,
  saveProjectPreferences,
  saveTemplate,
  scanWorktreeHealth,
  submitCodeReview,
  submitExecutionReport,
  submitPlan,
  uiApprovePlan,
  uiBatchOperate,
  uiCompleteModuleReviewTasks,
  uiCompleteTask,
  uiDeleteOrArchiveTask,
  uiMoveTaskStatus,
  uiRejectWithFeedback,
  updateChecklist,
  updateTask,
  upsertTagDefinition,
} from './lib/state-machine.mjs';
import { getRuntimeHealth, inspectProjectConfig, saveProjectConfig } from './lib/config-service.mjs';
import {
  deleteConnection,
  dispatchStandalonePrompt,
  getConnectorStatusMap,
  getExternalItemDetail,
  getTriageSummary,
  hydrateExternalItem,
  listConnectorRemoteProjects,
  listConnectorsAndConnections,
  listExternalItems,
  prepareTriageDiagnoseDispatch,
  promoteExternalItemsToTask,
  readExternalAttachmentDataUrl,
  saveConnection,
  saveExternalItemDiagnosis,
  syncConnection,
  testConnectorConnection,
  updateExternalItemLocal,
  writebackExternalItems,
} from './lib/connectors.mjs';
import { loadProjectConfig } from './lib/project-config.mjs';
import { createProjectConversationViaApi, hasConversationServiceEnv } from './lib/conversation-api.mjs';
import { getCachedCliModels, resolveAgentApiModelArg } from './lib/model-utils.mjs';
import { applyPluginUpdate, checkForPluginUpdate, getCachedUpdateStatus } from './lib/updater.mjs';
import {
  discoverProjectsAndSessions,
  discoverProjectsAndSessionsAsync,
  resolveOfficialProjectId,
} from './lib/workspace-discovery.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const UI_RESOURCE_URI = 'ui://taskboard/app.html';
const UI_HTML_PATH = path.join(__dirname, 'ui', 'app.html');
const UI_VENDOR_MD_PATH = path.join(__dirname, 'ui', 'vendor', 'markdown-it.min.js');

function parseCliDataDir() {
  const idx = process.argv.indexOf('--data-dir');
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return undefined;
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();

const DATA_DIR = resolveDataDir({ explicitDir: parseCliDataDir(), persistPointer: isDirectEntry });
const MD_EXTENSIONS_DIR = path.join(DATA_DIR, 'md-extensions');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const { db, assetsDir: ASSETS_DIR } = openBoardDb(DATA_DIR);

function formatLocalBackupStamp(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function listSavedBackups() {
  try {
    if (!fs.existsSync(BACKUPS_DIR)) return [];
    const entries = fs.readdirSync(BACKUPS_DIR, { withFileTypes: true });
    const items = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.startsWith('.')) continue;
      const fullPath = path.join(BACKUPS_DIR, ent.name);
      try {
        const st = fs.statSync(fullPath);
        items.push({
          fileName: ent.name,
          path: fullPath,
          bytes: st.size,
          mtimeMs: Math.trunc(st.mtimeMs),
        });
      } catch {}
    }
    return items.sort((a, b) => b.mtimeMs - a.mtimeMs || b.fileName.localeCompare(a.fileName)).slice(0, 20);
  } catch {
    return [];
  }
}

function saveBackupToDisk(backupObj) {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const stamp = formatLocalBackupStamp(backupObj?.exportedAt || Date.now());
  let fileName = `taskboard-backup-${stamp}.json`;
  let savedPath = path.join(BACKUPS_DIR, fileName);
  let seq = 1;
  while (fs.existsSync(savedPath)) {
    fileName = `taskboard-backup-${stamp}-${seq++}.json`;
    savedPath = path.join(BACKUPS_DIR, fileName);
  }
  const text = JSON.stringify(backupObj, null, 2);
  fs.writeFileSync(savedPath, text, 'utf8');
  return {
    savedPath,
    fileName,
    bytes: Buffer.byteLength(text, 'utf8'),
    backupsDir: BACKUPS_DIR,
  };
}

function resolveBackupFilePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) throw new BoardError('INVALID_BACKUP', '请提供有效的备份文件路径。');
  const resolved = s.includes(path.sep) || s.includes('/') ? path.resolve(s) : path.join(BACKUPS_DIR, s);
  if (!resolved.endsWith('.json') || !fs.existsSync(resolved)) {
    throw new BoardError('BACKUP_NOT_FOUND', `未找到备份文件：${resolved}`);
  }
  return resolved;
}

function revealBackupPath(rawPath = '') {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const target = rawPath ? path.resolve(String(rawPath)) : BACKUPS_DIR;
  const backupsRoot = path.resolve(BACKUPS_DIR);
  const insideBackups = target === backupsRoot || target.startsWith(`${backupsRoot}${path.sep}`);
  if (!insideBackups) {
    throw new BoardError('INVALID_PATH', '仅允许打开插件备份目录内的文件。');
  }
  const existsAsFile = fs.existsSync(target) && fs.statSync(target).isFile();
  const cmd =
    process.platform === 'darwin'
      ? { bin: 'open', args: existsAsFile ? ['-R', target] : [backupsRoot] }
      : process.platform === 'win32'
        ? { bin: 'explorer', args: existsAsFile ? [`/select,${target}`] : [backupsRoot] }
        : { bin: 'xdg-open', args: [backupsRoot] };
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd.bin, cmd.args, { timeout: 5000 }, (err) => {
        resolve({ opened: !err, path: existsAsFile ? target : backupsRoot, error: err ? String(err.message || err) : '' });
      });
      if (typeof child.unref === 'function') child.unref();
    } catch (err) {
      resolve({ opened: false, path: existsAsFile ? target : backupsRoot, error: String(err?.message || err) });
    }
  });
}

const MD_EXT_README = `# Taskboard 外部 Markdown 扩展目录

放入此目录的 \`.js\` 与 \`.css\` 文件会在打开 Taskboard 看板时自动安全内联加载（离线与远程控制均可用）。
如需临时停用某个扩展，只需在文件名前加下划线（如 \`_my-ext.js\`）或改为 \`.disabled.js\`。

## 可用全局 API：\`window.TaskboardMarkdown\`

\`\`\`js
// 1. 接入标准 markdown-it 插件
window.TaskboardMarkdown.use(myMarkdownItPlugin, { /* options */ });

// 2. 自定义围栏代码块渲染器（例如 \`\`\`callout 或 \`\`\`mermaid）
window.TaskboardMarkdown.registerFence('callout', ({ code, info, esc }) => {
  return '<div class="md-alert md-alert-tip"><div class="md-alert-title">自定义块</div><p>' + esc(code) + '</p></div>';
});

// 3. DOM 渲染后异步钩子（例如图表/公式二次渲染）
window.TaskboardMarkdown.registerPostRender((rootEl) => {
  // 对 rootEl 内的特定节点做增强处理
});

// 4. 注入配套样式
window.TaskboardMarkdown.registerStyle('.my-ext-badge { color: #38bdf8; }');
\`\`\`
`;

function ensureMdExtensionsDir() {
  try {
    fs.mkdirSync(MD_EXTENSIONS_DIR, { recursive: true });
    const readmePath = path.join(MD_EXTENSIONS_DIR, 'README.md');
    if (!fs.existsSync(readmePath)) {
      fs.writeFileSync(readmePath, MD_EXT_README, 'utf8');
    }
  } catch {}
}

function escapeInlineScript(js) {
  return String(js || '').replace(/<\/script/gi, '<\\/script');
}

function escapeInlineStyle(css) {
  return String(css || '').replace(/<\/style/gi, '<\\/style');
}

function loadExternalMdExtensions() {
  ensureMdExtensionsDir();
  const cssBlocks = [];
  const jsBlocks = [];
  const files = [];
  const MAX_EXT_BYTES = 2 * 1024 * 1024;
  try {
    const entries = fs.readdirSync(MD_EXTENSIONS_DIR, { withFileTypes: true });
    const sorted = entries
      .filter((ent) => ent.isFile())
      .map((ent) => ent.name)
      .filter((name) => !name.startsWith('.') && !name.startsWith('_') && !name.endsWith('.disabled.js') && !name.endsWith('.disabled.css'))
      .sort((a, b) => a.localeCompare(b));
    for (const name of sorted) {
      const ext = path.extname(name).toLowerCase();
      if (ext !== '.js' && ext !== '.css') continue;
      const fullPath = path.join(MD_EXTENSIONS_DIR, name);
      try {
        const st = fs.statSync(fullPath);
        if (st.size > MAX_EXT_BYTES) {
          files.push({ name, type: ext.slice(1), bytes: st.size, skipped: '文件超过 2MB 上限' });
          continue;
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        files.push({ name, type: ext.slice(1), bytes: st.size });
        if (ext === '.css') {
          cssBlocks.push({ name, content });
        } else {
          jsBlocks.push({ name, content });
        }
      } catch (err) {
        files.push({ name, type: ext.slice(1), bytes: 0, skipped: err instanceof Error ? err.message : String(err) });
      }
    }
  } catch {}
  return { dir: MD_EXTENSIONS_DIR, cssBlocks, jsBlocks, files };
}

let cachedUiHtmlKey = '';
let cachedUiHtmlValue = '';

export function getUiBuildVersion() {
  ensureMdExtensionsDir();
  const safeStatKey = (p) => {
    try {
      const st = fs.statSync(p);
      return `${Math.trunc(st.mtimeMs)}-${st.size}`;
    } catch {
      return '0';
    }
  };
  return `${safeStatKey(UI_HTML_PATH)}:${safeStatKey(UI_VENDOR_MD_PATH)}:${safeStatKey(MD_EXTENSIONS_DIR)}`;
}

export function assembleUiHtml() {
  const cacheKey = getUiBuildVersion();
  if (cachedUiHtmlValue && cachedUiHtmlKey === cacheKey) {
    return cachedUiHtmlValue;
  }

  let html = fs.readFileSync(UI_HTML_PATH, 'utf8');
  let vendorMdJs = '';
  try {
    if (fs.existsSync(UI_VENDOR_MD_PATH)) {
      vendorMdJs = fs.readFileSync(UI_VENDOR_MD_PATH, 'utf8');
    }
  } catch {}

  const extBundle = loadExternalMdExtensions();
  const metaJson = escapeInlineScript(
    JSON.stringify({
      engine: vendorMdJs ? 'markdown-it' : 'fallback',
      dir: extBundle.dir,
      files: extBundle.files,
    })
  );

  const headInjectParts = [];
  if (vendorMdJs) {
    headInjectParts.push(`<script data-tb-vendor="markdown-it">\n${escapeInlineScript(vendorMdJs)}\n</script>`);
  }
  headInjectParts.push(
    `<script>window.__TB_MD_EXT_META__ = ${metaJson}; window.__TB_EXTERNAL_MD_EXT_STATUS__ = [];</script>`
  );
  for (const css of extBundle.cssBlocks) {
    headInjectParts.push(
      `<style data-tb-md-ext="${css.name.replace(/"/g, '&quot;')}">\n${escapeInlineStyle(css.content)}\n</style>`
    );
  }

  const bodyInjectParts = [];
  for (const js of extBundle.jsBlocks) {
    const safeName = JSON.stringify(js.name);
    bodyInjectParts.push(
      `<script data-tb-md-ext="${js.name.replace(/"/g, '&quot;')}">\n` +
        `(function(){\n  try {\n${escapeInlineScript(js.content)}\n` +
        `    window.__TB_EXTERNAL_MD_EXT_STATUS__.push({ name: ${safeName}, type: 'js', status: 'loaded' });\n` +
        `  } catch (err) {\n` +
        `    console.error('[Taskboard MD Extension Error]', ${safeName}, err);\n` +
        `    window.__TB_EXTERNAL_MD_EXT_STATUS__.push({ name: ${safeName}, type: 'js', status: 'error', error: String(err && err.message || err) });\n` +
        `  }\n})();\n</script>`
    );
  }

  const headInject = headInjectParts.join('\n');
  const bodyInject = bodyInjectParts.join('\n');

  if (html.includes('<!--TB_MD_VENDOR_AND_CSS-->')) {
    html = html.replace('<!--TB_MD_VENDOR_AND_CSS-->', () => headInject);
  } else {
    html = html.replace('</head>', () => `${headInject}\n</head>`);
  }

  if (html.includes('<!--TB_MD_EXTERNAL_SCRIPTS-->')) {
    html = html.replace('<!--TB_MD_EXTERNAL_SCRIPTS-->', () => bodyInject);
  } else if (bodyInject) {
    html = html.replace('</body>', () => `${bodyInject}\n</body>`);
  }

  cachedUiHtmlKey = cacheKey;
  cachedUiHtmlValue = html;
  return html;
}

export const TOOL_DEFINITIONS = [
  {
    name: 'taskboard_open',
    description: '在 Antigravity App 中打开 Taskboard 任务看板面板（命令行环境下返回当前任务概览）。',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string', description: '可选：按项目名称或根目录绝对路径筛选' },
      },
    },
    _meta: {
      ui: { resourceUri: UI_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Taskboard' },
          { type: 'global', title: 'Taskboard' },
        ],
      },
    },
  },
  {
    name: 'taskboard_inventory',
    description: '只读盘点已登记项目的功能候选，返回需求路径、原型清单、接口与源码匹配样例、关联任务线索和覆盖范围。每项 gap 给出核对、协调或推进建议，draft 仅为待审阅草稿，不自动建卡。匹配不证明实现或可用性，未匹配也不证明缺失。',
    inputSchema: {
      type: 'object', required: ['workspacePath'],
      properties: {
        workspacePath: { type: 'string', description: '已登记项目的绝对路径' },
        module: { type: 'string', description: '可选，限定候选模块' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'taskboard_auto_claim',
    description: '仅接收插件本轮已经派发的这一项任务。按派发内容原样提供项目、轮次和任务编号。失败就停止，不能通过普通领取绕过。',
    inputSchema: { type:'object',required:['workspacePath','runId','taskId'],additionalProperties:false,properties:{
      workspacePath:{type:'string'},runId:{type:'string'},taskId:{type:'string'},conversationId:{type:'string'},
    }},
  },
  {
    name: 'taskboard_work_plan',
    description: '只读查看项目接下来该做什么。first 是建议优先处理的一项，items 按操作排序，needs 单列决定和外部条件。canStart 仅指可做 next 所述步骤。查看建议不会认领任务、派发、确认方案或验收。',
    inputSchema: {type:'object',required:['workspacePath'],properties:{
      workspacePath:{type:'string',description:'已登记的项目路径'},module:{type:'string',description:'可选，限定模块'},
    }},
    annotations:{readOnlyHint:true},
  },
  {
    name: 'taskboard_progress_changes',
    description: '只读查看本项目功能的依据变化、当前与上次测试结果、需要复核的任务及最近一次判断变化。只对受影响的功能核对后按需更新。',
    inputSchema:{type:'object',required:['workspacePath'],properties:{
      workspacePath:{type:'string'},module:{type:'string'}
    }},
    annotations:{readOnlyHint:true},
  },
  {
    name: 'taskboard_check_feature_tasks',
    description: '只读核对当前部分实现和核心功能未接通的功能。返回全部未完成任务及验收要求、历史任务和跨模块文字线索。请用 taskboard_get 复核相关任务正文、执行记录和留言，合并重复工作。线索不代表已覆盖。',
    inputSchema: {type:'object',required:['workspacePath'],properties:{workspacePath:{type:'string'}}},
    annotations:{readOnlyHint:true},
  },
  {
    name: 'taskboard_save_task_check',
    description: '把 AI 核对后的本地报告显示在项目总览。仅保存报告，绝不改动任务、验收或功能。使用上次 taskboard_check_feature_tasks 的 token，每项工作可以涉及多个功能，协调事项单列。',
    inputSchema: {type:'object',required:['workspacePath','token','work','coordination'],properties:{
      workspacePath:{type:'string'}, token:{type:'string'},
      work:{type:'array',minItems:1,maxItems:500,items:{type:'object',additionalProperties:false,
        required:['kind','features','title','tasks','history','reason','acceptance'],properties:{
          kind:{type:'string',enum:['reuse','extend','missing','decision'],description:'沿用原任务、补充原任务、缺少开发任务、待决定范围'},
          features:{type:'array',items:{type:'string'},description:'涉及的功能 ID'},
          tasks:{type:'array',items:{type:'string'},description:'未完成的关联任务编号，缺少任务时只列需避免重复的相邻工作'},
          history:{type:'array',items:{type:'string'},description:'已完成或归档的相关任务编号'},
          title:{type:'string',maxLength:180}, reason:{type:'string',maxLength:500,description:'现有任务已覆盖什么，还缺什么'},
          acceptance:{type:'string',maxLength:500,description:'下一步和验收要求'},
        }}},
      coordination:{type:'array',maxItems:500,items:{type:'object',additionalProperties:false,
        required:['features','owner','request'],properties:{
          features:{type:'array',items:{type:'string'}},owner:{type:'string',maxLength:50,description:'由谁决定或提供条件'},
          type:{type:'string',enum:['decision','resource'],description:'decision 表示需确认的选择，resource 表示需提供的资料或条件'},
          request:{type:'string',maxLength:500,description:'需要的决定或外部条件、建议和影响'},
        }}},
    }},
  },
  {
    name: 'taskboard_assess_features',
    description: '根据实际需求、原型和代码逐项写入 AI 实现进度和下一步。自动读取指定的单组 JUnit XML 和可选画面对比报告。不会改变可用性结论、任务或验收。通过 taskboard_features 的 list 读取版本和结果。',
    inputSchema: { type:'object', required:['workspacePath','items'], properties:{
      workspacePath:{type:'string',description:'已登记项目的绝对路径'},
      visualReport:{type:'string',description:'项目内画面对比 JSON 相对路径，screens 数组中以 id 和 PASS/FAIL 的 status 匹配原型'},
      items:{type:'array', minItems:1, maxItems:500, items:{type:'object', additionalProperties:false,
        required:['id','ifVersion','stage','finding','next','sources'],properties:{
          id:{type:'string'}, ifVersion:{type:'integer'},
          stage:{type:'string',enum:IMPLEMENTATION_STAGES,description:'connected 主流程已有实现，partial 部分实现，missing 核心功能未接通，scope 范围待确认，hidden 按要求隐藏，unknown 依据不足'},
          finding:{type:'string',maxLength:500,description:'已实现的用户行为、发现的缺口与局限'},
          next:{type:'string',maxLength:500,description:'下一项需要补齐或复验的具体行为'},
          sources:{type:'array',maxItems:12,items:{type:'string'},description:'实际核对过的代码及文档相对路径，可带行号'},
          reports:{type:'array',maxItems:12,items:{type:'string'},description:'对应功能的 JUnit XML 相对路径，不得借用无关用例'},
        }}},
    }},
  },
  {
    name: 'taskboard_features',
    description: 'list 查询已保存功能。organize 根据 taskboard_inventory 返回的 sourceRef 批量整理功能，可改为易懂的名称、补充未匹配原型和核实过的任务。只新增待验证项，跳过已有项。save 新建或更新单项功能。同一项目内以功能名称和可选模块去重。验收条件由项目定义。更新需要 id 和 ifVersion，提交完整记录。需要人工协调时应同时对关联任务调用 taskboard_flag_human。确认可用或不可用请在总览中核对证据。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'organize'] },
        items: { type: 'array', minItems: 1, maxItems: 500, description: 'organize 必填，每项对应一条来源',
          items: { type: 'object', required: ['sourceRef'], additionalProperties: false, properties: {
            sourceRef: { type: 'string', description: '当前项目盘点结果中 rows 的 sourceRef 原值' },
            name: { type: 'string', description: '用户能看懂的功能名称，省略时沿用文档标题' },
            prototypeRefs: { type: 'array', items: { type: 'string' }, description: '已核实属于此功能的 unmatched 中的 ref' },
            taskIds: { type: 'array', items: { type: 'string' }, description: '核对任务内容后确定的同项目任务，不能直接复制匹配结果' },
          } } },
        workspacePath: { type: 'string', description: '项目绝对路径。保存时必填' },
        id: { type: 'string' }, ifVersion: { type: 'integer' },
        name: { type: 'string' }, module: { type: 'string' },
        build: { type: 'string', description: '验证对应的版本或修订标识' },
        status: { type: 'string', enum: FEATURE_STATES },
        evidence: { type: 'string', description: '按项目约定记录验证条件、结果和依据，或需协调的具体事项' },
        taskIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'taskboard_list',
    description: '查询任务列表。workspacePath 可省略（查询全部）或直接传入侧边栏项目名称。',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string', description: '可选：项目名称、"."（当前对话项目）或目录绝对路径' },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'review', 'done', 'archived'],
        },
        priority: { type: 'string', enum: ['urgent', 'normal', 'low'] },
        module: { type: 'string', description: '可选：按所属模块筛选（如 auth / billing / core；传 __UNASSIGNED__ 查看未分组任务）' },
        tag: { type: 'string', description: '可选：按领域/层级标签筛选（如 UI / 业务逻辑 / 数据/接口）' },
        waitingForHumanOnly: { type: 'boolean' },
        query: { type: 'string' },
      },
    },
  },
  {
    name: 'taskboard_get',
    description: '读取单张任务的完整详情：需求说明、关联规范 (Spec)、所选模型与思考强度、前置依赖、修改方案、留言记录、验收清单与执行历史。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
  {
    name: 'taskboard_create',
    description:
      '在对话中或看板上创建任务，已打开的 Taskboard 面板会自动同步显示，并自动按项目与模块生成规范递增编号（如 APP-AUTH-1、APP-1；未传 module 时自动从 specPath 推导）。支持指定当前 Agent 可用模型与思考强度（reasoningEffort），不指定则显示为「自动」。',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        workspacePath: {
          type: 'string',
          description: '可选：省略时自动关联当前对话所属项目；也可传入侧边栏项目名或绝对路径',
        },
        module: {
          type: 'string',
          description: '可选：模块标识（如 auth / billing / core），用于生成 APP-AUTH-1 编号；省略时自动从 specPath（如 docs/specs/auth.md）提取',
        },
        title: {
          type: 'string',
          description: '清晰规范的任务标题（建议使用「动词 + 模块/对象 + 目标」，如「优化任务详情居中弹窗展示」）',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '推荐：已定位的涉及源码文件或目录相对路径列表（如 ["scripts/ui/app.html", "scripts/lib/state-machine.mjs"]），系统将自动作为代码锚点透出并辅助推导模块与标签',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选任务标签（不传时按 files 与标题自动推导 UI / 缺陷修复 / 测试/验收 / 文档/规范）',
        },
        templateId: {
          type: 'string',
          description: '可选模板 ID（tpl-feature-slow / tpl-bugfix-fast / tpl-refactor-safe / tpl-ui-polish / tpl-issue-triage / tpl-spec-init）',
        },
        specPath: {
          type: 'string',
          description: '可选关联的项目规范或 Spec 文档相对路径（如 AGENTS.md 或 docs/specs/auth.md）',
        },
        description: { type: 'string', description: '聚焦干货：涉及文件/函数入口、核心改动要点或根因假设、具体验证命令' },
        prompt: { type: 'string' },
        track: {
          type: 'string',
          enum: ['fast', 'slow'],
          description: 'fast=直接开始执行；slow=先结合 Spec 生成修改方案，用户确认后再改代码',
        },
        model: {
          type: 'string',
          description:
            '可选：指定当前环境 Agent 可用的模型 ID 或显示名称；不传或传 "auto" 则显示为「自动」',
        },
        reasoningEffort: {
          type: 'string',
          enum: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: '思考强度：auto=自动，low=低，medium=中，high=高，xhigh=超高 (Extra)，max=最大（按所选模型实际支持档位自动适配）',
        },
        status: { type: 'string', enum: ['pending'], default: 'pending' },
        priority: { type: 'string', enum: ['urgent', 'normal', 'low'] },
        isolationMode: { type: 'string', enum: ['worktree', 'direct'] },
        externalSourceId: { type: 'string', description: '外部来源系统名，需与 externalKey 配对，外部缺陷请同时打「外部 Bug」标签' },
        externalKey: { type: 'string', description: '来源系统中的唯一编号，如 ANDROID-337' },
        branchName: { type: 'string', description: '可选自定义 Git 分支名' },
        checklist: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：0-5 项具体可验证的断言或测试命令（禁止填“核心逻辑自测通过”等空话）',
        },
        blockedBy: { type: 'array', items: { type: 'string' }, description: '同项目前置依赖任务 ID 列表' },
        targetConversationId: { type: 'string', description: '可选绑定指定对话 ID' },
        cronExpr: { type: 'string', description: '可选 5 段式定时表达式' },
        cronPolicy: { type: 'string', enum: ['spawn_next', 'reset_todo'] },
      },
    },
  },
  {
    name: 'taskboard_update',
    description:
      '更新任务标题、需求说明、关联 Spec 路径、模型、思考强度、状态、优先级、执行方式、验收清单或前置依赖（禁止直接改为 done，完结请走 taskboard_complete）。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        module: { type: 'string', description: '可选：更新任务所属模块标识（如 auth / billing / core，传空字符串可清空）' },
        title: { type: 'string' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '更新任务领域/层级标签列表（传数组整体替换，最多 6 个）',
        },
        description: { type: 'string' },
        prompt: { type: 'string' },
        specPath: { type: 'string', description: '关联的项目规范或 Spec 相对路径' },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'review', 'archived'],
        },
        priority: { type: 'string', enum: ['urgent', 'normal', 'low'] },
        track: { type: 'string', enum: ['fast', 'slow'] },
        model: {
          type: 'string',
          description: '指定 Agent 可用模型名称或 ID；传 "auto" 恢复为自动',
        },
        reasoningEffort: {
          type: 'string',
          enum: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
        promoteToTodo: { type: 'boolean', description: '整理完毕后将待整理任务移入待处理' },
        checklist: { type: 'array', items: { type: 'string' } },
        blockedBy: { type: 'array', items: { type: 'string' } },
        ifVersion: { type: 'integer' },
      },
    },
  },
  {
    name: 'taskboard_claim',
    description:
      '认领任务并绑定当前对话。自动返回项目 AGENTS.md / Spec 规范上下文与独立 Git Worktree 分支目录路径。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        workspacePath: { type: 'string', description: '可选：当前项目目录路径或项目名' },
        conversationId: { type: 'string', description: '可选：当前对话 ID' },
        agentRole: {
          type: 'string',
          enum: ['task-planner', 'task-planner-flash', 'task-worker', 'task-worker-pro', 'task-worker-flash'],
        },
        ifVersion: { type: 'integer' },
      },
    },
  },
  {
    name: 'taskboard_submit_plan',
    description:
      '提交编码前的结构化修改方案（1.修改目标与非目标 2.涉及文件 3.核心实现思路 4.分步验证方式），移入待确认（review）列并标记方案待确认。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'planMarkdown'],
      properties: {
        taskId: { type: 'string' },
        planMarkdown: { type: 'string' },
        conversationId: { type: 'string' },
        ifVersion: { type: 'integer' },
      },
    },
  },
  {
    name: 'taskboard_approve_plan',
    description:
      '在设置允许的策略（chat_confirmed / auto_on_pass）下，由 Agent 代为批准处于待确认（review）列且方案未确认的修改方案并移入待处理（pending），以便继续认领编码。两种模式都必须填写用户同意当前方案的明确依据（confirmationNote）。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'confirmationNote'],
      properties: {
        taskId: { type: 'string' },
        confirmationNote: {
          type: 'string',
          description: '用户在对话中明确同意该修改方案的依据',
        },
        feedback: { type: 'string', description: '可选：用户补充的方案调整备注' },
        conversationId: { type: 'string' },
        ifVersion: { type: 'integer' },
      },
    },
  },
  {
    name: 'taskboard_checklist',
    description: '管理任务验收清单：支持单条 itemId、批量 itemIds 或 checkAll: true 一次勾选（常规执行推荐直接在 taskboard_submit_report 中传入 checkAll: true 一步完成，无需单独调用本工具）。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'action'],
      properties: {
        taskId: { type: 'string' },
        action: { type: 'string', enum: ['add', 'check', 'uncheck', 'remove'] },
        itemId: { type: 'string', description: '单条目标检查项 ID' },
        itemIds: { type: 'array', items: { type: 'string' }, description: '可选：批量勾选或取消的检查项 ID 列表' },
        checkAll: { type: 'boolean', description: 'check 时传 true 可一次勾选全部检查项' },
        text: { type: 'string', description: 'add 必填的新检查项内容' },
        evidence: { type: 'string', description: 'check 必填的测试或验证结果说明' },
      },
    },
  },
  {
    name: 'taskboard_submit_report',
    description:
      '提交结构化执行报告，支持内联一次勾选验收清单（checkAll: true 或 checkedItemIds）及在满足策略时一步完结（autoComplete: true），省去多次工具往返。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'summary', 'verification'],
      properties: {
        taskId: { type: 'string' },
        conversationId: { type: 'string' },
        summary: { type: 'string', description: '精炼改动摘要与核心取舍（2-4 句讲清实质变化）' },
        files: { type: 'array', items: { type: 'string' }, description: '实际修改的文件相对路径列表' },
        verification: {
          type: 'string',
          description: '已执行的检查、测试命令与通过结果',
        },
        checkAll: {
          type: 'boolean',
          description: '普通任务可批量勾选供人工核对，AI 自动验收仍需逐项证据',
        },
        itemEvidence: {
          type: 'array',
          description: '严格验收或 AI 自主完结时逐项提交。每项需独立说明，关联实际运行成功的门禁 ID。',
          items: { type: 'object', required: ['itemId', 'gateId', 'detail'], properties: {
            itemId: { type: 'string' }, gateId: { type: 'string' }, detail: { type: 'string' },
          } },
        },
        checkedItemIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：仅内联勾选指定的检查项 ID 列表',
        },
        evidence: {
          type: 'string',
          description: '可选：自定义内联勾选清单项的验证证据（默认取 verification 摘要）',
        },
        autoComplete: {
          type: 'boolean',
          description: '可选：在 auto_on_pass 策略（非 UI 任务）或用户已明确确认（提供 confirmationNote）时传 true，提交报告后直接一步验收完结',
        },
        confirmationNote: {
          type: 'string',
          description: 'autoComplete 在 chat_confirmed 模式下所需的用户明确确认依据',
        },
        appendLessonToAgents: {
          type: 'boolean',
          description: 'autoComplete 一步完结时是否同步将 lessonsLearned 写入 AGENTS.md',
        },
        howToVerify: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：2–3 条面向人工验收的快速核对指引（如打开某页面检查某行为，或运行某命令确认输出）',
        },
        artifacts: {
          type: 'array',
          items: { type: 'string' },
          description:
            '验证产物与截图路径列表（支持 "说明文字::文件路径" 或纯路径）；UI 任务图片会自动持久化归档供看板预览',
        },
        risks: { type: 'string' },
        lessonsLearned: {
          type: 'string',
          description: '可选：本次提炼的防踩坑经验/架构约定',
        },
        specUpdated: { type: 'boolean', description: '如需求或接口有变动，是否已同步更新 Spec 文档' },
        handoverNote: { type: 'string' },
      },
    },
  },
  {
    name: 'taskboard_complete',
    description:
      '正式验收完结处于待确认（review）列的任务：校验策略开关（agentCompletePolicy）、已提交成功执行报告与 100% 勾选验收清单，按 Worktree 安全边界处理分支，写入审计来源/备注，并可选沉淀经验到 AGENTS.md。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        confirmationNote: {
          type: 'string',
          description: '用户在对话中的明确验收确认依据（chat_confirmed 模式必填；auto_on_pass 模式可选）',
        },
        appendLessonToAgents: {
          type: 'boolean',
          description: '可选：是否将本次 lessonsLearned 沉淀写入项目根目录 AGENTS.md',
        },
        lessonText: {
          type: 'string',
          description: '可选：覆盖待写入 AGENTS.md 的经验总结文本（默认取任务已记录的 lessonsLearned）',
        },
        mergeWorktree: {
          type: 'boolean',
          description: '仅当设置开启「允许 Agent 自动合并 Worktree」时生效，默认 true 合并并清理分支',
        },
        cleanupWorktree: {
          type: 'boolean',
          description: '合并后是否清理 Worktree 目录，默认 true',
        },
        deleteBranch: {
          type: 'boolean',
          description: '合并并清理后是否删除临时分支，默认 false',
        },
        conversationId: { type: 'string' },
        ifVersion: { type: 'integer' },
      },
    },
  },
  {
    name: 'taskboard_submit_review',
    description:
      '提交独立只读代码复审结论（由 code-reviewer 子代理调用）：记录 verdict（approve / request_changes / comment）、摘要与结构化问题列表，展示在看板「报告与 Diff」顶部辅助人工验收。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'verdict', 'summary'],
      properties: {
        taskId: { type: 'string' },
        verdict: {
          type: 'string',
          enum: ['approve', 'request_changes', 'comment'],
          description: '复审结论：approve=通过，request_changes=建议修改，comment=补充提醒',
        },
        summary: { type: 'string', description: '2–4 句直击要害的代码审查总结' },
        issues: {
          type: 'array',
          description: '可选：具体问题列表',
          items: {
            type: 'object',
            required: ['message'],
            properties: {
              severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
              file: { type: 'string' },
              line: { type: 'integer' },
              message: { type: 'string' },
              suggestion: { type: 'string' },
            },
          },
        },
        reviewer: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
  },
  {
    name: 'taskboard_flag_human',
    description: '标记或解除需人工协助状态，或追加任务留言（请勿填入密钥或密码）。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        waitingForHuman: { type: 'boolean', description: 'true 等待用户协助；false 表示已就绪待复验' },
        restoreAutoDetect: { type: 'boolean', description: 'true 恢复默认状态' },
        requestKey: { type: 'string', description: '同一协调缺口使用相同编号，默认 default。就绪后按此编号传 waitingForHuman=false，仍须重新提交验证报告。' },
        waitingReason: { type: 'string' },
        requestType: { type:'string',enum:['decision','resource'], description:'技术选型或需求决定用 decision，缺少外部条件用 resource' },
        comment: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
  },
  {
    name: 'taskboard_triage_get',
    description: '只读获取外部工单收件箱中的单条工单详情、人工补充说明、AI 分析结论与本地已缓存截图路径（不修改外部平台）。',
    inputSchema: {
      type: 'object',
      required: ['itemId'],
      properties: {
        itemId: { type: 'string', description: '外部工单本地 ID（格式如 conn-xxxx:12345）' },
      },
    },
  },
  {
    name: 'taskboard_triage_save_diagnosis',
    description: '保存对外部工单的只读 AI 根因分析结果（根因、疑似源码路径、风险等级与修复步骤）。仅写本地收件箱，不改动任何外部工单平台。',
    inputSchema: {
      type: 'object',
      required: ['itemId', 'rootCauseSummary'],
      properties: {
        itemId: { type: 'string' },
        category: { type: 'string', description: '问题分类，如 UI / 状态流转 / 网络 / 数据' },
        confidence: { type: 'integer', minimum: 0, maximum: 100, description: '定位置信度 0-100' },
        suspectedFiles: { type: 'array', items: { type: 'string' }, description: '真实存在的相对源码路径' },
        fixTrack: { type: 'string', enum: ['fast', 'slow'] },
        riskLevel: { type: 'string', enum: ['high', 'medium', 'low'] },
        rootCauseSummary: { type: 'string', description: '根因分析摘要' },
        fixSteps: { type: 'array', items: { type: 'string' }, description: '3-6 条可执行修复步骤' },
        verification: { type: 'string', description: '建议验证方式或测试命令' },
        manualReview: { type: 'boolean' },
        manualReviewReason: { type: 'string' },
      },
    },
  },
  {
    name: 'taskboard_ui_action',
    description: 'Internal UI bridge endpoint exclusively for the Taskboard MCP App.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'bootstrap',
            'poll_digest',
            'get_ui_html',
            'snapshot',
            'inventory',
            'create_inventory_task',
            'save_feature',
            'detail',
            'create_task',
            'update_task',
            'move_status',
            'delete_single_task',
            'checklist_toggle',
            'checklist_add',
            'checklist_remove',
            'coordination_ready',
            'add_comment',
            'approve_plan',
            'complete_task',
            'reject_review',
            'auto_run_start',
            'auto_run_stop',
            'dispatch_now',
            'dispatch_code_review',
            'batch_op',
            'complete_module_review',
            'read_diff',
            'read_artifacts',
            'read_spec',
            'init_agents_md',
            'append_spec_lesson',
            'pin_workspace',
            'save_preferences',
            'save_project_preferences',
            'reset_project_preferences',
            'save_template',
            'delete_template',
            'reset_template',
            'upsert_tag',
            'delete_tag',
            'reset_tags',
            'export_backup',
            'import_backup',
            'list_backups',
            'reveal_backup',
            'scan_health',
            'check_update',
            'apply_update',
            'get_project_config',
            'save_project_config',
            'get_runtime_health',
            'connectors_list',
            'connector_save',
            'connector_delete',
            'connector_test',
            'connector_remote_projects',
            'connector_status_map',
            'connector_sync',
            'triage_list',
            'triage_detail',
            'triage_read_attachment',
            'triage_update_item',
            'triage_diagnose',
            'triage_dispatch_prompt',
            'triage_promote',
            'triage_writeback',
          ],
        },
        payload: { type: 'object' },
      },
    },
    _meta: {
      ui: {
        resourceUri: UI_RESOURCE_URI,
        visibility: ['app'],
      },
    },
  },
];

function textResult(text, extraMeta) {
  return {
    content: [{ type: 'text', text }],
    ...(extraMeta ? { _meta: extraMeta } : {}),
  };
}

export async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'taskboard_open': {
      const items = listTasks(db, { workspacePath: args.workspacePath });
      const projects = discoverProjectsAndSessions(db);
      const byStatus = items.reduce((acc, t) => {
        acc[t.status] = (acc[t.status] || 0) + 1;
        return acc;
      }, {});
      const summary =
        `Taskboard 已就绪（侧边栏项目 ${projects.length} 个，活动任务 ${items.length} 项：` +
        `待处理 ${byStatus.pending || 0} · 进行中 ${byStatus.in_progress || 0} · ` +
        `待确认 ${byStatus.review || 0} · 已完成 ${byStatus.done || 0}）。`;
      return textResult(summary, { ui: { resourceUri: UI_RESOURCE_URI } });
    }

    case 'taskboard_work_plan':
      return textResult(JSON.stringify(projectWorkPlan(db,args)));
    case 'taskboard_progress_changes':
      return textResult(JSON.stringify(progressChanges(db,args)));
    case 'taskboard_check_feature_tasks':
      return textResult(JSON.stringify(checkFeatureTasks(db,args)));
    case 'taskboard_save_task_check':
      return textResult(JSON.stringify(saveTaskCheck(db,args)));
    case 'taskboard_assess_features':
      return textResult(JSON.stringify(assessFeatures(db,args)));
    case 'taskboard_inventory':
      return textResult(JSON.stringify(projectInventory(db, args, true)));
    case 'taskboard_features': {
      if (args.action === 'organize') return textResult(JSON.stringify(organizeFeatures(db, args)));
      if (args.action === 'list') return textResult(JSON.stringify(listFeatures(db, args)));
      if (args.action === 'save') return textResult(JSON.stringify(saveFeature(db, args)));
      throw new BoardError('INVALID_INPUT', '未知功能操作。');
    }
    case 'taskboard_list': {
      const items = listTasks(db, args);
      if (items.length === 0) {
        return textResult('当前筛选条件下暂无任务。');
      }
      const lines = items.map((t) => {
        const modeText = t.track === 'slow' ? '先确认方案' : '直接执行';
        const specTag = t.specPath ? ` | Spec:${t.specPath}` : '';
        const modPart = t.module ? ` [模块:${t.module}]` : '';
        const tagsPart = t.tags && t.tags.length > 0 ? ` [${t.tags.join(', ')}]` : '';
        return `- [${t.id}] [${t.projectName}]${modPart}${tagsPart} (${t.status} | ${modeText} | 模型:${t.modelDisplay} | ${t.priority} | 清单 ${t.checklistSummary}${specTag}${t.waitingHuman ? ' | 需人工协助' : ''}${!t.dependenciesMet ? ' | 前置未完' : ''}) ${t.title}`;
      });
      return textResult(lines.join('\n'));
    }

    case 'taskboard_get': {
      const detail = getTaskDetail(db, String(args.taskId || ''));
      return textResult(JSON.stringify(detail, null, 2));
    }

    case 'taskboard_create': {
      const created = createTask(db, args);
      const modeLabel = created.track === 'slow' ? '先生成修改方案再改代码' : '直接开始执行';
      const specInfo = created.specPath ? `\n- 关联规范：${created.specPath}` : '';
      const modInfo = created.module ? `\n- 所属模块：${created.module}` : '';
      const tagInfo = created.tags?.length ? `\n- 任务标签：${created.tags.join(' / ')}` : '';
      return textResult(
        `已创建任务 ${created.id}：「${created.title}」\n- 所属项目：${created.projectName} (${created.workspacePath})${modInfo}${tagInfo}${specInfo}\n- 执行方式：${modeLabel} · 模型：${created.modelDisplay} · 当前状态：${created.status}`
      );
    }

    case 'taskboard_update': {
      const updated = updateTask(db, { ...args, actor: 'agent' });
      const modText = updated.module ? `，模块：${updated.module}` : '';
      const tagText = updated.tags?.length ? `，标签：${updated.tags.join('/')}` : '';
      return textResult(
        `已更新任务 ${updated.id}（状态：${updated.status}，模型：${updated.modelDisplay}${modText}${tagText}，版本：v${updated.version}）。`
      );
    }

    case 'taskboard_auto_claim':
    case 'taskboard_claim': {
      const res = name === 'taskboard_auto_claim' ? claimAutoTask(db,args) : claimTask(db, args);
      const t = res.task;
      const wtInfo =
        res.mode === 'planning_only'
          ? '当前任务需先确认修改方案：请阅读相关源码与项目规范，调用 taskboard_submit_plan 提交精炼方案（涉及文件、核心实现思路、具体验证命令），暂勿直接改动代码文件。'
          : t.worktreeMap && t.worktreeMap.repos?.length > 0
            ? `已准备独立分支目录：请在 ${t.worktreeMap.rootWorktreeDir} 内完成文件修改与验证（分支：${t.branchName}）。`
            : `项目目录执行：${t.worktreeMap?.degradedReason || t.workspacePath}`;

      const contextSections = [`\n\n--- 任务详情：${t.title} ---`];
      if (res.automaticKind) {
        const limit = { verify:'只做验证或复验，不改变业务实现。',plan:'仅提交方案，等待确认。',develop:'按授权范围开发并实际测试。' };
        contextSections.push('本轮自动推进 · '+limit[res.automaticKind]+' 遇到需要用户决定或协调的事项，停止当前工作并调用 taskboard_flag_human。由插件继续安排其他任务。');
      }
      if (t.description && t.description.trim()) {
        contextSections.push(t.description.trim());
      }
      if (t.prompt && t.prompt.trim()) {
        contextSections.push(`【补充执行要求】\n${t.prompt.trim()}`);
      }
      if (t.planApproved && t.planMarkdown && t.planMarkdown.trim()) {
        contextSections.push(`【已确认修改方案】\n${t.planMarkdown.trim()}`);
      }
      const agent = getAgentPolicy(db, t.workspacePath);
      if (agent.agentCompletePolicy === 'auto_on_pass' && !t.acceptance.strict) {
        contextSections.push(t.acceptance.required.length ?
          '【自动验收】需要当前版本的必需门禁和逐项 itemEvidence。必需门禁 · ' + t.acceptance.required.join('、') :
          '【人工验收】当前任务没有适用的必需门禁，请说明验证结果与缺口并等待用户验收。');
      }
      if (t.acceptance.strict) {
        contextSections.push('【严格验收】必需门禁：' + t.acceptance.required.join('、') +
          '。提交报告时使用 itemEvidence 数组，每项提供 itemId、gateId 和独立 detail，checkAll 不能代替。');
      }
      for (const request of t.acceptance.requests || []) {
        if (request.state === 'ready' && request.answer)
          contextSections.push('已记录的决定 · ' + request.reason + '\n答复 · ' + request.answer);
      }
      if (t.acceptance.holds.length) contextSections.push('【阻塞】' + t.acceptance.holds.join('；'));
      if (Array.isArray(t.checklist) && t.checklist.length > 0) {
        contextSections.push(
          `【验收清单】\n` +
            t.checklist.map((c) => `${c.checked ? '[x]' : '[ ]'} ${c.id}: ${c.text}`).join('\n')
        );
      }
      const recentComments = Array.isArray(t.comments) ? t.comments.slice(-5) : [];
      if (recentComments.length > 0) {
        contextSections.push(
          `【近期留言 / 反馈】\n` +
            recentComments.map((c) => `- [${c.author}] ${c.body}`).join('\n')
        );
      }

      const specBlock = res.specPreview?.exists
        ? `\n\n--- 关联项目规范 (${res.specPreview.specPath}) ---\n${res.specPreview.content}`
        : '\n提示：当前项目根目录尚未检测到 AGENTS.md，请按现有代码风格实施。';
      const prefs = getPreferences(db);
      const projCfg = loadProjectConfig(
        t.workspacePath,
        t.worktreeMap?.rootWorktreeDir || ''
      );
      const effectiveUiPrompt = projCfg.uiVerification.prompt || prefs.uiVerificationPrompt || '';
      const uiVerifyHint = isUiTaggedTask(t.tags)
        ? `\n${buildUiVerificationGuidance(t.specPath || '', effectiveUiPrompt)}`
        : '';
      const gateHint =
        projCfg.qualityGates.length > 0
          ? `\n【项目质量门禁】提交执行报告时将自动执行 ${projCfg.qualityGates.length} 项机器门禁：${projCfg.qualityGates.map((g) => `${g.name} (\`${g.command}\`)`).join('、')}。`
          : '';
      return textResult(
        `已认领任务 ${t.id}（执行记录 ${res.executionId}，模型：${t.modelDisplay}）。\n${wtInfo}${contextSections.join('\n\n')}${gateHint}${uiVerifyHint}${specBlock}`
      );
    }

    case 'taskboard_submit_plan': {
      const task = submitPlan(db, args);
      const prefs = getAgentPolicy(db, task.workspacePath);
      const policyHint =
        prefs.agentCompletePolicy === 'ui_only'
          ? '请等待用户在 Taskboard 看板中确认方案。'
          : '若用户在对话中明确同意该方案，可调用 taskboard_approve_plan 代为确认并继续认领编码。';
      return textResult(`任务 ${task.id} 的修改方案已提交，当前进入待确认列（方案待确认）。${policyHint}`);
    }

    case 'taskboard_approve_plan': {
      const res = agentApprovePlan(db, args);
      return textResult(
        `已代为确认任务 ${res.task.id} 的修改方案（状态：${res.task.status}，确认依据：${res.confirmationNote}）。接下来可调用 taskboard_claim 认领并开始编码实现。`
      );
    }

    case 'taskboard_checklist': {
      const checklist = updateChecklist(db, args);
      const doneCnt = checklist.filter((d) => d.checked).length;
      return textResult(
        `验收清单已更新（已完成 ${doneCnt}/${checklist.length}）：\n` +
          checklist.map((d) => `${d.checked ? '[x]' : '[ ]'} ${d.id}: ${d.text}`).join('\n')
      );
    }

    case 'taskboard_submit_report': {
      const res = submitExecutionReport(db, args, { assetsDir: ASSETS_DIR });
      if (res.autoCompleted) {
        const mergedCnt = res.mergeOutcome?.mergedRepos?.length || 0;
        const mergeNote = mergedCnt > 0 ? `，并自动合并 ${mergedCnt} 个仓库分支` : '';
        return textResult(`任务 ${res.task.id} 执行报告已提交并一步完成验收（状态：done${mergeNote}）。`);
      }
      const prefs = getAgentPolicy(db, res.task.workspacePath);
      const nextNote = res.spawnedNextTaskId ? `（已自动创建下一轮待处理任务 ${res.spawnedNextTaskId}）` : '';
      const deferNote = res.autoCompleteDeferredReason
        ? `\n自动完结未执行（已保留在待确认列）：${res.autoCompleteDeferredReason}`
        : '';
      const gateSummary = res.qualityGates?.ran
        ? res.qualityGates.requiredPassed
          ? `\n- 机器质量门禁：必需项通过（${res.qualityGates.results.map((r) => `${r.name} ${(r.durationMs / 1000).toFixed(1)}s`).join(' · ')}）`
          : `\n- ⚠️ 机器质量门禁未通过：${res.qualityGates.results
              .filter((r) => !r.passed)
              .map((r) => `${r.name} (exit=${r.exitCode})`)
              .join('、')}，请修复后重新提交报告。`
        : '';
      const riskLabel =
        res.diffRisk?.level === 'high' ? '高风险' : res.diffRisk?.level === 'medium' ? '中风险' : '低风险';
      const riskLine = res.diffRisk
        ? `\n- Diff 风险评估：${riskLabel}（${res.diffRisk.filesCount} 文件，+${res.diffRisk.additions}/-${res.diffRisk.deletions}${res.diffRisk.findings.length ? `，${res.diffRisk.findings.length} 项代码红线提示` : ''}）`
        : '';
      let policyHint = '';
      if (res.task.status === 'review') {
        const isUi = isUiTaggedTask(res.task.tags || []);
        const blockers = [...res.task.acceptance.reasons, ...res.task.acceptance.holds];
        if (prefs.agentCompletePolicy === 'auto_on_pass') {
          blockers.push(...res.task.acceptance.automaticReasons);
          if (res.task.worktreeMap?.repos?.length && !prefs.allowAgentMergeWorktree) blockers.push('请在看板手动处理分支合并。');
        }
        if (blockers.length) {
          policyHint = '自动验收受阻 · ' + blockers.join('，');
        } else if (res.qualityGates?.ran && !res.qualityGates.requiredPassed) {
          policyHint = '因必需质量门禁未通过，已阻断自动完结，请修复报错并重新验证。';
        } else if (prefs.agentCompletePolicy === 'auto_on_pass') {
          policyHint = isUi
            ? '当前任务带有 UI 标签：请停留在「待确认」列等待用户看图/交互确认，用户确认后再调用 taskboard_complete。'
            : res.diffRisk?.level === 'high'
              ? '当前任务被评估为高风险：自动验收模式下请停留在「待确认」列等待人工确认。'
              : '当前策略为 auto_on_pass（非 UI 常规任务）：若验收清单已全绿且满足合并策略，可调用 taskboard_complete（或下次直接在 submit_report 传 autoComplete: true）完结。';
        } else if (prefs.agentCompletePolicy === 'chat_confirmed') {
          policyHint = '请等待用户验收；若用户在对话中明确确认通过，可调用 taskboard_complete 代为完结。';
        } else {
          policyHint = '请提示用户在 Taskboard 看板中确认验收。';
        }
      }
      const reviewBlock =
        res.autoReviewMode === 'same_session_subagent' && res.autoReviewPrompt
          ? `\n\n【自动代码复审已启用（当前会话内委派子代理，无需新开会话）】\n请先不要结束本轮回复，立即按以下指引调用 \`invoke_subagent\` 委派独立只读子代理 \`code-reviewer\` 完成复审，待复审结论返回后再一并向用户汇报：\n\n${res.autoReviewPrompt}`
          : res.autoReviewQueued
            ? '\n- 已自动排入独立 AI 代码复审会话。'
            : '';
      return textResult(
        `任务 ${res.task.id} 执行报告已提交，已移入待确认列${nextNote}。${deferNote}${gateSummary}${riskLine}${policyHint ? `\n${policyHint}` : ''}${reviewBlock}`
      );
    }

    case 'taskboard_submit_review': {
      const res = submitCodeReview(db, args);
      const verdictText =
        res.codeReview.verdict === 'approve'
          ? '通过'
          : res.codeReview.verdict === 'request_changes'
            ? '建议修改'
            : '补充意见';
      return textResult(
        `已提交任务 ${res.task.id} 的独立代码复审结论（${verdictText}，问题数：${res.codeReview.issues.length}）。`
      );
    }

    case 'taskboard_complete': {
      const res = agentCompleteTask(db, args, { assetsDir: ASSETS_DIR });
      const sourceLabel = res.completedSource === 'agent_auto' ? '自动验收' : 'Agent 代为确认';
      const extraParts = [];
      if (res.mergeOutcome?.mergedRepos?.length) {
        extraParts.push(`已合并 ${res.mergeOutcome.mergedRepos.length} 个仓库分支`);
      }
      if (res.specSyncOutcome?.updated) {
        extraParts.push('经验已写入 AGENTS.md');
      }
      const extraText = extraParts.length > 0 ? `\n- 附加处理：${extraParts.join('；')}` : '';
      return textResult(
        `任务 ${res.task.id} 已正式完成验收（来源：${sourceLabel}）。\n- 确认备注：${res.confirmationNote}${extraText}`
      );
    }

    case 'taskboard_flag_human': {
      const normalizedArgs = {
        ...args,
        ...(args.restoreAutoDetect ? { waitingForHuman: null } : {}),
      };
      const task = flagHumanOrComment(db, normalizedArgs);
      return textResult(
        `任务 ${task.id} 状态已更新（需人工协助=${Boolean(task.waitingHuman)}，留言数=${task.comments.length}）。`
      );
    }

    case 'taskboard_triage_get': {
      const detail = getExternalItemDetail(db, DATA_DIR, String(args.itemId || ''));
      return textResult(JSON.stringify(detail, null, 2));
    }

    case 'taskboard_triage_save_diagnosis': {
      const detail = saveExternalItemDiagnosis(db, DATA_DIR, args);
      return textResult(
        `已保存外部工单 #${detail.item.externalKey} 的 AI 根因分析结果（分类：${detail.item.diagnosis?.category || '-'}，置信度：${detail.item.diagnosis?.confidence ?? 0}%，风险：${detail.item.diagnosis?.riskLevel || 'medium'}）。`
      );
    }

    case 'taskboard_ui_action': {
      const p = { ...args, ...(args.payload && typeof args.payload === 'object' ? args.payload : {}) };
      switch (args.action) {
        case 'poll_digest':
          return textResult(JSON.stringify({ ...overviewDigest(db), uiVersion: getUiBuildVersion() }));
        case 'get_ui_html':
          return textResult(JSON.stringify({ html: assembleUiHtml(), uiVersion: getUiBuildVersion() }));
        case 'bootstrap': {
          const dig = overviewDigest(db);
          const prefs = getPreferences(db);
          const projects = await discoverProjectsAndSessionsAsync(db);
          const updateStatus = getCachedUpdateStatus(db, PLUGIN_ROOT);
          if (prefs.autoCheckUpdates !== false) {
            checkForPluginUpdate(db, PLUGIN_ROOT, { force: false }).catch(() => {});
          }
          const initialWs = p.workspacePath || (projects.length === 1 ? projects[0].path : '');
          return textResult(
            JSON.stringify({
              dataDir: DATA_DIR,
              backupsDir: BACKUPS_DIR,
              savedBackups: listSavedBackups(),
              digest: dig.digest,
              uiVersion: getUiBuildVersion(),
              projects,
              modelCatalog: getModelCatalog(db),
              tasks: listTasks(db, p),
              overviewTasks: listOverviewTasks(db, p),
              features: listFeatures(db, p),
              templates: listTemplates(db),
              tagCatalog: getTagCatalog(db),
              preferences: prefs,
              projectPreferences: getProjectPreferencesMap(db),
              defaultDispatchPrompts: DEFAULT_DISPATCH_PROMPT_TEMPLATES,
              dispatchPromptPlaceholders: DISPATCH_PROMPT_PLACEHOLDERS,
              updateStatus,
              runtimeHealth: getRuntimeHealth(db, DATA_DIR),
              projectConfigInfo: initialWs ? inspectProjectConfig(db, initialWs) : null,
              triageSummary: getTriageSummary(db),
            })
          );
        }
        case 'inventory':
          return textResult(JSON.stringify(projectInventory(db, p, true)));
        case 'create_inventory_task':
          return textResult(JSON.stringify(createInventoryTask(db, p)));
        case 'save_feature':
          return textResult(JSON.stringify(saveFeature(db, p, 'ui')));
        case 'snapshot': {
          const dig = overviewDigest(db);
          return textResult(
            JSON.stringify({
              digest: dig.digest,
              uiVersion: getUiBuildVersion(),
              projects: await discoverProjectsAndSessionsAsync(db),
              modelCatalog: getModelCatalog(db),
              tagCatalog: getTagCatalog(db),
              projectPreferences: getProjectPreferencesMap(db),
              tasks: listTasks(db, p),
              overviewTasks: listOverviewTasks(db, p),
              features: listFeatures(db, p),
              triageSummary: getTriageSummary(db),
            })
          );
        }
        case 'detail':
          return textResult(
            JSON.stringify({
              task: getTaskDetail(db, String(p.taskId)),
            })
          );
        case 'create_task':
          return textResult(JSON.stringify({ task: createTask(db, p) }));
        case 'update_task':
          return textResult(JSON.stringify({ task: updateTask(db, { ...p, actor: 'ui' }) }));
        case 'move_status':
          return textResult(JSON.stringify({ task: uiMoveTaskStatus(db, p) }));
        case 'delete_single_task':
          return textResult(JSON.stringify(uiDeleteOrArchiveTask(db, p)));
        case 'checklist_toggle':
          return textResult(
            JSON.stringify({
              checklist: updateChecklist(db, {
                taskId: String(p.taskId),
                action: p.checked ? 'check' : 'uncheck',
                itemId: String(p.itemId),
                evidence: p.evidence || '人工验收确认',
                actor: 'user',
              }),
            })
          );
        case 'checklist_add':
          return textResult(
            JSON.stringify({
              checklist: updateChecklist(db, {
                taskId: String(p.taskId),
                action: 'add',
                text: String(p.text || ''),
                actor: 'user',
              }),
            })
          );
        case 'checklist_remove':
          return textResult(
            JSON.stringify({
              checklist: updateChecklist(db, {
                taskId: String(p.taskId),
                action: 'remove',
                itemId: String(p.itemId),
                actor: 'user',
              }),
            })
          );
        case 'coordination_ready':
          return textResult(JSON.stringify({ task: flagHumanOrComment(db, {
            taskId: p.taskId, ifVersion: p.ifVersion, requestKey: p.requestKey, waitingForHuman: false,
            decisionText:p.decisionText, author:'user',
            comment:p.decisionText ? '已确认 · '+p.requestKey+' · '+p.decisionText : undefined,
          }) }));
        case 'add_comment':
          if (p.wakeAgent) {
            return textResult(
              JSON.stringify(
                uiRejectWithFeedback(db, {
                  taskId: p.taskId,
                  reason: p.body,
                  wakeAgent: true,
                  syncToDescription: Boolean(p.syncToDescription),
                  targetConversationId: p.targetConversationId || undefined,
                  skipQueue: Boolean(p.skipQueue),
                })
              )
            );
          }
          return textResult(
            JSON.stringify({
              task: flagHumanOrComment(db, {
                taskId: String(p.taskId),
                comment: String(p.body || ''),
                author: 'user',
              }),
            })
          );
        case 'approve_plan':
          return textResult(JSON.stringify(uiApprovePlan(db, p)));
        case 'complete_task':
          return textResult(JSON.stringify(uiCompleteTask(db, p, { assetsDir: ASSETS_DIR })));
        case 'reject_review':
          return textResult(JSON.stringify(uiRejectWithFeedback(db, p)));
        case 'auto_run_start':
          return textResult(JSON.stringify(startAutoRun(db,p)));
        case 'auto_run_stop':
          return textResult(JSON.stringify(stopAutoRun(db,p)));
        case 'dispatch_now': {
          const rawTargetId = String(p.targetConversationId || '').trim();
          const wantsProjectNew = rawTargetId === '__PROJECT_NEW__';
          const validConv = rawTargetId && !rawTargetId.startsWith('__') ? rawTargetId : null;
          if (wantsProjectNew && !p.skipQueue && hasConversationServiceEnv()) {
            const taskRow = db
              .prepare('SELECT id, title, workspace_path, model_name, model_tier, reasoning_effort FROM tasks WHERE id = ?')
              .get(String(p.taskId));
            const projectId = taskRow ? resolveOfficialProjectId(String(taskRow.workspace_path || '')) : '';
            if (taskRow && projectId) {
              const prep = enqueueTaskDispatch(
                db,
                String(p.taskId),
                'new_conversation',
                '__PROJECT_NEW__',
                p.customPrompt ? String(p.customPrompt) : '',
                p.extraContext ? String(p.extraContext) : '',
                { skipQueue: true }
              );
              const isReview = /code-reviewer|taskboard_submit_review|独立只读代码复审/.test(String(prep.dispatchPrompt || ''));
              const rawTitle = `${isReview ? '[复审]' : ''}[${taskRow.id}] ${String(taskRow.title || '').replace(/\s+/g, ' ').trim()}`;
              const convTitle = rawTitle.length > 80 ? `${rawTitle.slice(0, 77)}...` : rawTitle;
              const modelArg = resolveAgentApiModelArg(taskRow, getCachedCliModels(db));
              const created = await createProjectConversationViaApi({
                projectId,
                title: convTitle,
                model: modelArg,
                prompt: prep.dispatchPrompt,
              });
              // Record completed dispatch in dispatch_queue so triage/task UI accurately knows this task was dispatched.
              try {
                const now = Date.now();
                db.prepare(
                  `INSERT INTO dispatch_queue (action, task_id, workspace_path, target_conversation_id, prompt, status, created_at, updated_at)
                   VALUES ('new_conversation', ?, ?, ?, ?, 'done', ?, ?)`
                ).run(String(p.taskId), String(taskRow.workspace_path || ''), created.conversationId || '__PROJECT_NEW__', prep.dispatchPrompt, now, now);
              } catch {}
              return textResult(
                JSON.stringify({
                  queued: false,
                  createdInProject: true,
                  queueId: null,
                  action: 'new_project_conversation',
                  targetConversationId: created.conversationId || null,
                  dispatchPrompt: prep.dispatchPrompt,
                })
              );
            }
          }
          const enq = enqueueTaskDispatch(
            db,
            String(p.taskId),
            validConv ? 'send_message' : 'new_conversation',
            validConv || (wantsProjectNew ? '__PROJECT_NEW__' : null),
            p.customPrompt ? String(p.customPrompt) : '',
            p.extraContext ? String(p.extraContext) : '',
            { skipQueue: !validConv && Boolean(p.skipQueue) }
          );
          return textResult(
            JSON.stringify({
              queued: enq.queued,
              queueId: enq.queueId,
              action: enq.action,
              targetConversationId: enq.targetConversationId,
              dispatchPrompt: enq.dispatchPrompt,
            })
          );
        }
        case 'dispatch_code_review': {
          const rawTargetId = String(p.targetConversationId || '').trim();
          const wantsProjectNew = rawTargetId === '__PROJECT_NEW__';
          if (wantsProjectNew && !p.skipQueue && hasConversationServiceEnv()) {
            const taskRow = db
              .prepare('SELECT id, title, workspace_path, model_name, model_tier, reasoning_effort FROM tasks WHERE id = ?')
              .get(String(p.taskId));
            const projectId = taskRow ? resolveOfficialProjectId(String(taskRow.workspace_path || '')) : '';
            if (taskRow && projectId) {
              const prep = enqueueCodeReviewDispatch(db, String(p.taskId), {
                targetConversationId: '__PROJECT_NEW__',
                skipQueue: true,
              });
              const rawTitle = `[复审][${taskRow.id}] ${String(taskRow.title || '').replace(/\s+/g, ' ').trim()}`;
              const convTitle = rawTitle.length > 80 ? `${rawTitle.slice(0, 77)}...` : rawTitle;
              const created = await createProjectConversationViaApi({
                projectId,
                title: convTitle,
                prompt: prep.dispatchPrompt,
              });
              return textResult(
                JSON.stringify({
                  queued: false,
                  createdInProject: true,
                  queueId: null,
                  action: 'new_project_conversation',
                  targetConversationId: created.conversationId || null,
                  dispatchPrompt: prep.dispatchPrompt,
                })
              );
            }
          }
          const enq = enqueueCodeReviewDispatch(db, String(p.taskId), {
            targetConversationId: rawTargetId || undefined,
            skipQueue: Boolean(p.skipQueue),
          });
          return textResult(
            JSON.stringify({
              queued: enq.queued,
              queueId: enq.queueId,
              action: enq.action,
              targetConversationId: enq.targetConversationId,
              dispatchPrompt: enq.dispatchPrompt,
            })
          );
        }
        case 'batch_op':
          return textResult(JSON.stringify(uiBatchOperate(db, p, { assetsDir: ASSETS_DIR })));
        case 'complete_module_review':
          return textResult(JSON.stringify(uiCompleteModuleReviewTasks(db, p, { assetsDir: ASSETS_DIR })));
        case 'read_diff':
          return textResult(JSON.stringify(readTaskDiff(db, p, { assetsDir: ASSETS_DIR })));
        case 'read_artifacts':
          return textResult(JSON.stringify(readReportArtifactsPreview(db, p, { assetsDir: ASSETS_DIR })));
        case 'read_spec':
          return textResult(JSON.stringify(readWorkspaceSpec(p)));
        case 'init_agents_md':
          return textResult(JSON.stringify(initWorkspaceAgentsSpec(db, p)));
        case 'append_spec_lesson':
          return textResult(JSON.stringify(appendWorkspaceSpecLesson(p)));
        case 'pin_workspace':
          return textResult(JSON.stringify({ projects: pinWorkspace(db, String(p.workspacePath || '')) }));
        case 'save_preferences':
          return textResult(JSON.stringify({ preferences: savePreferences(db, p.preferences || p) }));
        case 'save_project_preferences':
          return textResult(
            JSON.stringify({
              projectPreferences: saveProjectPreferences(
                db,
                String(p.workspacePath || ''),
                p.patch && typeof p.patch === 'object' ? p.patch : p
              ),
            })
          );
        case 'reset_project_preferences':
          return textResult(
            JSON.stringify({
              projectPreferences: resetProjectPreferences(db, String(p.workspacePath || '')),
            })
          );
        case 'save_template':
          return textResult(JSON.stringify({ templates: saveTemplate(db, p) }));
        case 'delete_template':
          return textResult(JSON.stringify({ templates: deleteTemplate(db, String(p.templateId)) }));
        case 'reset_template':
          return textResult(JSON.stringify({ templates: resetTemplate(db, p.templateId ? String(p.templateId) : '') }));
        case 'upsert_tag':
          return textResult(
            JSON.stringify({
              tagCatalog: upsertTagDefinition(db, p),
              tasks: listTasks(db, {}),
              overviewTasks: listOverviewTasks(db),
              templates: listTemplates(db),
            })
          );
        case 'delete_tag':
          return textResult(
            JSON.stringify({
              tagCatalog: deleteTagDefinition(db, p),
              tasks: listTasks(db, {}),
              overviewTasks: listOverviewTasks(db),
              templates: listTemplates(db),
            })
          );
        case 'reset_tags':
          return textResult(JSON.stringify({ tagCatalog: resetTagCatalog(db) }));
        case 'export_backup': {
          const backup = exportFullBackup(db, { dataDir: DATA_DIR });
          const saved = saveBackupToDisk(backup);
          return textResult(
            JSON.stringify({
              backup,
              ...saved,
              savedBackups: listSavedBackups(),
            })
          );
        }
        case 'import_backup': {
          let backupPayload = p.backup;
          if ((!backupPayload || typeof backupPayload !== 'object') && p.filePath) {
            const fullPath = resolveBackupFilePath(p.filePath);
            try {
              backupPayload = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
            } catch {
              throw new BoardError('INVALID_BACKUP', `备份文件不是合法的 JSON：${path.basename(fullPath)}`);
            }
          }
          return textResult(JSON.stringify(importFullBackup(db, backupPayload, { previewOnly: Boolean(p.previewOnly) })));
        }
        case 'list_backups':
          return textResult(JSON.stringify({ backupsDir: BACKUPS_DIR, savedBackups: listSavedBackups() }));
        case 'reveal_backup':
          return textResult(JSON.stringify(await revealBackupPath(p.filePath || '')));
        case 'scan_health':
          return textResult(JSON.stringify(scanWorktreeHealth(db, Boolean(p.cleanUnused))));
        case 'check_update': {
          const updateStatus = await checkForPluginUpdate(db, PLUGIN_ROOT, { force: p.force !== false });
          return textResult(JSON.stringify({ updateStatus }));
        }
        case 'apply_update': {
          const res = await applyPluginUpdate(db, PLUGIN_ROOT, {
            remote: p.remote,
            branch: p.branch,
          });
          return textResult(JSON.stringify(res));
        }
        case 'get_project_config':
          return textResult(JSON.stringify({ projectConfigInfo: inspectProjectConfig(db, p.workspacePath) }));
        case 'save_project_config':
          return textResult(JSON.stringify({ projectConfigInfo: saveProjectConfig(db, p) }));
        case 'get_runtime_health':
          return textResult(JSON.stringify({ runtimeHealth: getRuntimeHealth(db, DATA_DIR) }));
        case 'connectors_list':
          return textResult(
            JSON.stringify(listConnectorsAndConnections(db, DATA_DIR, { workspacePath: p.workspacePath }))
          );
        case 'connector_save': {
          const connection = saveConnection(db, DATA_DIR, p);
          return textResult(
            JSON.stringify({
              connection,
              ...listConnectorsAndConnections(db, DATA_DIR, { workspacePath: p.filterWorkspacePath || '' }),
              triageSummary: getTriageSummary(db),
            })
          );
        }
        case 'connector_delete': {
          const res = deleteConnection(db, p.connectionId || p.id);
          return textResult(
            JSON.stringify({
              ...res,
              ...listConnectorsAndConnections(db, DATA_DIR, { workspacePath: p.filterWorkspacePath || '' }),
              triageSummary: getTriageSummary(db),
            })
          );
        }
        case 'connector_test':
          return textResult(JSON.stringify(await testConnectorConnection(db, DATA_DIR, p)));
        case 'connector_remote_projects':
          return textResult(JSON.stringify(await listConnectorRemoteProjects(db, DATA_DIR, p)));
        case 'connector_status_map':
          return textResult(JSON.stringify(await getConnectorStatusMap(db, DATA_DIR, p)));
        case 'connector_sync': {
          const syncRes = await syncConnection(db, DATA_DIR, String(p.connectionId), { full: Boolean(p.full) });
          return textResult(
            JSON.stringify({
              sync: syncRes,
              triageSummary: getTriageSummary(db),
            })
          );
        }
        case 'triage_list':
          return textResult(
            JSON.stringify({
              ...listExternalItems(db, p),
              ...listConnectorsAndConnections(db, DATA_DIR, { workspacePath: p.workspacePath }),
              triageSummary: getTriageSummary(db),
            })
          );
        case 'triage_detail': {
          const detail = p.hydrate !== false
            ? await hydrateExternalItem(db, DATA_DIR, String(p.itemId), { force: Boolean(p.force) })
            : getExternalItemDetail(db, DATA_DIR, String(p.itemId));
          return textResult(JSON.stringify(detail));
        }
        case 'triage_read_attachment':
          return textResult(
            JSON.stringify({ attachment: readExternalAttachmentDataUrl(db, DATA_DIR, String(p.attachmentId)) })
          );
        case 'triage_update_item':
          return textResult(
            JSON.stringify({
              ...updateExternalItemLocal(db, DATA_DIR, String(p.itemId), p),
              triageSummary: getTriageSummary(db),
            })
          );
        case 'triage_diagnose':
          return textResult(
            JSON.stringify({
              ...prepareTriageDiagnoseDispatch(db, DATA_DIR, p),
              triageSummary: getTriageSummary(db),
            })
          );
        case 'triage_dispatch_prompt':
          return textResult(JSON.stringify(await dispatchStandalonePrompt(db, p)));
        case 'triage_promote': {
          const res = promoteExternalItemsToTask(db, DATA_DIR, p, {
            createTaskFn: createTask,
            enqueueTaskDispatchFn: enqueueTaskDispatch,
          });
          return textResult(
            JSON.stringify({
              ...res,
              tasks: listTasks(db, {}),
              overviewTasks: listOverviewTasks(db, {}),
              triageSummary: getTriageSummary(db),
            })
          );
        }
        case 'triage_writeback': {
          const wb = await writebackExternalItems(db, DATA_DIR, p);
          return textResult(
            JSON.stringify({
              ...wb,
              triageSummary: getTriageSummary(db),
            })
          );
        }
        default:
          throw new BoardError('UNKNOWN_UI_ACTION', `未知的界面操作：${args.action}`);
      }
    }

    default:
      throw new BoardError('UNKNOWN_TOOL', `未知的工具名称：${name}`);
  }
}

async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null;

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            extensions: {
              'io.modelcontextprotocol/ui': {
                mimeTypes: ['text/html;profile=mcp-app'],
              },
            },
          },
          serverInfo: {
            name: 'taskboard',
            version: '0.29.1',
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: TOOL_DEFINITIONS },
      };
    }

    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(String(params?.name || ''), params?.arguments || {});
        return { jsonrpc: '2.0', id, result };
      } catch (toolErr) {
        const code = toolErr instanceof BoardError ? `[${toolErr.code}] ` : '';
        const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `${code}${errMsg}` }],
          },
        };
      }
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: UI_RESOURCE_URI,
              name: 'Taskboard',
              description: 'Spec-anchored native task board for Antigravity App',
              mimeType: 'text/html;profile=mcp-app',
            },
          ],
        },
      };
    }

    if (method === 'resources/read') {
      const uri = String(params?.uri || '');
      if (uri !== UI_RESOURCE_URI) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }
      const html = assembleUiHtml();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: UI_RESOURCE_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: {
                ui: {
                  csp: {
                    connectDomains: [],
                    resourceDomains: [],
                  },
                },
              },
            },
          ],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  function send(responseObj) {
    const json = JSON.stringify(responseObj);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length > 0) {
      const headerMatch = buffer
        .toString('utf8', 0, Math.min(buffer.length, 64))
        .match(/^Content-Length:\s*(\d+)\r\n/i);
      if (headerMatch) {
        useContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const bodyLen = Number(headerMatch[1]);
        const totalLen = headerEnd + 4 + bodyLen;
        if (buffer.length < totalLen) break;

        const bodyStr = buffer.toString('utf8', headerEnd + 4, totalLen);
        buffer = buffer.subarray(totalLen);
        Promise.resolve(handleJsonRpc(JSON.parse(bodyStr)))
          .then((reply) => {
            if (reply) send(reply);
          })
          .catch(() => {});
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = buffer.toString('utf8', 0, nlIdx).trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        Promise.resolve(handleJsonRpc(JSON.parse(line)))
          .then((reply) => {
            if (reply) send(reply);
          })
          .catch(() => {});
      }
    }
  });

  process.on('SIGINT', () => {
    db.close();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    db.close();
    process.exit(0);
  });
}

if (isDirectEntry) {
  startStdioServer();
}
