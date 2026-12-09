# Taskboard 与 Spec 驱动协作规则

当用户要求查看看板、拆解需求、创建或推进任务时，请遵守以下 Spec 驱动闭环：

1. **合理拆卡粒度，先对齐项目规范、任务标签与详情**：
   - **粗粒度功能切片原则（严禁碎片化拆卡）**：**1 个可独立感知/验收的功能切片 = 1 张卡**，单个功能模块原则上控制在 **1–3 张卡**（例如整个登录闭环 1 张卡，而非按 DTO / Mapper / Repository / ViewModel / 单测拆成 5–10 张碎片卡）。同一切片内的技术分层与子步骤统一写入该卡的 `checklist`，避免审批疲劳。
   - 创建或拆解任务调用 `taskboard_create` 时，必须同步填好所属 `module`（如 `auth`、`billing`、`core`，便于总览页按模块聚合进度与批量验收；不传时会自动从 `specPath` 推导）以及 1–3 个 `tags`（如 `UI`、`业务逻辑`、`数据/接口`、`架构/工程`、`测试/验收`、`SDK/平台`、`文档/规范`、`缺陷修复`）；若执行中范围扩展，同步用 `taskboard_update` 补全 `module` 或 `tags`。
   - 动手前调用 `taskboard_get` 阅读任务说明、最新留言、关联的 Spec 文件（默认项目根目录 `AGENTS.md` 或 `docs/specs/*.md`）与验收清单。
   - 调用 `taskboard_claim` 认领任务，仔细遵守返回的项目规范约束。
2. **分场景推进实现**：
   - **新功能与多文件改动**（`track = "slow"` 且方案未确认）：不修改源码，先结合 `AGENTS.md` 输出紧凑清晰的修改方案（**修改目标与不在本次范围**、**涉及文件列表**、**核心实现思路**、**分步验证方式**），调用 `taskboard_submit_plan` 等待用户确认；若用户在对话中明确同意该方案且设置未锁定为 `ui_only`，可调用 `taskboard_approve_plan`（填写 `confirmationNote`）代为批准后再认领编码。
   - **问题修复与明确改动**（`track = "fast"` 或方案已确认）：修复缺陷时先定位真实触发根因并排查相邻代码是否存在同类隐患；在独立的 `.worktrees/<taskId>` 分支目录内完成代码修改、静态检查与测试。
3. **需求演进同步维护 Spec**：
   - 若实施或反馈过程中调整了功能边界、数据结构或接口约定，必须同步更新项目关联的 Spec 文档或 `AGENTS.md`，避免留下前后矛盾的旧文档。
4. **结构化交接、UI 自动出图验证、受控验收与经验沉淀**：
   - 每完成一项检查清单，调用 `taskboard_checklist` 勾选并填写验证证据。
   - **带 `UI` 标签的任务必须自动验证并附带截图与报告**：编码完成后自动运行项目 `AGENTS.md` / Spec 中定义的 UI 检查或视觉回归命令（如构建检查、组件预览、截图对比或端到端截图测试），将汇总结果与指标以 Markdown 写入 `verification`，并将关键界面截图、视觉对比图（Diff）与报告路径按 `"说明::路径"`（或对象 `{ label, path, category: "diff" | "screenshot" }`）写入 `taskboard_submit_report.artifacts`（后端自动按「视觉对比 / Diff」与「界面截图 / 预览」归类并持久化归档，在看板「报告与 Diff」画廊直接分组预览），让用户无需本地敲命令即可看图验收。
   - 调用 `taskboard_submit_report` 提交精简报告（`summary` 用 2–4 句人话讲清业务变化与关键取舍，不写流水账）、验证结果与风险提示；若本次排查发现了值得长期复用的防踩坑规则或架构约束，填入 `lessonsLearned`，供按需沉淀进 `AGENTS.md`。
   - **验收分流原则（禁止用 `taskboard_update` 直接改 `done`）**：
     - 在 `auto_on_pass` 策略下：**不含 `UI` 标签**的常规/低风险任务，只要执行报告与 100% 验收清单全部绿灯，应直接调用 `taskboard_complete` 自动合并并完结，**不要堆积在 `review`（待确认）**；
     - **带 `UI` 标签的任务**（需人工看图/交互验收）或遇合并冲突/重大契约变更的任务，停留在 `review`（待确认）等待用户确认（仅在用户明确确认并填入 `confirmationNote` 后方可调用 `taskboard_complete`）。
   - 若任务使用独立 Git Worktree 分支目录且设置未开启 `allowAgentMergeWorktree`，提示用户在看板点击「快速合并」或开启对应开关；若自动合并遇冲突，任务会自动保持 `review` 并标记需人工协助。

> 提示：如需为个人或特定项目追加专属流程规则，可在同目录创建 `rules/AGENTS.local.md`（已加入 `.gitignore`，不会提交到开源仓库），或在 Taskboard 设置页配置「UI 任务附加验收指令」。
