import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BoardError } from './db.mjs';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.worktrees',
  'dist',
  'build',
  '.dart_tool',
  '.fvm',
  'Pods',
  '.next',
  'target',
]);

const DIFF_MAX_BYTES = 128 * 1024;
const DIFF_MAX_LINES = 2000;

export function runGit(args, cwd) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: err && err.stdout ? String(err.stdout).trimEnd() : '',
      stderr: err && err.stderr ? String(err.stderr).trimEnd() : String(err),
    };
  }
}

function isStandaloneGitRepoRoot(dirPath) {
  const dotGit = path.join(dirPath, '.git');
  try {
    const stat = fs.lstatSync(dotGit);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export function discoverGitRepos(workspacePath, options = {}) {
  const maxDepth = options.maxDepth ?? 3;
  const maxRepos = options.maxRepos ?? 8;
  const rootAbs = path.resolve(workspacePath);
  const found = [];

  function walk(currentDir, depth) {
    if (found.length >= maxRepos || depth > maxDepth) return;

    if (isStandaloneGitRepoRoot(currentDir)) {
      const rel = path.relative(rootAbs, currentDir) || '.';
      found.push({ relPath: rel.split(path.sep).join('/'), absPath: currentDir });
    }

    if (depth === maxDepth) return;

    let entries = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= maxRepos) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(path.join(currentDir, entry.name), depth + 1);
    }
  }

  walk(rootAbs, 0);
  return found;
}

export function deriveBranchName(task, naming = {}) {
  if (task.branch_name && task.branch_name.trim()) {
    return task.branch_name.trim();
  }
  const preset = naming.preset || 'task/slug-id';
  const rawPrefix =
    (naming.prefix || 'feat').replace(/[^a-zA-Z0-9/_-]/g, '').replace(/^\/+|\/+$/g, '') || 'task';
  const prefix = preset.startsWith('prefix/') ? rawPrefix : 'task';

  if (preset === 'task/id' || preset === 'prefix/id') {
    return `${prefix}/${task.id}`;
  }

  const asciiSlug = String(task.title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');

  return asciiSlug ? `${prefix}/${asciiSlug}-${task.id}` : `${prefix}/${task.id}`;
}

function pickAvailableBranch(repoPath, preferredBranch, targetWorktreePath) {
  const wtList = runGit(['worktree', 'list', '--porcelain'], repoPath);
  const checkedOutBranches = new Map();
  if (wtList.ok) {
    let currentWt = '';
    for (const line of wtList.stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        currentWt = path.resolve(line.slice('worktree '.length).trim());
      } else if (line.startsWith('branch refs/heads/')) {
        checkedOutBranches.set(line.slice('branch refs/heads/'.length).trim(), currentWt);
      }
    }
  }

  const targetResolved = path.resolve(targetWorktreePath);
  for (let suffix = 0; suffix <= 10; suffix += 1) {
    const candidate = suffix === 0 ? preferredBranch : `${preferredBranch}-${suffix + 1}`;
    const holder = checkedOutBranches.get(candidate);
    if (holder && holder !== targetResolved) {
      continue;
    }
    const refCheck = runGit(['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`], repoPath);
    return { branchName: candidate, existsAlready: refCheck.ok };
  }
  return { branchName: `${preferredBranch}-${Date.now()}`, existsAlready: false };
}

export function ensureWorktreeIsolation(workspacePath, task, naming = {}) {
  const rootAbs = path.resolve(workspacePath);
  if (task.worktree_map_json) {
    try {
      const existing = JSON.parse(task.worktree_map_json);
      if (
        existing &&
        (existing.mode === 'single' || existing.mode === 'mirror') &&
        Array.isArray(existing.repos) &&
        existing.repos.length > 0 &&
        existing.repos.every((r) => fs.existsSync(r.worktreePath))
      ) {
        return { mirrorMap: existing, pinnedBranch: task.branch_name || existing.repos[0].branchName };
      }
    } catch {}
  }

  const gitCheck = runGit(['--version'], rootAbs);
  if (!gitCheck.ok) {
    return {
      mirrorMap: {
        mode: 'degraded_direct',
        rootWorktreeDir: rootAbs,
        repos: [],
        degradedReason: '当前环境未检测到 git 命令，已自动切换为直接在项目根目录执行。',
        createdAt: Date.now(),
      },
      pinnedBranch: null,
    };
  }

  const discovered = discoverGitRepos(rootAbs);
  const validRepos = discovered.filter((r) => runGit(['rev-parse', '--verify', 'HEAD'], r.absPath).ok);

  if (validRepos.length === 0) {
    return {
      mirrorMap: {
        mode: 'degraded_direct',
        rootWorktreeDir: rootAbs,
        repos: [],
        degradedReason:
          discovered.length === 0
            ? '当前项目不是 Git 仓库，已自动切换为直接在项目目录执行。'
            : 'Git 仓库尚无初始提交（HEAD 不存在），已自动切换为直接在项目目录执行。',
        createdAt: Date.now(),
      },
      pinnedBranch: null,
    };
  }

  const rootWorktreeDir = path.join(rootAbs, '.worktrees', task.id);
  fs.mkdirSync(path.dirname(rootWorktreeDir), { recursive: true });

  const preferredBranch = deriveBranchName(task, naming);
  const provisioned = [];

  validRepos.sort((a, b) => a.relPath.length - b.relPath.length);

  for (const repo of validRepos) {
    const wtPath = repo.relPath === '.' ? rootWorktreeDir : path.join(rootWorktreeDir, repo.relPath);
    const headRes = runGit(['rev-parse', 'HEAD'], repo.absPath);
    const baseCommit = headRes.stdout.trim();
    const { branchName, existsAlready } = pickAvailableBranch(repo.absPath, preferredBranch, wtPath);

    if (!fs.existsSync(path.join(wtPath, '.git'))) {
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });
      const args = existsAlready
        ? ['worktree', 'add', wtPath, branchName]
        : ['worktree', 'add', '-b', branchName, wtPath, 'HEAD'];
      const addRes = runGit(args, repo.absPath);
      if (!addRes.ok) {
        throw new BoardError(
          'WORKTREE_CREATE_FAILED',
          `在仓库 ${repo.relPath} 创建临时分支目录失败：${addRes.stderr}`,
          { repo: repo.relPath, stderr: addRes.stderr }
        );
      }
    }

    provisioned.push({
      relPath: repo.relPath,
      sourceRepoPath: repo.absPath,
      worktreePath: wtPath,
      branchName,
      baseCommit,
    });
  }

  const mode = provisioned.length === 1 && provisioned[0].relPath === '.' ? 'single' : 'mirror';
  return {
    mirrorMap: {
      mode,
      rootWorktreeDir,
      repos: provisioned,
      createdAt: Date.now(),
    },
    pinnedBranch: provisioned[0].branchName,
  };
}

function filterNestedMirrorNoise(statusLines, currentRelPath, allRepos) {
  const nonEmpty = statusLines.filter((line) => line && line.trim());
  const withoutWorktrees = nonEmpty.filter((line) => {
    const filePart = line.slice(3).trim().replace(/^"+|"+$/g, '');
    return filePart !== '.worktrees' && !filePart.startsWith('.worktrees/');
  });
  if (currentRelPath !== '.') return withoutWorktrees;
  const childPrefixes = allRepos
    .filter((r) => r.relPath !== '.')
    .map((r) => `${r.relPath.replace(/\/+$/, '')}/`);

  if (childPrefixes.length === 0) return withoutWorktrees;

  return withoutWorktrees.filter((line) => {
    const filePart = line.slice(3).trim().replace(/^"+|"+$/g, '');
    const normalized = filePart.endsWith('/') ? filePart : `${filePart}/`;
    return !childPrefixes.some((prefix) => normalized.startsWith(prefix));
  });
}

function truncateDiffText(rawText) {
  const raw = String(rawText || '');
  const lines = raw.split('\n');
  let truncated = false;
  let sliced = lines;
  if (sliced.length > DIFF_MAX_LINES) {
    sliced = sliced.slice(0, DIFF_MAX_LINES);
    truncated = true;
  }
  let joined = sliced.join('\n');
  if (Buffer.byteLength(joined, 'utf8') > DIFF_MAX_BYTES) {
    joined = Buffer.from(joined, 'utf8').subarray(0, DIFF_MAX_BYTES).toString('utf8');
    truncated = true;
  }
  return { diff: joined, truncated };
}

export function gitRefExists(repoCwd, ref) {
  if (!repoCwd || !ref || !fs.existsSync(repoCwd)) return false;
  return runGit(['rev-parse', '--verify', '--quiet', String(ref)], repoCwd).ok;
}

function parseCommitLogOutput(stdout) {
  if (!stdout) return [];
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const sep = line.indexOf('\x1f');
      if (sep > 0) {
        return { sha: line.slice(0, sep).trim(), subject: line.slice(sep + 1).trim() };
      }
      const sp = line.indexOf(' ');
      return sp > 0
        ? { sha: line.slice(0, sp).trim(), subject: line.slice(sp + 1).trim() }
        : { sha: line.trim(), subject: '' };
    })
    .filter((c) => c.sha);
}

export function findCommitsByTaskId(repoCwd, taskId) {
  if (!repoCwd || !taskId || !fs.existsSync(repoCwd)) return [];
  const bracketToken = `[${String(taskId).trim()}]`;
  const res = runGit(
    ['log', '--fixed-strings', `--grep=${bracketToken}`, '--reverse', '--format=%H%x1f%s', '-n', '20'],
    repoCwd
  );
  if (!res.ok || !res.stdout) return [];
  return parseCommitLogOutput(res.stdout);
}

export function buildPatchForCommits(repoCwd, commits) {
  const valid = (Array.isArray(commits) ? commits : []).filter((c) => c?.sha && gitRefExists(repoCwd, c.sha));
  if (valid.length === 0) {
    return { diff: '', truncated: false, diffStat: '', commits: [] };
  }
  const shas = valid.map((c) => c.sha);
  const showRes = runGit(['show', '--patch', '--stat', ...shas], repoCwd);
  const statRes = runGit(['show', '--stat', '--format=', ...shas], repoCwd);
  const { diff, truncated } = truncateDiffText(showRes.ok ? showRes.stdout : '');
  const diffStat = statRes.ok ? statRes.stdout.trim() : '';
  return {
    diff,
    truncated,
    diffStat,
    commits: valid.map((c) => ({ sha: c.sha.slice(0, 12), fullSha: c.sha, subject: c.subject || '' })),
  };
}

export function collectWorktreeEvidence(mirrorMap, options = {}) {
  const taskId = String(options.taskId || '').trim();
  const workspacePath = options.workspacePath ? path.resolve(String(options.workspacePath)) : '';
  const repos =
    mirrorMap && Array.isArray(mirrorMap.repos) && mirrorMap.repos.length > 0
      ? mirrorMap.repos
      : workspacePath && fs.existsSync(workspacePath) && runGit(['rev-parse', '--is-inside-work-tree'], workspacePath).ok
        ? [{ relPath: '.', sourceRepoPath: workspacePath, worktreePath: '', branchName: '', baseCommit: '' }]
        : [];

  if (repos.length === 0) return [];

  return repos.map((entry) => {
    const wtExists = Boolean(entry.worktreePath && fs.existsSync(entry.worktreePath));
    const repoCwd = wtExists ? entry.worktreePath : entry.sourceRepoPath;
    const branchAlive = Boolean(entry.branchName && gitRefExists(repoCwd, entry.branchName));
    const baseAlive = Boolean(entry.baseCommit && gitRefExists(repoCwd, entry.baseCommit));

    let commits = [];
    let diffStat = '';
    if (branchAlive && baseAlive) {
      const logRes = runGit(['log', '--reverse', '--format=%H%x1f%s', `${entry.baseCommit}..${entry.branchName}`], repoCwd);
      commits = logRes.ok ? parseCommitLogOutput(logRes.stdout) : [];
      const statRes = runGit(['diff', '--stat', `${entry.baseCommit}...${entry.branchName}`], repoCwd);
      diffStat = statRes.ok ? statRes.stdout : '';
    } else if (taskId) {
      const matched = findCommitsByTaskId(entry.sourceRepoPath, taskId);
      if (matched.length > 0) {
        const built = buildPatchForCommits(entry.sourceRepoPath, matched);
        commits = built.commits;
        diffStat = built.diffStat;
      }
    }

    let dirtyFiles = [];
    if (wtExists) {
      const statusRes = runGit(['status', '--porcelain', '-uall'], entry.worktreePath);
      if (statusRes.ok && statusRes.stdout) {
        dirtyFiles = filterNestedMirrorNoise(
          statusRes.stdout.split('\n'),
          entry.relPath,
          repos
        );
      }
    }

    return {
      relPath: entry.relPath,
      branchName: entry.branchName || '',
      commits: commits.map((c) => ({ sha: c.sha.slice(0, 12), fullSha: c.fullSha || c.sha, subject: c.subject || '' })),
      diffStat,
      dirtyFiles,
    };
  });
}

export function getRepoDiff(mirrorMap, options = {}) {
  const targetRel = options.repoRelPath || '.';
  const taskId = String(options.taskId || '').trim();
  const fallbackWs = options.workspacePath ? path.resolve(String(options.workspacePath)) : '';
  const recordedCommits = Array.isArray(options.recordedCommits) ? options.recordedCommits : [];

  let entry =
    mirrorMap && Array.isArray(mirrorMap.repos) && mirrorMap.repos.length > 0
      ? mirrorMap.repos.find((r) => r.relPath === targetRel) || mirrorMap.repos[0]
      : null;

  if (!entry && fallbackWs && fs.existsSync(fallbackWs)) {
    entry = {
      relPath: targetRel,
      sourceRepoPath: fallbackWs,
      worktreePath: '',
      branchName: '',
      baseCommit: '',
    };
  }

  if (!entry) {
    return {
      diff: '',
      truncated: false,
      repoRelPath: targetRel,
      commits: [],
      diffStat: '',
      source: 'none',
      note: '该任务尚未关联可用的 Git 仓库目录。',
    };
  }

  const wtExists = Boolean(entry.worktreePath && fs.existsSync(entry.worktreePath));
  const sourceExists = Boolean(entry.sourceRepoPath && fs.existsSync(entry.sourceRepoPath));
  const cwd = wtExists ? entry.worktreePath : entry.sourceRepoPath;

  if (!cwd || !fs.existsSync(cwd)) {
    return {
      diff: '',
      truncated: false,
      repoRelPath: entry.relPath,
      commits: [],
      diffStat: '',
      source: 'none',
      note: '原仓库目录不存在，无法读取实时 Git 差异。',
    };
  }

  // 0. 指定单条 commitSha 查看
  if (options.commitSha) {
    if (gitRefExists(cwd, options.commitSha)) {
      const res = runGit(['show', '--patch', '--stat', String(options.commitSha)], cwd);
      const { diff, truncated } = truncateDiffText(res.ok ? res.stdout : '');
      return {
        diff,
        truncated,
        repoRelPath: entry.relPath,
        commits: [{ sha: String(options.commitSha).slice(0, 12), fullSha: String(options.commitSha), subject: '' }],
        diffStat: '',
        source: 'commit_sha',
        note: '',
      };
    }
    return {
      diff: '',
      truncated: false,
      repoRelPath: entry.relPath,
      commits: [],
      diffStat: '',
      source: 'none',
      note: `提交 ${options.commitSha} 在当前仓库中已不存在。`,
    };
  }

  // 1. 活 Worktree 目录仍在：优先实时对比（含未提交改动）
  if (wtExists && entry.baseCommit && gitRefExists(entry.worktreePath, entry.baseCommit)) {
    const res = runGit(['diff', entry.baseCommit], entry.worktreePath);
    const statRes = runGit(['diff', '--stat', entry.baseCommit], entry.worktreePath);
    const logRes = runGit(['log', '--reverse', '--format=%H%x1f%s', `${entry.baseCommit}..HEAD`], entry.worktreePath);
    const { diff, truncated } = truncateDiffText(res.ok ? res.stdout : '');
    const commits = logRes.ok
      ? parseCommitLogOutput(logRes.stdout).map((c) => ({ sha: c.sha.slice(0, 12), fullSha: c.sha, subject: c.subject }))
      : [];
    return {
      diff,
      truncated,
      repoRelPath: entry.relPath,
      commits,
      diffStat: statRes.ok ? statRes.stdout : '',
      source: 'live_worktree',
      note: diff ? '' : '当前 Worktree 相对基线尚无代码差异。',
    };
  }

  // 2. 临时分支仍存在：实时读取 baseCommit...branchName
  if (
    sourceExists &&
    entry.branchName &&
    entry.baseCommit &&
    gitRefExists(entry.sourceRepoPath, entry.branchName) &&
    gitRefExists(entry.sourceRepoPath, entry.baseCommit)
  ) {
    const res = runGit(['diff', `${entry.baseCommit}...${entry.branchName}`], entry.sourceRepoPath);
    const statRes = runGit(['diff', '--stat', `${entry.baseCommit}...${entry.branchName}`], entry.sourceRepoPath);
    const logRes = runGit(
      ['log', '--reverse', '--format=%H%x1f%s', `${entry.baseCommit}..${entry.branchName}`],
      entry.sourceRepoPath
    );
    const { diff, truncated } = truncateDiffText(res.ok ? res.stdout : '');
    const commits = logRes.ok
      ? parseCommitLogOutput(logRes.stdout).map((c) => ({ sha: c.sha.slice(0, 12), fullSha: c.sha, subject: c.subject }))
      : [];
    return {
      diff,
      truncated,
      repoRelPath: entry.relPath,
      commits,
      diffStat: statRes.ok ? statRes.stdout : '',
      source: 'live_branch',
      note: diff ? '' : '当前分支相对基线尚无代码差异。',
    };
  }

  // 3. 分支已清理：优先按执行记录保存过的 commit SHA 还原
  if (sourceExists && recordedCommits.length > 0) {
    const built = buildPatchForCommits(
      entry.sourceRepoPath,
      recordedCommits.map((c) => ({ sha: c.fullSha || c.sha, subject: c.subject || '' }))
    );
    if (built.commits.length > 0 && built.diff) {
      return {
        diff: built.diff,
        truncated: built.truncated,
        repoRelPath: entry.relPath,
        commits: built.commits,
        diffStat: built.diffStat,
        source: 'recorded_commits',
        note: `原临时分支已清理，以下为已记录的 ${built.commits.length} 条提交代码差异。`,
      };
    }
  }

  // 4. 自动按 [任务ID] 在当前仓库历史中检索已合入主干的提交
  if (sourceExists && taskId) {
    const matched = findCommitsByTaskId(entry.sourceRepoPath, taskId);
    if (matched.length > 0) {
      const built = buildPatchForCommits(entry.sourceRepoPath, matched);
      if (built.diff) {
        return {
          diff: built.diff,
          truncated: built.truncated,
          repoRelPath: entry.relPath,
          commits: built.commits,
          diffStat: built.diffStat,
          source: 'commit_grep',
          note: `原临时分支已合入主干，已自动匹配并归档 [${taskId}] 的 ${built.commits.length} 条提交差异。`,
        };
      }
    }
  }

  return {
    diff: '',
    truncated: false,
    repoRelPath: entry.relPath,
    commits: [],
    diffStat: '',
    source: 'none',
    note: entry.branchName
      ? `原临时分支（${entry.branchName}）已合并并清理，且当前仓库历史中未匹配到 [${taskId || '该任务'}] 的提交记录。`
      : '当前仓库历史中未找到匹配该任务的提交记录。',
  };
}

export function mergeAndCleanupWorktree(mirrorMap, options = {}) {
  const doMerge = options.merge !== false;
  const doCleanup = options.cleanupWorktree !== false;
  const doDeleteBranch = Boolean(options.deleteBranch);

  if (!mirrorMap || mirrorMap.mode === 'degraded_direct' || mirrorMap.repos.length === 0) {
    return { mergedRepos: [], skippedRepos: [], conflicts: [], cleanedUp: false };
  }

  for (const entry of mirrorMap.repos) {
    if (!fs.existsSync(entry.worktreePath)) continue;
    const st = runGit(['status', '--porcelain', '-uall'], entry.worktreePath);
    if (!st.ok) {
      throw new BoardError(
        'WORKTREE_STATUS_UNKNOWN',
        `无法确认临时分支目录 (${entry.relPath}) 是否有未提交改动，已中止合并与清理以保护代码。`
      );
    }
    const dirty = filterNestedMirrorNoise(st.stdout.split('\n'), entry.relPath, mirrorMap.repos);
    if (dirty.length > 0) {
      throw new BoardError(
        'WORKTREE_DIRTY',
        `临时分支目录 (${entry.relPath}) 仍有 ${dirty.length} 处未提交改动，请先提交或清理后再执行合并。`,
        { repo: entry.relPath, dirtyFiles: dirty }
      );
    }
  }

  const mergedRepos = [];
  const skippedRepos = [];
  const conflicts = [];
  const capturedSnapshots = [];

  if (doMerge) {
    // Check every mirror before merging any of them. Rebasing would invalidate the verified commit.
    if (options.verifiedHeads) {
      for (const [index, entry] of mirrorMap.repos.entries()) {
        const verified = options.verifiedHeads[index];
        const current = runGit(['rev-parse', entry.branchName], entry.sourceRepoPath);
        if (!verified || !current.ok || current.stdout.trim() !== verified ||
            !runGit(['merge-base', '--is-ancestor', 'HEAD', verified], entry.sourceRepoPath).ok) {
          throw new BoardError('ACCEPTANCE_BLOCKED', '分支已变化，请先同步主分支并重新验证：' + entry.relPath);
        }
      }
    }
    for (const [index, entry] of mirrorMap.repos.entries()) {
      const branchAlive = Boolean(entry.branchName && gitRefExists(entry.sourceRepoPath, entry.branchName));
      const wtExists = Boolean(entry.worktreePath && fs.existsSync(entry.worktreePath));

      // 若临时分支与 Worktree 目录均已被提前合入并清理，则幂等放行（并顺手补采主干提交快照）
      if (!branchAlive && !wtExists) {
        if (options.taskId) {
          const matched = findCommitsByTaskId(entry.sourceRepoPath, options.taskId);
          if (matched.length > 0) {
            const built = buildPatchForCommits(entry.sourceRepoPath, matched);
            if (built.diff) {
              capturedSnapshots.push({
                relPath: entry.relPath,
                branchName: entry.branchName,
                commits: built.commits,
                diffStat: built.diffStat,
                diff: built.diff,
                truncated: built.truncated,
                source: 'commit_grep',
              });
            }
          }
        }
        skippedRepos.push(entry.relPath);
        continue;
      }

      const mainStatus = runGit(['status', '--porcelain'], entry.sourceRepoPath);
      const mainDirty = filterNestedMirrorNoise(
        mainStatus.stdout ? mainStatus.stdout.split('\n') : [],
        entry.relPath,
        mirrorMap.repos
      );
      if (mainDirty.length > 0) {
        conflicts.push({
          repo: entry.relPath,
          reason: '项目主目录存在未提交改动，已跳过自动合并',
          details: mainDirty,
        });
        continue;
      }

      const aheadCheck = runGit(['rev-list', '--count', `HEAD..${entry.branchName}`], entry.sourceRepoPath);
      if (aheadCheck.ok && Number(aheadCheck.stdout.trim()) === 0) {
        skippedRepos.push(entry.relPath);
        continue;
      }

      // 线性历史合入：若主分支已推进，先在对应 Worktree 内将任务分支 rebase 到主分支最新 HEAD，
      // 再回主分支执行 git merge --ff-only，绝不产生 Merge Commit。
      const targetHeadRes = runGit(['rev-parse', 'HEAD'], entry.sourceRepoPath);
      const targetHead = targetHeadRes.ok ? targetHeadRes.stdout.trim() : '';
      const isLinearDescendant =
        Boolean(targetHead) &&
        runGit(['merge-base', '--is-ancestor', targetHead, entry.branchName], entry.sourceRepoPath).ok;

      if (!isLinearDescendant && options.verifiedHeads) {
        throw new BoardError('ACCEPTANCE_BLOCKED', '主分支已推进，请同步后重新验证。');
      }
      if (!isLinearDescendant) {
        if (!fs.existsSync(entry.worktreePath) || !targetHead) {
          conflicts.push({
            repo: entry.relPath,
            reason: '主分支已推进且未找到可用 Worktree 目录以执行 rebase，请手动变基后再使用 --ff-only 合入',
            details: `branch=${entry.branchName}`,
          });
          continue;
        }
        const rebaseRes = runGit(['rebase', targetHead], entry.worktreePath);
        if (!rebaseRes.ok) {
          runGit(['rebase', '--abort'], entry.worktreePath);
          conflicts.push({
            repo: entry.relPath,
            reason: '变基到主分支最新提交时出现冲突（已自动执行 git rebase --abort 保持现场干净）',
            details: rebaseRes.stderr || rebaseRes.stdout,
          });
          continue;
        }
      }

      const ffMergeRes = runGit(['merge', '--ff-only', options.verifiedHeads?.[index] || entry.branchName], entry.sourceRepoPath);
      if (!ffMergeRes.ok) {
        conflicts.push({
          repo: entry.relPath,
          reason: '无法快进合入主分支（要求线性历史，已跳过 merge commit）',
          details: ffMergeRes.stderr || ffMergeRes.stdout,
        });
      } else {
        mergedRepos.push(entry.relPath);
        if (targetHead) {
          const postLog = runGit(
            ['log', '--reverse', '--format=%H%x1f%s', `${targetHead}..HEAD`],
            entry.sourceRepoPath
          );
          const mergedCommits = postLog.ok ? parseCommitLogOutput(postLog.stdout) : [];
          if (mergedCommits.length > 0) {
            const built = buildPatchForCommits(entry.sourceRepoPath, mergedCommits);
            capturedSnapshots.push({
              relPath: entry.relPath,
              branchName: entry.branchName,
              commits: built.commits,
              diffStat: built.diffStat,
              diff: built.diff,
              truncated: built.truncated,
              source: 'merged_branch',
            });
          }
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return { mergedRepos, skippedRepos, conflicts, capturedSnapshots, cleanedUp: false };
  }

  let cleanedUp = false;
  if (doCleanup) {
    const childFirst = [...mirrorMap.repos].sort((a, b) => b.relPath.length - a.relPath.length);
    for (const entry of childFirst) {
      if (fs.existsSync(entry.worktreePath)) {
        const rmRes = runGit(['worktree', 'remove', entry.worktreePath], entry.sourceRepoPath);
        if (!rmRes.ok) {
          throw new BoardError(
            'WORKTREE_REMOVE_FAILED',
            `移除临时分支目录 (${entry.relPath}) 失败：${rmRes.stderr}`
          );
        }
      }
      if (doDeleteBranch) {
        runGit(['branch', '-d', entry.branchName], entry.sourceRepoPath);
      }
    }
    if (fs.existsSync(mirrorMap.rootWorktreeDir)) {
      try {
        fs.rmSync(mirrorMap.rootWorktreeDir, { recursive: true, force: false });
      } catch {}
    }
    cleanedUp = true;
  }

  return { mergedRepos, skippedRepos, conflicts, capturedSnapshots, cleanedUp };
}

export function isPathInsideDir(targetFilePath, rootWorktreeDir) {
  const realRoot = fs.existsSync(rootWorktreeDir)
    ? fs.realpathSync(rootWorktreeDir)
    : path.resolve(rootWorktreeDir);

  let probe = path.resolve(targetFilePath);
  const tailSegments = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tailSegments.unshift(path.basename(probe));
    probe = parent;
  }
  const realExisting = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
  const fullResolved = path.join(realExisting, ...tailSegments);

  const rel = path.relative(realRoot, fullResolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
