/**
 * Built-in short-line dispatch prompt templates & lightweight renderer.
 * Shared cleanly across state-machine, connectors, and UI bootstrap.
 */

export const DEFAULT_DISPATCH_PROMPT_TEMPLATES = {
  fast:
    '任务：{{taskId}} · {{title}}\n' +
    '项目：{{workspacePath}}{{specLine}}{{extraLine}}\n\n' +
    '请按以下步骤完成：\n' +
    '1. 认领任务并读取需求与验收清单：\n' +
    '   `{{claimCall}}`\n' +
    '2. 定位根因并修改代码\n' +
    '   - 如启用 Worktree，所有改动和测试都在 Worktree 内完成\n' +
    '3. 运行测试与检查，确认通过\n' +
    '4. 调用 `taskboard_submit_report` 提交结果\n' +
    '   - {{submitHint}}{{uiBlock}}',
  plan:
    '任务：{{taskId}} · {{title}}\n' +
    '项目：{{workspacePath}}{{specLine}}{{extraLine}}\n' +
    '阶段：仅输出方案（暂不改源码）\n\n' +
    '请按以下步骤完成：\n' +
    '1. 认领任务并读取需求与规范：\n' +
    '   `{{claimCall}}`\n' +
    '2. 只读调研源码与调用链，不要修改业务源码\n' +
    '3. 调用 `taskboard_submit_plan` 提交方案\n' +
    '   - 写清涉及文件、核心思路与验证命令\n' +
    '   - 等待人工确认后再开始编码',
  subagent:
    '任务：{{taskId}} · {{title}}\n' +
    '项目：{{workspacePath}}{{specLine}}{{extraLine}}\n' +
    '执行：调用 `invoke_subagent` 委派 `{{subagentName}}` 隔离处理\n\n' +
    '请让子代理按以下步骤完成：\n' +
    '1. 认领任务并读取需求与验收清单：\n' +
    '   `{{claimCall}}`\n' +
    '2. 定位根因并修改代码\n' +
    '   - 如启用 Worktree，所有改动和测试都在 Worktree 内完成\n' +
    '3. 运行测试与检查，确认通过\n' +
    '4. 调用 `taskboard_submit_report` 提交结果\n' +
    '   - {{submitHint}}{{uiBlock}}',
  triage:
    '项目：{{workspacePath}}\n' +
    '目标：只读分析以下 {{itemCount}} 条外部工单\n' +
    '限制：不改业务源码，不改动远端工单平台\n\n' +
    '{{itemList}}{{extraInstruction}}\n\n' +
    '请按以下步骤完成：\n' +
    '1. 逐条调用 `taskboard_triage_get(itemId)`\n' +
    '   - 读取完整描述、评论与本地截图（可用 `read_file` 查看）\n' +
    '2. 只读排查源码，定位根因与真实相对路径（禁止编造路径）\n' +
    '3. 逐条调用 `taskboard_triage_save_diagnosis` 保存结构化诊断\n' +
    '   - 写清分类、置信度、疑似文件、修复步骤与验证方式\n' +
    '4. 最后简要汇总根因、风险级别与建议处理顺序',
  codeReview:
    '任务：{{taskId}} · {{title}}\n' +
    '项目：{{workspacePath}}{{specLine}}\n' +
    '角色：独立只读代码复审（不修改业务源码）\n\n' +
    '请调用 `invoke_subagent` 委派 `code-reviewer` 完成：\n' +
    '1. 调用 `taskboard_get("{{taskId}}")` 阅读改动摘要与规范\n' +
    '2. 审阅实际 Git Diff\n' +
    '   - 检查越界改动、边界异常、项目规范与测试覆盖\n' +
    '3. 调用 `taskboard_submit_review` 提交复审结论',
};

export const DISPATCH_PROMPT_PLACEHOLDERS = [
  { key: '{{taskId}}', label: '任务编号', example: 'TASK-6' },
  { key: '{{title}}', label: '任务标题', example: '修复列表分页状态未重置' },
  { key: '{{workspacePath}}', label: '项目目录', example: '/path/to/project' },
  {
    key: '{{claimCall}}',
    label: '认领调用',
    example: 'taskboard_claim({ taskId: "TASK-6", workspacePath: "/path/to/project" })',
  },
  { key: '{{specLine}}', label: '规范独立行', example: '\n规范：AGENTS.md' },
  { key: '{{extraLine}}', label: '补充独立行', example: '' },
  {
    key: '{{submitHint}}',
    label: '提交方式提示',
    example: '普通任务可传 checkAll: true 一次性勾选已验证清单',
  },
  { key: '{{modelLabel}}', label: '配置模型', example: '自动模型' },
  { key: '{{subagentName}}', label: '子代理名', example: 'task-worker' },
  { key: '{{uiBlock}}', label: 'UI 验收指引', example: '' },
  { key: '{{itemCount}}', label: '工单数(工单分析)', example: '2' },
  { key: '{{itemList}}', label: '工单列表(工单分析)', example: '1. itemId=`ext-1` | #1001 | 示例缺陷' },
  { key: '{{extraInstruction}}', label: '附加约束(工单分析)', example: '' },
];

export function renderDispatchPromptTemplate(template, vars = {}) {
  const rendered = String(template || '').replace(/\{\{(\w+)\}\}/g, (match, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '') : match;
  });
  return rendered.replace(/\n{3,}/g, '\n\n').trim();
}
