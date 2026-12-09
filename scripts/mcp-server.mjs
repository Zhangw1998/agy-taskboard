#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoardError, openBoardDb, resolveDataDir } from './lib/db.mjs';
import {
  agentApprovePlan,
  agentCompleteTask,
  appendWorkspaceSpecLesson,
  buildUiVerificationGuidance,
  claimTask,
  createTask,
  deleteTagDefinition,
  deleteTemplate,
  enqueueTaskDispatch,
  exportFullBackup,
  flagHumanOrComment,
  getBoardDigest,
  getModelCatalog,
  getPreferences,
  getTagCatalog,
  getTaskDetail,
  importFullBackup,
  initWorkspaceAgentsSpec,
  isUiTaggedTask,
  listTasks,
  listTemplates,
  pinWorkspace,
  readReportArtifactsPreview,
  readTaskDiff,
  readWorkspaceSpec,
  resetTagCatalog,
  savePreferences,
  saveTemplate,
  scanWorktreeHealth,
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
import { discoverProjectsAndSessions } from './lib/workspace-discovery.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

const DATA_DIR = resolveDataDir({ explicitDir: parseCliDataDir(), persistPointer: true });
const MD_EXTENSIONS_DIR = path.join(DATA_DIR, 'md-extensions');
const { db, assetsDir: ASSETS_DIR } = openBoardDb(DATA_DIR);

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

export function assembleUiHtml() {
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
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            '任务领域/层级标签（建议 1-3 个，最多 6 个，如 ["UI", "业务逻辑"] / ["数据/接口"] / ["架构/工程"] / ["测试/验收"] / ["SDK/平台"] / ["文档/规范"] / ["缺陷修复"]），帮助一眼分辨实现的是哪部分逻辑',
        },
        templateId: {
          type: 'string',
          description: '可选模板 ID（tpl-feature-slow / tpl-bugfix-fast / tpl-refactor-safe / tpl-ui-polish / tpl-issue-triage / tpl-spec-init）',
        },
        specPath: {
          type: 'string',
          description: '可选关联的项目规范或 Spec 文档相对路径（如 AGENTS.md 或 docs/specs/auth.md）',
        },
        description: { type: 'string' },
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
        branchName: { type: 'string', description: '可选自定义 Git 分支名' },
        checklist: { type: 'array', items: { type: 'string' }, description: '验收清单（最多 30 项）' },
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
      '在设置允许的策略（chat_confirmed / auto_on_pass）下，由 Agent 代为批准处于待确认（review）列且方案未确认的修改方案并移入待处理（pending），以便继续认领编码。chat_confirmed 模式下必须提供用户在对话中的明确同意依据（confirmationNote）。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        confirmationNote: {
          type: 'string',
          description: '用户在对话中同意该修改方案的明确依据（chat_confirmed 策略必填）',
        },
        feedback: { type: 'string', description: '可选：用户补充的方案调整备注' },
        conversationId: { type: 'string' },
        ifVersion: { type: 'integer' },
      },
    },
  },
  {
    name: 'taskboard_checklist',
    description: '管理任务验收清单：add 新增检查项、check 勾选完成（需填写验证结果说明）、uncheck 取消勾选、remove 删除检查项。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'action'],
      properties: {
        taskId: { type: 'string' },
        action: { type: 'string', enum: ['add', 'check', 'uncheck', 'remove'] },
        itemId: { type: 'string', description: 'check / uncheck / remove 必填的目标检查项 ID' },
        text: { type: 'string', description: 'add 必填的新检查项内容' },
        evidence: { type: 'string', description: 'check 必填的测试或验证结果说明' },
      },
    },
  },
  {
    name: 'taskboard_submit_report',
    description:
      '提交结构化执行报告（改动摘要与调用链、涉及文件、验证结果、剩余风险、可沉淀到 AGENTS.md 的经验总结），将任务移入待确认（review）列。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'summary', 'verification'],
      properties: {
        taskId: { type: 'string' },
        conversationId: { type: 'string' },
        summary: { type: 'string', description: '改动摘要、调用链与设计取舍说明' },
        files: { type: 'array', items: { type: 'string' } },
        verification: {
          type: 'string',
          description: '已执行的检查、测试或 UI 验证结果（支持 Markdown 表格汇总指标与通过率）',
        },
        artifacts: {
          type: 'array',
          items: { type: 'string' },
          description:
            '验证产物与截图路径列表（支持 "说明文字::文件路径"、纯路径或 { label, path, category: "diff" | "screenshot" }）；图片会自动持久化归档并在看板「报告与 Diff」画廊分组预览',
        },
        risks: { type: 'string' },
        lessonsLearned: {
          type: 'string',
          description: '可选：本次修复或开发提炼出的防踩坑经验/架构约定，用户验收时可一键写入 AGENTS.md',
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
    name: 'taskboard_flag_human',
    description: '标记或解除需人工协助状态，或追加任务留言（请勿填入密钥或密码）。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        waitingForHuman: { type: 'boolean', description: 'true 等待用户协助；false 解除等待' },
        restoreAutoDetect: { type: 'boolean', description: 'true 恢复默认状态' },
        waitingReason: { type: 'string' },
        comment: { type: 'string' },
        conversationId: { type: 'string' },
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
            'snapshot',
            'detail',
            'create_task',
            'update_task',
            'move_status',
            'delete_single_task',
            'checklist_toggle',
            'checklist_add',
            'checklist_remove',
            'add_comment',
            'approve_plan',
            'complete_task',
            'reject_review',
            'dispatch_now',
            'batch_op',
            'read_diff',
            'read_spec',
            'init_agents_md',
            'append_spec_lesson',
            'pin_workspace',
            'save_preferences',
            'save_template',
            'delete_template',
            'export_backup',
            'import_backup',
            'scan_health',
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

export function handleToolCall(name, args = {}) {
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

    case 'taskboard_claim': {
      const res = claimTask(db, args);
      const wtInfo =
        res.mode === 'planning_only'
          ? '当前任务需先确认修改方案：请先阅读代码与项目规范，调用 taskboard_submit_plan 提交结构化方案（目标、非目标、涉及文件、核心思路、分步验证），暂勿直接改动代码文件。'
          : res.task.worktreeMap && res.task.worktreeMap.repos?.length > 0
            ? `已准备独立分支目录：请在 ${res.task.worktreeMap.rootWorktreeDir} 内完成文件修改与验证（分支：${res.task.branchName}）。`
            : `项目目录执行：${res.task.worktreeMap?.degradedReason || res.task.workspacePath}`;
      const specBlock = res.specPreview?.exists
        ? `\n\n--- 关联项目规范 (${res.specPreview.specPath}) ---\n${res.specPreview.content}`
        : '\n提示：当前项目根目录尚未检测到 AGENTS.md，建议按现有代码风格实施，并在报告中总结可沉淀的约定。';
      const prefs = getPreferences(db);
      const uiVerifyHint = isUiTaggedTask(res.task.tags)
        ? `\n${buildUiVerificationGuidance(res.task.specPath || '', prefs.uiVerificationPrompt || '')}`
        : '';
      return textResult(
        `已认领任务 ${res.task.id}（执行记录 ${res.executionId}，模型：${res.task.modelDisplay}）。\n${wtInfo}${uiVerifyHint}${specBlock}`
      );
    }

    case 'taskboard_submit_plan': {
      const task = submitPlan(db, args);
      const prefs = getPreferences(db);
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
      const prefs = getPreferences(db);
      const nextNote = res.spawnedNextTaskId ? `（已自动创建下一轮待处理任务 ${res.spawnedNextTaskId}）` : '';
      let policyHint = '';
      if (res.task.status === 'review') {
        const isUi = isUiTaggedTask(res.task.tags || []);
        if (prefs.agentCompletePolicy === 'auto_on_pass') {
          policyHint = isUi
            ? '当前任务带有 UI 标签：自动验收模式下请停留在「待确认」列等待用户看图/交互确认，用户确认后再调用 taskboard_complete。'
            : '当前策略为自动验收 (auto_on_pass) 且为非 UI 任务：若验收清单已全部勾选且满足 Worktree 策略，请直接调用 taskboard_complete 自动合并并完结，避免堆积在待确认列。';
        } else if (prefs.agentCompletePolicy === 'chat_confirmed') {
          policyHint = '请等待用户验收；若用户在对话中明确确认通过，可调用 taskboard_complete 代为完结。';
        } else {
          policyHint = '请提示用户在 Taskboard 看板中确认验收。';
        }
      }
      return textResult(
        `任务 ${res.task.id} 执行报告已提交，已移入待确认列${nextNote}。${policyHint ? `\n${policyHint}` : ''}`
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

    case 'taskboard_ui_action': {
      const p = { ...args, ...(args.payload && typeof args.payload === 'object' ? args.payload : {}) };
      switch (args.action) {
        case 'poll_digest':
          return textResult(JSON.stringify(getBoardDigest(db)));
        case 'bootstrap': {
          const dig = getBoardDigest(db);
          return textResult(
            JSON.stringify({
              dataDir: DATA_DIR,
              digest: dig.digest,
              projects: discoverProjectsAndSessions(db),
              modelCatalog: getModelCatalog(db),
              tasks: listTasks(db, p),
              templates: listTemplates(db),
              tagCatalog: getTagCatalog(db),
              preferences: getPreferences(db),
            })
          );
        }
        case 'snapshot': {
          const dig = getBoardDigest(db);
          return textResult(
            JSON.stringify({
              digest: dig.digest,
              projects: discoverProjectsAndSessions(db),
              modelCatalog: getModelCatalog(db),
              tagCatalog: getTagCatalog(db),
              tasks: listTasks(db, p),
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
        case 'add_comment':
          if (p.wakeAgent) {
            return textResult(
              JSON.stringify(
                uiRejectWithFeedback(db, {
                  taskId: p.taskId,
                  reason: p.body,
                  wakeAgent: true,
                  syncToDescription: Boolean(p.syncToDescription),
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
        case 'dispatch_now': {
          const enq = enqueueTaskDispatch(
            db,
            String(p.taskId),
            p.targetConversationId ? 'send_message' : 'new_conversation',
            p.targetConversationId || null
          );
          return textResult(
            JSON.stringify({
              queued: true,
              queueId: enq.queueId,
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
        case 'save_template':
          return textResult(JSON.stringify({ templates: saveTemplate(db, p) }));
        case 'delete_template':
          return textResult(JSON.stringify({ templates: deleteTemplate(db, String(p.templateId)) }));
        case 'upsert_tag':
          return textResult(
            JSON.stringify({
              tagCatalog: upsertTagDefinition(db, p),
              tasks: listTasks(db, {}),
              templates: listTemplates(db),
            })
          );
        case 'delete_tag':
          return textResult(
            JSON.stringify({
              tagCatalog: deleteTagDefinition(db, p),
              tasks: listTasks(db, {}),
              templates: listTemplates(db),
            })
          );
        case 'reset_tags':
          return textResult(JSON.stringify({ tagCatalog: resetTagCatalog(db) }));
        case 'export_backup':
          return textResult(JSON.stringify({ backup: exportFullBackup(db) }));
        case 'import_backup':
          return textResult(JSON.stringify(importFullBackup(db, p.backup, { previewOnly: Boolean(p.previewOnly) })));
        case 'scan_health':
          return textResult(JSON.stringify(scanWorktreeHealth(db, Boolean(p.cleanUnused))));
        default:
          throw new BoardError('UNKNOWN_UI_ACTION', `未知的界面操作：${args.action}`);
      }
    }

    default:
      throw new BoardError('UNKNOWN_TOOL', `未知的工具名称：${name}`);
  }
}

function handleJsonRpc(msg) {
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
            version: '0.9.1',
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
        const result = handleToolCall(String(params?.name || ''), params?.arguments || {});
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
        const reply = handleJsonRpc(JSON.parse(bodyStr));
        if (reply) send(reply);
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = buffer.toString('utf8', 0, nlIdx).trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        const reply = handleJsonRpc(JSON.parse(line));
        if (reply) send(reply);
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

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();

if (isDirectEntry) {
  startStdioServer();
}
