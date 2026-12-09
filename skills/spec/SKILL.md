---
name: spec
description: >-
  管理当前项目的轻量级开发规范 (`AGENTS.md` / 功能 Spec)，或将一段需求/Spec 文档直接拆解为 Taskboard 上的可执行任务序列。支持通过 `/spec` 调用。
---
## 轻量级 Spec 梳理与任务拆解 (`/spec`)

当用户输入 `/spec` 或要求「初始化/更新项目 AGENTS.md」「按这份 Spec 拆解任务」时：

1. **梳理或更新项目 `AGENTS.md`**：
   - 检查项目根目录是否已有 `AGENTS.md`。先扫描仓库目录结构、包管理配置（如 `package.json`、`go.mod`、`pubspec.yaml`）与构建测试命令。
   - 生成或更新精炼实用的单文件 `AGENTS.md`（包含：项目定位与技术栈、核心目录与入口、构建与测试命令、编码与架构约定、经验与防踩坑记录），避免创建冗余的空目录层级。
2. **从需求或 Spec 拆解看板任务（粗粒度切片原则）**：
   - 当用户提供一段新需求或指向某个 Spec 文件（如 `docs/specs/feature.md`）时，先确认需求边界与非目标，按**可独立交付/体验的功能切片**调用 `taskboard_create` 建卡（**单模块原则上 1–3 张卡**，严禁按 DTO / Mapper / Repository / ViewModel / 单测等技术分层拆成大量碎片卡；技术子步骤放入该卡的 `checklist`）。
   - 统一传入 `module` 标识所属功能模块、`specPath` 绑定该文档、`tags` 明确标注涉及层级（1–3 个标签，涉及页面/组件视觉改动必须打 `UI` 标签以触发视觉门禁与人工看图），仅在切片间确实存在先后顺序时用 `blockedBy` 串联。
