import fs from 'node:fs';
import path from 'node:path';
import { BoardError } from './db.mjs';

const ROOT_SPEC_CANDIDATES = ['AGENTS.md', 'SPEC.md', 'CLAUDE.md', 'ARCHITECTURE.md'];
const SPEC_SUBDIRS = ['specs', 'spec', 'docs/specs', 'docs/spec', 'openspec'];

/**
 * Discovers lightweight Spec & guideline markdown files inside `workspacePath`.
 * Prioritizes root `AGENTS.md`, followed by other root spec files and `specs/` subdirectories.
 *
 * @param {string} workspacePath
 * @returns {{ hasAgentsMd: boolean, defaultSpecPath: string | null, specFiles: string[] }}
 */
export function discoverProjectSpecs(workspacePath) {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    return { hasAgentsMd: false, defaultSpecPath: null, specFiles: [] };
  }

  const rootAbs = path.resolve(workspacePath);
  const found = [];

  for (const name of ROOT_SPEC_CANDIDATES) {
    const full = path.join(rootAbs, name);
    try {
      if (fs.statSync(full).isFile()) {
        found.push(name);
      }
    } catch {}
  }

  for (const sub of SPEC_SUBDIRS) {
    const dirAbs = path.join(rootAbs, sub);
    if (!fs.existsSync(dirAbs)) continue;
    collectMarkdownFiles(rootAbs, dirAbs, 0, 2, found, 24);
  }

  const unique = [...new Set(found)];
  const hasAgentsMd = unique.includes('AGENTS.md');
  const defaultSpecPath = hasAgentsMd ? 'AGENTS.md' : unique[0] || null;
  return { hasAgentsMd, defaultSpecPath, specFiles: unique };
}

function collectMarkdownFiles(rootAbs, currentDir, depth, maxDepth, acc, maxTotal) {
  if (depth > maxDepth || acc.length >= maxTotal) return;
  let entries = [];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (acc.length >= maxTotal) break;
    if (ent.name.startsWith('.')) continue;
    const full = path.join(currentDir, ent.name);
    if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
      const rel = path.relative(rootAbs, full).split(path.sep).join('/');
      acc.push(rel);
    } else if (ent.isDirectory() && !ent.isSymbolicLink() && depth < maxDepth) {
      collectMarkdownFiles(rootAbs, full, depth + 1, maxDepth, acc, maxTotal);
    }
  }
}

function assertSafeRelativeSpecPath(workspacePath, relSpecPath) {
  const rootAbs = path.resolve(workspacePath);
  const cleanRel = String(relSpecPath || 'AGENTS.md').trim().replace(/^\/+/, '');
  const resolved = path.resolve(rootAbs, cleanRel);
  const rel = path.relative(rootAbs, resolved);
  if (!cleanRel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BoardError('INVALID_SPEC_PATH', `无效的项目内规范文件路径：${relSpecPath}`);
  }
  return { rootAbs, cleanRel: rel.split(path.sep).join('/'), resolved };
}

/**
 * Reads a bounded preview of a project Spec file (`AGENTS.md` or custom spec markdown).
 *
 * @param {string} workspacePath
 * @param {string} [relSpecPath]
 * @param {number} [maxChars]
 */
export function readSpecContent(workspacePath, relSpecPath = 'AGENTS.md', maxChars = 8000) {
  const { cleanRel, resolved } = assertSafeRelativeSpecPath(workspacePath, relSpecPath);
  if (!fs.existsSync(resolved)) {
    return { exists: false, specPath: cleanRel, content: '', truncated: false };
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const truncated = raw.length > maxChars;
  return {
    exists: true,
    specPath: cleanRel,
    content: truncated ? `${raw.slice(0, maxChars)}\n\n…（已截断，完整内容请直接读取 ${cleanRel}）` : raw,
    truncated,
  };
}

/**
 * Initializes a clean, lightweight single-file `AGENTS.md` in `workspacePath` if missing.
 *
 * @param {string} workspacePath
 * @param {{ overwrite?: boolean }} [options]
 */
export function initProjectAgentsMd(workspacePath, options = {}) {
  const rootAbs = path.resolve(workspacePath);
  if (!fs.existsSync(rootAbs)) {
    throw new BoardError('INVALID_WORKSPACE', `项目目录不存在：${rootAbs}`);
  }
  const target = path.join(rootAbs, 'AGENTS.md');
  if (fs.existsSync(target) && !options.overwrite) {
    return { created: false, specPath: 'AGENTS.md', fullPath: target };
  }

  const projectName = path.basename(rootAbs) || 'Project';
  const starter = `# ${projectName} 开发规范 (AGENTS.md)

## 1. 项目概览与技术栈
- 核心职责：（简述项目定位与主要业务边界）
- 技术栈与运行环境：（补充语言版本、框架与包管理器）

## 2. 目录职责与关键入口
- 核心源码目录：
- 配置与协议定义：

## 3. 常用构建与验证命令
- 类型/语法检查：
- 单元测试与回归验证：

## 4. 编码与架构约定
- 新功能与多文件改动：先明确目标、非目标、涉及文件与分步方案，确认后再编码。
- 缺陷修复：先定位触发根因并排查相邻代码是否存在同类隐患，修复后补充验证。
- 需求变更时同步更新对应的 Spec 或本文件说明，保持文档与代码一致。

## 5. 经验与防踩坑记录
- （在此沉淀关键边界条件、历史问题根因与不可破坏的约束）
`;

  fs.writeFileSync(target, starter, 'utf8');
  return { created: true, specPath: 'AGENTS.md', fullPath: target };
}

/**
 * Appends a concise engineering rule / bug lesson into the project's `AGENTS.md`.
 *
 * @param {string} workspacePath
 * @param {string} lessonText
 * @param {string} [taskId]
 */
export function appendLessonToAgentsMd(workspacePath, lessonText, taskId = '') {
  const trimmed = String(lessonText || '').trim();
  if (!trimmed) return { updated: false };

  const rootAbs = path.resolve(workspacePath);
  const target = path.join(rootAbs, 'AGENTS.md');
  if (!fs.existsSync(target)) {
    initProjectAgentsMd(rootAbs);
  }

  const existing = fs.readFileSync(target, 'utf8');
  const dateStr = new Date().toISOString().slice(0, 10);
  const bullet = `- [${dateStr}${taskId ? ` · ${taskId}` : ''}] ${trimmed.replace(/\r?\n+/g, ' ')}`;

  if (existing.includes(trimmed)) {
    return { updated: false, specPath: 'AGENTS.md' };
  }

  const sectionHeader = '## 5. 经验与防踩坑记录';
  const fallbackHeader = '## 经验与防踩坑记录';
  let nextContent = '';

  if (existing.includes(sectionHeader) || existing.includes(fallbackHeader)) {
    nextContent = `${existing.trimEnd()}\n${bullet}\n`;
  } else {
    nextContent = `${existing.trimEnd()}\n\n${fallbackHeader}\n${bullet}\n`;
  }

  fs.writeFileSync(target, nextContent, 'utf8');
  return { updated: true, specPath: 'AGENTS.md', bullet };
}
