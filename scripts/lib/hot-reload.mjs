import fs from 'node:fs';
import path from 'node:path';

/**
 * Collects all `.mjs` files under the given file/directory targets (non-recursive per dir).
 */
export function collectWatchedScriptFiles(targets = [], ignoreNames = []) {
  const ignoreSet = new Set(ignoreNames.map((n) => String(n)));
  const files = new Set();

  for (const target of targets) {
    if (!target) continue;
    const resolved = path.resolve(String(target));
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        if (!ignoreSet.has(path.basename(resolved))) {
          files.add(resolved);
        }
      } else if (st.isDirectory()) {
        const entries = fs.readdirSync(resolved, { withFileTypes: true });
        for (const ent of entries) {
          if (!ent.isFile() || !ent.name.endsWith('.mjs')) continue;
          if (ignoreSet.has(ent.name)) continue;
          files.add(path.join(resolved, ent.name));
        }
      }
    } catch {
      // Target may be temporarily absent during atomic update replacement.
    }
  }

  return [...files].sort();
}

/**
 * Computes a deterministic fingerprint from file size + mtimeMs across all watched scripts.
 */
export function computeCodeFingerprint(targets = [], ignoreNames = []) {
  const files = collectWatchedScriptFiles(targets, ignoreNames);
  if (files.length === 0) return '';
  const parts = [];
  for (const filePath of files) {
    try {
      const st = fs.statSync(filePath);
      parts.push(`${filePath}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      // Skip transient missing file
    }
  }
  return parts.join('\n');
}

/**
 * Watches a set of `.mjs` files/directories using both `fs.watch` (instant) and
 * a lightweight periodic mtime fingerprint poll (reliable across atomic renames / git pull).
 */
export function watchCodeChanges({
  targets = [],
  ignoreNames = [],
  debounceMs = 1200,
  pollIntervalMs = 5000,
  minUptimeMs = 2000,
  onChange,
} = {}) {
  const startedAt = Date.now();
  let lastFingerprint = computeCodeFingerprint(targets, ignoreNames);
  let closed = false;
  let debounceTimer = null;
  let cooldownTimer = null;
  const watchers = [];

  const check = () => {
    if (closed) return;
    const nextFingerprint = computeCodeFingerprint(targets, ignoreNames);
    if (!nextFingerprint || nextFingerprint === lastFingerprint) return;

    const elapsed = Date.now() - startedAt;
    if (elapsed < minUptimeMs) {
      clearTimeout(cooldownTimer);
      cooldownTimer = setTimeout(check, Math.max(100, minUptimeMs - elapsed + 100));
      if (typeof cooldownTimer.unref === 'function') cooldownTimer.unref();
      return;
    }

    const prevFingerprint = lastFingerprint;
    lastFingerprint = nextFingerprint;
    try {
      onChange?.({ prevFingerprint, nextFingerprint });
    } catch {}
  };

  const scheduleCheck = () => {
    if (closed) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(check, debounceMs);
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
  };

  const watchDirs = new Set();
  for (const target of targets) {
    if (!target) continue;
    const resolved = path.resolve(String(target));
    try {
      const st = fs.statSync(resolved);
      watchDirs.add(st.isDirectory() ? resolved : path.dirname(resolved));
    } catch {
      watchDirs.add(path.dirname(resolved));
    }
  }

  for (const dir of watchDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      const w = fs.watch(dir, (_eventType, filename) => {
        if (closed) return;
        const name = filename ? String(filename) : '';
        if (name && !name.endsWith('.mjs')) return;
        if (name && ignoreNames.includes(name)) return;
        scheduleCheck();
      });
      w.on('error', () => {});
      watchers.push(w);
    } catch {}
  }

  const pollTimer =
    pollIntervalMs > 0
      ? setInterval(() => {
          check();
        }, pollIntervalMs)
      : null;
  if (pollTimer && typeof pollTimer.unref === 'function') {
    pollTimer.unref();
  }

  return {
    getFingerprint: () => lastFingerprint,
    checkNow: () => check(),
    close() {
      closed = true;
      clearTimeout(debounceTimer);
      clearTimeout(cooldownTimer);
      if (pollTimer) clearInterval(pollTimer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {}
      }
      watchers.length = 0;
    },
  };
}
