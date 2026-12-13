# Taskboard 实用主义协作规则

当用户要求查看看板、拆解需求、创建或推进任务时，聚焦**真实代码落点**与**极简工具闭环**，避免形式主义打卡：

1. **高信噪比出卡（粗粒度切片 + 锚定源码文件）**：
   - **1 个可独立感知/验收的功能切片 = 1 张卡**（单模块控制在 **1–3 张卡**，严禁按 DTO / ViewModel / 单测拆成碎片卡）。
   - **先探码再建卡**：调用 `taskboard_create` 前先快速定位涉及的源码文件并传入 `files`（系统会自动透出文件锚点并辅助推导 `module` 与 `UI` / `缺陷修复` 等标签）。
   - **拒绝八股空话清单**：`description` 只写「涉及文件/入口、改动要点或根因、具体验证命令」；`checklist` 保持 0–4 项具体可证伪断言或命令，**严禁**编写“核心逻辑自测通过”“静态检查零报错”等万金油废话。
2. **两步极简执行闭环（省去冗余工具往返）**：
   - **第一步 · 直接认领（无需前置 `taskboard_get`）**：调用 `taskboard_claim` 即可一次性拿到完整任务需求、验收清单、近期留言、项目 `AGENTS.md` / Spec 约束、`.taskboard.json` 质量门禁提示以及独立的 `.worktrees/<taskId>` 分支目录。
   - **按轨道推进**：
     - `track = "slow"` 且方案未确认：不改业务源码，结合源码调用链调用 `taskboard_submit_plan` 提交紧凑方案（涉及文件、核心思路、验证命令）；用户在对话明确同意且策略允许时可调用 `taskboard_approve_plan` 后再认领编码。
     - `track = "fast"` 或方案已确认：在指定目录内直击根因完成修改与测试（缺陷修复需排查相邻代码同类隐患；需求边界或接口变动同步更新关联 Spec）。
   - **第二步 · 一步提交报告与勾选清单（无需逐条刷 `taskboard_checklist`）**：
     - 完成验证后调用 `taskboard_submit_report`，直接传入 `files`、`summary`（2–3 句讲清实质变化）、`verification`、可选 `howToVerify`（2–3 条人工快速核对指引），普通任务可设置 **`checkAll: true`**（或 `checkedItemIds`）一次性勾选已验证清单！若项目配置了 `.taskboard.json` 中的 `qualityGates`，系统会自动实跑机器质量门禁与 Diff 红线扫描，必需门禁未通过时须先修复再重新提交。
     - **带 `UI` 标签的任务**：按项目 `AGENTS.md` / Spec / `.taskboard.json` 规范运行 UI 检查或视觉对比，将关键界面截图/视觉对比图按 `"说明::路径"`（或 `{ label, path, category: "diff" | "screenshot" }`）写入 `artifacts` 供看板直接看图验收。
3. **受控验收分流（禁止用 `taskboard_update` 直接改 `done`）**：
   - 在 `auto_on_pass` 策略下：**不含 `UI` 标签、机器质量门禁全绿、且未被评为高风险或复审建议修改**的常规任务可在 `taskboard_submit_report` 中直接传 `autoComplete: true` 一步合并完结，不堆积在 `review`（待确认）。
   - **带 `UI` 标签的任务**、**高风险/质量门禁异常/AI 独立复审（`code-reviewer`）建议修改**的任务，或 `chat_confirmed` / `ui_only` 模式下：停留在 `review`（待确认）等待用户确认；用户在对话明确确认后，可调用 `taskboard_complete`（填入 `confirmationNote`）完结，并按需将真正有长期复用价值的根因约束写入 `lessonsLearned`。

> 提示：个人或特定项目的补充流程规则可写入同目录 `rules/AGENTS.local.md`（已加入 `.gitignore`）。

## 严格验收与协调

- 认领时若显示「严格验收」，在 `taskboard_submit_report` 的 `itemEvidence` 逐项提交 `itemId`、匹配的必需 `gateId` 和具体可核对的 `detail`。只填实际验证过的断言。批量勾选无法代替逐项证据。
- 发现必须由人决定或协调的缺口，立即向用户说明依据、影响、建议与恢复条件，用 `taskboard_flag_human` 传稳定的 `requestKey`、`waitingForHuman: true` 及 `waitingReason`。继续不受影响的工作。收到就绪信号后用原编号标记 false，重新执行并提交验证报告。资源就绪本身不代表验收完成。

## 功能盘点

- 用户要求盘点整个项目时，用 `taskboard_inventory` 传已登记项目的绝对路径 `workspacePath`，按需传 `module`。说明资料覆盖范围、跳过或截断情况。把已知问题、未完成任务、缺少验证与未匹配线索分开汇报。
- 核对范围与排除项、入口和调用链、已有卡片及验收证据。未匹配的功能或原型不能直接判为缺失，有对应代码也不能判为可用。盘点本身不创建任务、不登记功能、不变更验收结论。
- 分开读取 `outstanding` 与 `rows[].gap`。先核对未完成卡、协调原因与前置依赖，再查看功能建议。区分明确关联和标题相似。优先复用原卡，审阅历史证据的版本与范围。测试文件名只能帮助定位测试。
- `gap.draft` 是可编辑建议。仅请求盘点时不建卡、不派发。需要建卡时按用户授权与当前项目规则核对任务范围、验收要求及已有任务。遇到技术选型、依据缺失、需求冲突或不可逆操作时，提出具体问题、影响、建议及恢复条件。执行中的任务需要人工协调时按下方规则记录。

## 功能可用性

- 处理涉及用户功能的任务时，先用 `taskboard_features` 的 `list` 按项目查询功能。模块可选，同一功能只登记一次，用 `taskIds` 关联现有任务。更新时保留原有任务关联，提交完整记录、`id` 与 `ifVersion`。
- 尚未开发用 `planned`，缺少实测依据用 `pending`，需要外部资源用 `blocked` 并在 `evidence` 说明所需条件。需用户介入时立即告知用户并用 `taskboard_flag_human` 记录任务协调请求。功能记录不会自动发出通知。
- 从当前项目的规范、任务清单和质量门禁确定验收条件。项目要求在多种条件下验证时，拆成独立的验收项，逐项记录结果与依据。提交报告时给出验证步骤、结果和证据位置，提示用户在总览确认。不得以任务完成、编译成功或未覆盖目标范围的结果替代，不得借用内部 UI 接口确认。
