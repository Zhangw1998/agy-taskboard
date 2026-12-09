# Taskboard 实用主义协作规则

当用户要求查看看板、拆解需求、创建或推进任务时，聚焦**真实代码落点**与**极简工具闭环**，避免形式主义打卡：

1. **高信噪比出卡（粗粒度切片 + 锚定源码文件）**：
   - **1 个可独立感知/验收的功能切片 = 1 张卡**（单模块控制在 **1–3 张卡**，严禁按 DTO / ViewModel / 单测拆成碎片卡）。
   - **先探码再建卡**：调用 `taskboard_create` 前先快速定位涉及的源码文件并传入 `files`（系统会自动透出文件锚点并辅助推导 `module` 与 `UI` / `缺陷修复` 等标签）。
   - **拒绝八股空话清单**：`description` 只写「涉及文件/入口、改动要点或根因、具体验证命令」；`checklist` 保持 0–4 项具体可证伪断言或命令，**严禁**编写“核心逻辑自测通过”“静态检查零报错”等万金油废话。
2. **两步极简执行闭环（省去冗余工具往返）**：
   - **第一步 · 直接认领（无需前置 `taskboard_get`）**：调用 `taskboard_claim` 即可一次性拿到完整任务需求、验收清单、近期留言、项目 `AGENTS.md` / Spec 约束以及独立的 `.worktrees/<taskId>` 分支目录。
   - **按轨道推进**：
     - `track = "slow"` 且方案未确认：不改业务源码，结合源码调用链调用 `taskboard_submit_plan` 提交紧凑方案（涉及文件、核心思路、验证命令）；用户在对话明确同意且策略允许时可调用 `taskboard_approve_plan` 后再认领编码。
     - `track = "fast"` 或方案已确认：在指定目录内直击根因完成修改与测试（缺陷修复需排查相邻代码同类隐患；需求边界或接口变动同步更新关联 Spec）。
   - **第二步 · 一步提交报告与勾选清单（无需逐条刷 `taskboard_checklist`）**：
     - 完成验证后调用 `taskboard_submit_report`，直接传入 `files`、`summary`（2–3 句讲清实质变化）、`verification`，并设置 **`checkAll: true`**（或 `checkedItemIds`）一次性勾选已验证清单！
     - **带 `UI` 标签的任务**：按项目规范运行 UI 检查或截图验证，将关键界面截图/视觉对比图按 `"说明::路径"` 写入 `artifacts` 供看板直接看图验收。
3. **受控验收分流（禁止用 `taskboard_update` 直接改 `done`）**：
   - 在 `auto_on_pass` 策略下：**不含 `UI` 标签**的常规任务可在 `taskboard_submit_report` 中直接传 `autoComplete: true` 一步合并完结，不堆积在 `review`（待确认）。
   - **带 `UI` 标签的任务**或 `chat_confirmed` / `ui_only` 模式下：停留在 `review`（待确认）等待用户确认；用户在对话明确确认后，可调用 `taskboard_complete`（填入 `confirmationNote`）完结，并按需将真正有长期复用价值的根因约束写入 `lessonsLearned`。

> 提示：个人或特定项目的补充流程规则可写入同目录 `rules/AGENTS.local.md`（已加入 `.gitignore`）。
