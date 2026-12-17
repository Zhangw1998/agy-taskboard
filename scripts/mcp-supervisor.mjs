#!/usr/bin/env node
/**
 * Thin persistent stdio supervisor for Taskboard's MCP server.
 * Keeps the Antigravity JSON-RPC pipe open continuously while transparently
 * hot-restarting `scripts/mcp-server.mjs` whenever backend `.mjs` files change.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchCodeChanges } from './lib/hot-reload.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INTERNAL_INIT_ID = '__tb_supervisor_replay_init__';

export function createJsonRpcFramer(onMessage) {
  let buffer = Buffer.alloc(0);
  let detectedContentLength = false;

  return {
    push(chunk) {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      while (buffer.length > 0) {
        const head = buffer.toString('utf8', 0, Math.min(buffer.length, 64));
        const headerMatch = head.match(/^Content-Length:\s*(\d+)\r\n/i);
        if (headerMatch) {
          detectedContentLength = true;
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) break;
          const bodyLen = Number(headerMatch[1]);
          const totalLen = headerEnd + 4 + bodyLen;
          if (buffer.length < totalLen) break;
          const bodyStr = buffer.toString('utf8', headerEnd + 4, totalLen);
          buffer = buffer.subarray(totalLen);
          try {
            const parsed = JSON.parse(bodyStr);
            onMessage(parsed, true);
          } catch {}
        } else {
          const nlIdx = buffer.indexOf('\n');
          if (nlIdx === -1) break;
          const line = buffer.toString('utf8', 0, nlIdx).trim();
          buffer = buffer.subarray(nlIdx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            onMessage(parsed, detectedContentLength);
          } catch {}
        }
      }
    },
    usesContentLength() {
      return detectedContentLength;
    },
  };
}

export function createMcpSupervisor({
  workerPath = path.join(__dirname, 'mcp-server.mjs'),
  workerArgs = process.argv.slice(2),
  watchTargets = [path.join(__dirname, 'mcp-server.mjs'), path.join(__dirname, 'lib')],
  inputStream = process.stdin,
  outputStream = process.stdout,
  stderrStream = process.stderr,
  debounceMs = 1200,
  pollIntervalMs = 5000,
  minUptimeMs = 1500,
  drainTimeoutMs = 8000,
  notifyOnReload = true,
  watch = true,
} = {}) {
  let child = null;
  let workerReady = false;
  let restarting = false;
  let reloadPending = false;
  let shuttingDown = false;
  let useContentLength = false;
  let savedInitializeMsg = null;
  let sawInitializedNotification = false;
  let consecutiveCrashes = 0;
  let reloadCount = 0;
  let drainTimer = null;
  let respawnTimer = null;
  let initReplayTimer = null;

  const inFlight = new Map();
  const pendingToWorker = [];

  function log(msg) {
    try {
      stderrStream?.write(`[taskboard-mcp-supervisor] ${msg}\n`);
    } catch {}
  }

  function writeToClient(obj) {
    if (shuttingDown || !outputStream) return;
    const json = JSON.stringify(obj);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      outputStream.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      outputStream.write(`${json}\n`);
    }
  }

  function writeToWorker(proc, obj) {
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false;
    try {
      proc.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function hasRequestId(msg) {
    return msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null;
  }

  function flushPendingQueue() {
    if (!workerReady || restarting || !child) return;
    while (pendingToWorker.length > 0 && workerReady && !restarting && child) {
      const nextMsg = pendingToWorker.shift();
      dispatchToActiveWorker(nextMsg);
    }
  }

  function dispatchToActiveWorker(msg) {
    if (!child || !workerReady || restarting) {
      pendingToWorker.push(msg);
      return;
    }
    if (hasRequestId(msg)) {
      inFlight.set(String(msg.id), msg);
    }
    const ok = writeToWorker(child, msg);
    if (!ok) {
      if (hasRequestId(msg)) inFlight.delete(String(msg.id));
      pendingToWorker.unshift(msg);
    }
  }

  function terminateChild(proc) {
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.kill('SIGTERM');
    } catch {}
    const killTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      } catch {}
    }, 2500);
    if (typeof killTimer.unref === 'function') killTimer.unref();
  }

  function spawnWorker(isReload = false) {
    if (shuttingDown) return;
    clearTimeout(initReplayTimer);

    const proc = spawn(process.execPath, [workerPath, ...workerArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    child = proc;

    const workerFramer = createJsonRpcFramer((msg) => {
      if (proc !== child) return;
      consecutiveCrashes = 0;

      if (hasRequestId(msg) && String(msg.id) === INTERNAL_INIT_ID) {
        clearTimeout(initReplayTimer);
        workerReady = true;
        restarting = false;
        if (isReload && notifyOnReload && sawInitializedNotification) {
          writeToClient({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
          writeToClient({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
        }
        flushPendingQueue();
        return;
      }

      if (hasRequestId(msg)) {
        inFlight.delete(String(msg.id));
      }
      writeToClient(msg);

      if (reloadPending && inFlight.size === 0) {
        performReload('drained');
      }
    });

    proc.stdout.on('data', (chunk) => {
      workerFramer.push(chunk);
    });
    proc.stderr.on('data', (chunk) => {
      try {
        stderrStream?.write(chunk);
      } catch {}
    });
    proc.on('error', (err) => {
      if (proc !== child) return;
      log(`worker spawn error: ${err.message}`);
    });
    proc.on('exit', (code, signal) => {
      if (proc !== child) return;
      child = null;
      workerReady = false;
      clearTimeout(initReplayTimer);
      if (shuttingDown) return;

      // Fail any orphaned in-flight requests so client never hangs
      if (inFlight.size > 0) {
        for (const [idKey, req] of inFlight.entries()) {
          writeToClient({
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: -32603,
              message: `Taskboard worker exited unexpectedly (code=${code}, signal=${signal}); please retry.`,
            },
          });
          inFlight.delete(idKey);
        }
      }

      consecutiveCrashes += 1;
      const backoffMs = Math.min(5000, 250 * 2 ** Math.min(consecutiveCrashes - 1, 4));
      log(`worker exited unexpectedly (code=${code}, signal=${signal}), respawning in ${backoffMs}ms`);
      clearTimeout(respawnTimer);
      respawnTimer = setTimeout(() => {
        spawnWorker(true);
      }, backoffMs);
      if (typeof respawnTimer.unref === 'function') respawnTimer.unref();
    });

    if (isReload && savedInitializeMsg) {
      workerReady = false;
      const replayInit = { ...savedInitializeMsg, id: INTERNAL_INIT_ID };
      writeToWorker(proc, replayInit);
      if (sawInitializedNotification) {
        writeToWorker(proc, { jsonrpc: '2.0', method: 'notifications/initialized' });
      }
      initReplayTimer = setTimeout(() => {
        if (proc !== child || workerReady) return;
        workerReady = true;
        restarting = false;
        flushPendingQueue();
      }, 2000);
      if (typeof initReplayTimer.unref === 'function') initReplayTimer.unref();
    } else {
      workerReady = true;
      restarting = false;
      if (isReload && notifyOnReload && sawInitializedNotification) {
        writeToClient({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        writeToClient({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
      }
      flushPendingQueue();
    }
  }

  function performReload(reason = 'file_change') {
    if (shuttingDown) return;
    clearTimeout(drainTimer);
    reloadPending = false;
    restarting = true;
    workerReady = false;
    reloadCount += 1;
    const oldChild = child;
    child = null;
    log(`hot-reloading MCP worker (#${reloadCount}, reason=${reason})`);
    terminateChild(oldChild);
    spawnWorker(true);
  }

  function requestReload(reason = 'file_change') {
    if (shuttingDown) return;
    if (inFlight.size === 0 && !restarting) {
      performReload(reason);
      return;
    }
    reloadPending = true;
    clearTimeout(drainTimer);
    drainTimer = setTimeout(() => {
      if (reloadPending && !shuttingDown) {
        performReload(`${reason}:drain_timeout`);
      }
    }, drainTimeoutMs);
    if (typeof drainTimer.unref === 'function') drainTimer.unref();
  }

  const clientFramer = createJsonRpcFramer((msg, usedCL) => {
    if (usedCL) useContentLength = true;
    if (msg?.method === 'initialize' && hasRequestId(msg)) {
      savedInitializeMsg = msg;
    } else if (msg?.method === 'notifications/initialized') {
      sawInitializedNotification = true;
    }
    dispatchToActiveWorker(msg);
  });

  const onInputData = (chunk) => {
    clientFramer.push(chunk);
  };
  const onInputEnd = () => {
    stop();
  };

  inputStream.on('data', onInputData);
  inputStream.on('end', onInputEnd);
  inputStream.on('close', onInputEnd);

  const watcher = watch
    ? watchCodeChanges({
        targets: watchTargets,
        ignoreNames: ['mcp-supervisor.mjs'],
        debounceMs,
        pollIntervalMs,
        minUptimeMs,
        onChange: () => requestReload('code_changed'),
      })
    : null;

  spawnWorker(false);

  function stop() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(drainTimer);
    clearTimeout(respawnTimer);
    clearTimeout(initReplayTimer);
    watcher?.close();
    inputStream.off('data', onInputData);
    inputStream.off('end', onInputEnd);
    inputStream.off('close', onInputEnd);
    const oldChild = child;
    child = null;
    terminateChild(oldChild);
  }

  return {
    reload: (reason = 'manual') => requestReload(reason),
    stop,
    getStats: () => ({
      reloadCount,
      inFlightCount: inFlight.size,
      queuedCount: pendingToWorker.length,
      workerPid: child?.pid || null,
    }),
  };
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();

if (isDirectEntry) {
  const supervisor = createMcpSupervisor();
  const exitCleanly = () => {
    supervisor.stop();
    process.exit(0);
  };
  process.on('SIGINT', exitCleanly);
  process.on('SIGTERM', exitCleanly);
}
