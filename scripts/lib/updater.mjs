import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BoardError } from './db.mjs';

const DEFAULT_REPO_URL = 'https://github.com/Zhangw1998/agy-taskboard';
const CHECK_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3500;

export function parseGitHubRepo(rawUrl) {
  const s = String(rawUrl || DEFAULT_REPO_URL).trim();
  const m = s.match(/github\.com[:/]([^/\s]+)\/([^/\s.#]+?)(?:\.git)?(?:\/|$)/i);
  if (m) {
    return { owner: m[1], repo: m[2], url: `https://github.com/${m[1]}/${m[2]}` };
  }
  return { owner: 'Zhangw1998', repo: 'agy-taskboard', url: DEFAULT_REPO_URL };
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function runGitLocal(args, cwd) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: err?.stdout ? String(err.stdout).trim() : '',
      stderr: err?.stderr ? String(err.stderr).trim() : String(err),
    };
  }
}

let cachedLocalPluginInfo = null;
let cachedLocalPluginKey = '';
let cachedLocalPluginAt = 0;

export function getLocalPluginInfo(pluginRoot) {
  const root = path.resolve(String(pluginRoot));
  const now = Date.now();
  if (cachedLocalPluginInfo && cachedLocalPluginKey === root && now - cachedLocalPluginAt < 60_000) {
    return { ...cachedLocalPluginInfo };
  }
  let manifest = { name: 'taskboard', version: '0.0.0', repository: DEFAULT_REPO_URL };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
    if (raw && typeof raw === 'object') {
      manifest = {
        name: String(raw.name || 'taskboard'),
        version: String(raw.version || '0.0.0'),
        repository:
          typeof raw.repository === 'string'
            ? raw.repository
            : raw.repository?.url || DEFAULT_REPO_URL,
      };
    }
  } catch {}

  const repoInfo = parseGitHubRepo(manifest.repository);
  const isGitRepo = fs.existsSync(path.join(root, '.git'));
  let currentSha = '';
  let currentBranch = '';
  if (isGitRepo) {
    const shaRes = runGitLocal(['rev-parse', '--short=12', 'HEAD'], root);
    if (shaRes.ok) currentSha = shaRes.stdout;
    const brRes = runGitLocal(['rev-parse', '--abbrev-ref', 'HEAD'], root);
    if (brRes.ok) currentBranch = brRes.stdout;
  }

  const info = {
    pluginRoot: root,
    name: manifest.name,
    currentVersion: manifest.version,
    currentSha,
    currentBranch,
    installMode: isGitRepo ? 'git' : 'copy',
    repository: repoInfo.url,
    owner: repoInfo.owner,
    repo: repoInfo.repo,
  };
  cachedLocalPluginInfo = info;
  cachedLocalPluginKey = root;
  cachedLocalPluginAt = now;
  return { ...info };
}

function readUpdateCache(db) {
  try {
    const row = db.prepare("SELECT value_json FROM board_settings WHERE key = 'updateStatus'").get();
    return row?.value_json ? JSON.parse(String(row.value_json)) : null;
  } catch {
    return null;
  }
}

function writeUpdateCache(db, statusObj) {
  try {
    db.prepare(
      `INSERT INTO board_settings (key, value_json, updated_at)
       VALUES ('updateStatus', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(JSON.stringify(statusObj), Date.now());
  } catch {}
}

export function getCachedUpdateStatus(db, pluginRoot) {
  const local = getLocalPluginInfo(pluginRoot);
  const cached = readUpdateCache(db);
  if (!cached) {
    return {
      ...local,
      checkedAt: null,
      latestVersion: local.currentVersion,
      latestSha: local.currentSha,
      hasUpdate: false,
      releaseUrl: local.repository,
      releaseNotes: '',
      tarballUrl: '',
      error: '',
    };
  }

  const versionAhead =
    cached.latestVersion && compareSemver(cached.latestVersion, local.currentVersion) > 0;
  const shaDiff =
    local.installMode === 'git' &&
    Boolean(cached.latestSha && local.currentSha && !String(cached.latestSha).startsWith(local.currentSha));

  return {
    ...cached,
    ...local,
    hasUpdate: Boolean(versionAhead || shaDiff),
  };
}

async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agy-taskboard-updater',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    return { ok: true, status: res.status, data: await res.json() };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err), data: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForPluginUpdate(db, pluginRoot, options = {}) {
  const local = getLocalPluginInfo(pluginRoot);
  const cached = readUpdateCache(db);
  const now = Date.now();

  if (!options.force && cached?.checkedAt && now - Number(cached.checkedAt) < CHECK_CACHE_TTL_MS) {
    return getCachedUpdateStatus(db, pluginRoot);
  }

  let latestVersion = local.currentVersion;
  let latestSha = local.currentSha;
  let releaseUrl = local.repository;
  let releaseNotes = '';
  let tarballUrl = `https://github.com/${local.owner}/${local.repo}/archive/refs/heads/main.tar.gz`;
  let error = '';

  const relRes = await fetchJsonWithTimeout(
    `https://api.github.com/repos/${local.owner}/${local.repo}/releases/latest`
  );
  if (relRes.ok && relRes.data?.tag_name) {
    latestVersion = String(relRes.data.tag_name).replace(/^v/i, '');
    releaseUrl = String(relRes.data.html_url || local.repository);
    releaseNotes = String(relRes.data.body || '').slice(0, 800);
    if (relRes.data.tarball_url) tarballUrl = String(relRes.data.tarball_url);
  } else {
    const commitRes = await fetchJsonWithTimeout(
      `https://api.github.com/repos/${local.owner}/${local.repo}/commits/main`
    );
    if (commitRes.ok && commitRes.data?.sha) {
      latestSha = String(commitRes.data.sha).slice(0, 12);
      releaseUrl = String(commitRes.data.html_url || `${local.repository}/commits/main`);
      releaseNotes = String(commitRes.data.commit?.message || '').slice(0, 400);
    } else {
      error =
        commitRes.error ||
        (commitRes.status ? `GitHub API 返回状态 ${commitRes.status}` : '无法连接 GitHub（离线或超时）');
    }
  }

  const versionAhead = compareSemver(latestVersion, local.currentVersion) > 0;
  const shaDiff =
    local.installMode === 'git' &&
    Boolean(latestSha && local.currentSha && !latestSha.startsWith(local.currentSha));

  const statusObj = {
    ...local,
    checkedAt: now,
    latestVersion,
    latestSha,
    hasUpdate: !error && Boolean(versionAhead || shaDiff),
    releaseUrl,
    releaseNotes,
    tarballUrl,
    error,
  };
  writeUpdateCache(db, statusObj);
  return statusObj;
}

function copyDirRecursiveSync(srcDir, dstDir, skipNames = new Set(['.git', 'node_modules'])) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, dstPath, skipNames);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export async function applyPluginUpdate(db, pluginRoot, options = {}) {
  const localBefore = getLocalPluginInfo(pluginRoot);
  const root = localBefore.pluginRoot;
  const localOverridePath = path.join(root, 'rules', 'AGENTS.local.md');
  const savedLocalOverride = fs.existsSync(localOverridePath)
    ? fs.readFileSync(localOverridePath, 'utf8')
    : null;

  try {
    if (localBefore.installMode === 'git') {
      const st = runGitLocal(['status', '--porcelain'], root);
      if (st.ok && st.stdout) {
        const blockingDirty = st.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .filter((l) => !l.endsWith('rules/AGENTS.local.md'));
        if (blockingDirty.length > 0) {
          throw new BoardError(
            'UPDATE_DIRTY_REPO',
            `插件目录存在未提交的本地修改（${blockingDirty.length} 处），已取消自动更新以保护本地改动。请先提交或清理后再更新。`,
            { dirtyFiles: blockingDirty }
          );
        }
      }

      const remote = String(options.remote || 'origin');
      const branch = String(options.branch || localBefore.currentBranch || 'main');
      const fetchRes = runGitLocal(['fetch', remote, branch], root);
      if (!fetchRes.ok) {
        throw new BoardError('UPDATE_FETCH_FAILED', `拉取远端更新失败：${fetchRes.stderr || '请检查网络连接'}`);
      }
      const pullRes = runGitLocal(['pull', '--ff-only', remote, branch], root);
      if (!pullRes.ok) {
        throw new BoardError(
          'UPDATE_PULL_FAILED',
          `快进合并更新失败（可能存在分叉提交）：${pullRes.stderr || '请手动执行 git pull'}`
        );
      }
    } else {
      const cached = getCachedUpdateStatus(db, root);
      const tarballUrl =
        options.tarballUrl ||
        cached.tarballUrl ||
        `https://github.com/${localBefore.owner}/${localBefore.repo}/archive/refs/heads/main.tar.gz`;
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-update-'));
      try {
        const tgzPath = path.join(tmpDir, 'release.tar.gz');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30000);
        try {
          const res = await fetch(tarballUrl, {
            headers: { 'User-Agent': 'agy-taskboard-updater' },
            signal: controller.signal,
          });
          if (!res.ok) {
            throw new BoardError('UPDATE_DOWNLOAD_FAILED', `下载更新包失败（HTTP ${res.status}）。`);
          }
          const buf = Buffer.from(await res.arrayBuffer());
          fs.writeFileSync(tgzPath, buf);
        } finally {
          clearTimeout(timer);
        }

        const extractDir = path.join(tmpDir, 'extracted');
        fs.mkdirSync(extractDir, { recursive: true });
        execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir], { stdio: ['ignore', 'pipe', 'pipe'] });

        const topEntries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory());
        const sourceRoot = topEntries.length === 1 ? path.join(extractDir, topEntries[0].name) : extractDir;
        if (!fs.existsSync(path.join(sourceRoot, 'plugin.json'))) {
          throw new BoardError('UPDATE_INVALID_ARCHIVE', '下载的更新包缺少 plugin.json，已中止替换。');
        }
        copyDirRecursiveSync(sourceRoot, root);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } finally {
    if (savedLocalOverride !== null) {
      fs.mkdirSync(path.dirname(localOverridePath), { recursive: true });
      fs.writeFileSync(localOverridePath, savedLocalOverride, 'utf8');
    }
  }

  cachedLocalPluginInfo = null;
  const localAfter = getLocalPluginInfo(root);
  const changed =
    localAfter.currentVersion !== localBefore.currentVersion ||
    (localAfter.currentSha && localAfter.currentSha !== localBefore.currentSha);

  const nextStatus = {
    ...localAfter,
    checkedAt: Date.now(),
    latestVersion: localAfter.currentVersion,
    latestSha: localAfter.currentSha,
    hasUpdate: false,
    releaseUrl: localAfter.repository,
    releaseNotes: '',
    tarballUrl: '',
    error: '',
  };
  writeUpdateCache(db, nextStatus);

  return {
    updated: true,
    changed,
    installMode: localAfter.installMode,
    previousVersion: localBefore.currentVersion,
    currentVersion: localAfter.currentVersion,
    previousSha: localBefore.currentSha,
    currentSha: localAfter.currentSha,
    restartRecommended: true,
    updateStatus: nextStatus,
    message: changed
      ? `已更新至 v${localAfter.currentVersion}${localAfter.currentSha ? ` (${localAfter.currentSha})` : ''}，后台服务将自动热重载，点击顶部「刷新界面」即可应用新页面。`
      : `当前已是最新版本 v${localAfter.currentVersion}${localAfter.currentSha ? ` (${localAfter.currentSha})` : ''}。`,
  };
}
