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
2. **从需求或 Spec 拆解看板任务**：
   - 当用户提供一段新需求或指向某个 Spec 文件（如 `docs/specs/feature.md`）时，先确认需求边界与非目标，再按模块或层级（如拆清 `UI`、`业务逻辑`、`数据/接口`、`SDK/平台`、`测试/验收`）调用 `taskboard_create` 创建任务卡片，统一传入 `module` 标识所属功能模块、`specPath` 绑定该文档、`tags` 明确标注每张卡负责的层级与职责（1–3 个标签），并用 `blockedBy` 串联前后依赖。
