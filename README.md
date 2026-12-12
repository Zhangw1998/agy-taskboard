# Taskboard

面向 **Antigravity** 的 Spec 驱动多项目任务看板插件（原生 MCP App + Hooks + Sidecar + Git Worktree 隔离）。

## 核心特性

- **Spec 驱动双轨研发闭环**：支持 `fast`（直接执行）与 `slow`（先输出五要素方案确认再编码）双轨模式；自动发现并关联项目 `AGENTS.md` / `docs/specs/*.md`，验收时可将沉淀经验（`lessonsLearned`）一键回写 `AGENTS.md`。
- **总览仪表盘 + 精简 4 列看板与列表视图**：内置「总览 / 看板 / 列表」三视图与 4 列状态机（`pending` 待处理 / `in_progress` 进行中 / `review` 待确认 / `done` 已完成，自动兼容旧状态别名）；总览页支持 KPI 汇总、按功能模块（`module`）聚合分段完成度、按模块一键批量验收与标签分布；支持项目/模块递增编号（如 `APP-1`、`APP-AUTH-1`）、多维度排序与对话侧实时静默刷新。
- **内置 `markdown-it` 渲染与外部 Markdown 扩展**：离线内嵌 `markdown-it` 引擎渲染需求、方案、Spec 与执行报告（支持任务列表、表格、Diff 语法高亮），并在数据目录提供 `md-extensions/` 与 `window.TaskboardMarkdown` 扩展钩子。
- **动态模型发现与思考强度联动**：运行时通过 `agy models` 与会话历史自动发现当前环境可用模型，并按模型动态适配思考强度（`auto` / `low` / `medium` / `high` / `xhigh` / `max`）；未指定时自动跟随当前会话。
- **Git Worktree 隔离、持久化 Diff 归档与文件折叠审阅**：每个任务可在独立 `.worktrees/<taskId>` 分支目录并行开发，配合 `PreToolUse` 目录保护与 `Stop` 提交提醒；提交报告与合并分支时自动持久化归档 `.patch` 快照，即使分支清理后仍可通过摘要优先的文件折叠面板回看完整代码 Diff。
- **受控的 Agent 验收、机器质量门禁与独立 AI 代码复审**：
  - 支持项目级 `.taskboard.json` 配置 `qualityGates`，提交报告时由插件后端在 Worktree 内真实执行检查命令并记录退出码与耗时，必需门禁失败将阻断自动完结；
  - 自动对 Diff 做毫秒级静态红线扫描与风险分级（低 / 中 / 高风险），并在卡片表面与「报告与 Diff」页置顶展示；
  - 内置独立只读 `code-reviewer` 子代理与 `taskboard_submit_review` 工具，支持一键（或提交报告后自动）发起全新上下文代码复审；退回修改时支持一键将质量/架构意见沉淀写入项目 `AGENTS.md`。
- **GitHub 一键安装与插件内置自动更新**：通过 `install.sh` 一行命令从 GitHub 安装为可快进升级的插件目录，看板内置 24 小时后台静默检查更新与一键安全更新（自动保留本地数据库与 `rules/AGENTS.local.md`）。
- **UI 验证截图与视觉 Diff 画廊**：带 `UI` 标签的任务自动归档验证截图与视觉对比图，在详情页「报告与 Diff」标签按「视觉对比 / Diff」与「界面截图 / 预览」分组预览并支持灯箱放大。

## 环境要求

- **Antigravity**（支持插件系统与 MCP App UI）
- **Node.js** `>= 22`（优先使用内置 `node:sqlite`，缺失时自动回退至本机 `sqlite3` CLI）
- **Git**（可选；非 Git 仓库或无初始提交的目录会自动降级为项目原目录直连模式）

## 安装与自动更新

### 方式 1：GitHub 一行命令安装（推荐，天然支持一键更新）

```bash
curl -fsSL https://raw.githubusercontent.com/Zhangw1998/agy-taskboard/main/install.sh | bash
```

安装完成后，看板会自动在后台每 24 小时检查一次 GitHub 新版本；也可在「设置 → 备份、更新与目录维护」中点击 **检查更新 / 立即更新**（更新过程严格保留本地任务数据库与 `rules/AGENTS.local.md`）。

### 方式 2：手动克隆安装

```bash
git clone https://github.com/Zhangw1998/agy-taskboard.git
agy plugin install ./agy-taskboard
```

安装完成后，在 Antigravity 对话中即可使用：

- 直接说「打开 Taskboard」查看可视化看板面板
- `/task <需求描述>`：创建或拆分任务卡片并自动打标、绑定规范
- `/spec`：梳理项目结构生成/更新 `AGENTS.md`，或将 Spec 文档拆解为带前置依赖的任务序列
- `/triage-and-plan`：对 `backlog` 缺陷任务做只读根因定位与验收项补充

## 项目级配置（`.taskboard.json`）与个性化定制

插件默认保持框架无关与项目通用，如需为特定项目配置机器质量门禁或自定义 UI 对比方案，只需在**该项目根目录**放置可选的 `.taskboard.json`（可随代码提交给团队共享）：

```json
{
  "defaultIsolation": "worktree",
  "defaultTrack": "fast",
  "qualityGates": [
    { "id": "lint", "name": "Lint", "command": "npm run lint", "timeoutSec": 120, "required": true },
    { "id": "test", "name": "Unit Tests", "command": "npm test", "timeoutSec": 180, "required": true }
  ],
  "uiVerification": {
    "prompt": "运行项目 UI 回归命令，并将对比图与页面截图按 \"说明::路径\" 写入 artifacts。",
    "artifactGroups": [
      { "key": "heatmap", "icon": "🔍", "title": "视觉对比 / Diff" },
      { "key": "device", "icon": "🖼️", "title": "界面截图 / 预览" }
    ]
  },
  "diffRisk": {
    "maxFiles": 12,
    "maxChangedLines": 500,
    "highRiskPaths": ["migrations/", "auth/", "schema", "package.json"]
  }
}
```

此外还支持两种全局定制方式：
1. **看板设置页配置**：在「设置 → Spec 与模型规则」中填写全局 **UI 任务附加验收指令**，或开启「提交报告后自动派发 AI 独立复审」。
2. **本地规则覆盖**：在插件目录创建 `rules/AGENTS.local.md`（已加入 `.gitignore`，不会污染开源仓库）补充个人专属约束。

## 主要 MCP 工具

| 工具名 | 作用 |
| :--- | :--- |
| `taskboard_open` | 打开 Taskboard 看板面板并返回状态汇总 |
| `taskboard_list` / `taskboard_get` | 查询任务列表与单卡完整详情 |
| `taskboard_create` / `taskboard_update` | 创建与更新任务（禁止通过 `update` 绕过验收直接改 `done`） |
| `taskboard_claim` | 认领任务、加载规范上下文并按需准备 Git Worktree |
| `taskboard_submit_plan` / `taskboard_approve_plan` | 提交结构化修改方案 / 按策略代为批准方案 |
| `taskboard_checklist` | 管理与勾选验收清单（Agent 勾选必填验证证据） |
| `taskboard_submit_report` | 提交执行报告、自动执行 `.taskboard.json` 质量门禁与 Diff 红线扫描、归档截图并进入待确认 |
| `taskboard_submit_review` | 由独立只读 `code-reviewer` 子代理提交结构化代码复审结论与问题列表 |
| `taskboard_complete` | 按策略校验报告、机器质量门禁与 100% 清单后正式完结并可选合并分支/写入 `AGENTS.md` |
| `taskboard_flag_human` | 标记或解除「需人工协助」并记录留言 |

## 目录结构

```text
taskboard/
├── plugin.json              # 插件清单与元信息
├── mcp_config.json          # MCP Server 启动配置
├── hooks.json               # SessionStart / PreToolUse / Stop 生命周期钩子
├── rules/AGENTS.md          # 通用 Spec 驱动协作规则
├── agents/                  # 内置 planner / worker 子代理定义
├── skills/                  # /task /spec /triage-and-plan 技能
├── sidecars/dispatcher/     # 后台调度 Sidecar 配置
└── scripts/
    ├── mcp-server.mjs       # MCP 服务与 UI Action 桥接
    ├── hook-guard.mjs       # 方案门禁、Worktree 护栏与提交提醒
    ├── sidecar-dispatcher.mjs
    ├── lib/                 # SQLite、状态机、Worktree、动态模型发现、Spec 解析
    └── ui/app.html          # 单文件原生看板 MCP App UI
```

## License

[Apache-2.0](./LICENSE)
