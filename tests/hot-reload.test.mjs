import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { computeCodeFingerprint, watchCodeChanges } from '../scripts/lib/hot-reload.mjs';
import { createJsonRpcFramer, createMcpSupervisor } from '../scripts/mcp-supervisor.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-hot-reload-'));
test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('watchCodeChanges detects real .mjs edits and ignores unrelated files', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'watch-'));
  const scriptFile = path.join(dir, 'sample.mjs');
  const txtFile = path.join(dir, 'notes.txt');
  fs.writeFileSync(scriptFile, 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(txtFile, 'hello\n', 'utf8');

  const fpBefore = computeCodeFingerprint([dir]);
  assert.ok(fpBefore.includes('sample.mjs'));
  assert.ok(!fpBefore.includes('notes.txt'));

  let changes = 0;
  const watcher = watchCodeChanges({
    targets: [dir],
    debounceMs: 80,
    pollIntervalMs: 120,
    minUptimeMs: 0,
    onChange: () => {
      changes += 1;
    },
  });

  try {
    fs.writeFileSync(txtFile, 'changed txt should not trigger\n', 'utf8');
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(changes, 0);

    fs.writeFileSync(scriptFile, 'export const v = 2; // updated\n', 'utf8');
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(changes, 1);
  } finally {
    watcher.close();
  }
});

test('MCP supervisor hot-restarts child worker seamlessly on code change without dropping client stream', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'sup-'));
  const workerFile = path.join(dir, 'mock-worker.mjs');

  const writeWorkerSource = (ver) => {
    fs.writeFileSync(
      workerFile,
      `
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { version: '${ver}' } } }) + '\\n');
    } else if (msg.method === 'ping') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { version: '${ver}', pid: process.pid } }) + '\\n');
    }
  }
});
`,
      'utf8'
    );
  };

  writeWorkerSource('v1');

  const clientToSup = new PassThrough();
  const supToClient = new PassThrough();
  const stderrSink = new PassThrough();
  const received = [];
  const waiters = [];

  const framer = createJsonRpcFramer((msg) => {
    received.push(msg);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].predicate(msg)) {
        const w = waiters.splice(i, 1)[0];
        w.resolve(msg);
      }
    }
  });
  supToClient.on('data', (chunk) => framer.push(chunk));

  const waitForMsg = (predicate, timeoutMs = 4000) => {
    const existing = received.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for JSON-RPC message')), timeoutMs);
      waiters.push({
        predicate,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };

  const sendFramed = (obj) => {
    const json = JSON.stringify(obj);
    const frame = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
    clientToSup.write(frame);
  };

  const sup = createMcpSupervisor({
    workerPath: workerFile,
    workerArgs: [],
    watchTargets: [workerFile],
    inputStream: clientToSup,
    outputStream: supToClient,
    stderrStream: stderrSink,
    debounceMs: 100,
    pollIntervalMs: 150,
    minUptimeMs: 50,
    notifyOnReload: true,
    watch: true,
  });

  try {
    sendFramed({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const initReply = await waitForMsg((m) => m.id === 1);
    assert.equal(initReply.result.serverInfo.version, 'v1');

    sendFramed({ jsonrpc: '2.0', method: 'notifications/initialized' });
    sendFramed({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} });
    const ping1 = await waitForMsg((m) => m.id === 2);
    assert.equal(ping1.result.version, 'v1');
    const pid1 = ping1.result.pid;

    // Modify worker source on disk to trigger automatic hot-reload
    writeWorkerSource('v2');

    // Wait for supervisor to notify client that worker reloaded
    await waitForMsg((m) => m.method === 'notifications/tools/list_changed', 5000);
    assert.equal(sup.getStats().reloadCount, 1);

    // Next request on the SAME open stream seamlessly hits v2 in a new child PID
    sendFramed({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} });
    const ping2 = await waitForMsg((m) => m.id === 3);
    assert.equal(ping2.result.version, 'v2');
    assert.notEqual(ping2.result.pid, pid1);
  } finally {
    sup.stop();
  }
});

test('mcp_config points to mcp-supervisor and mcp-server exposes uiVersion + get_ui_html', async () => {
  const mcpCfg = JSON.parse(fs.readFileSync(path.resolve('mcp_config.json'), 'utf8'));
  assert.ok(
    mcpCfg.mcpServers.board.args.some((a) => String(a).includes('mcp-supervisor.mjs')),
    'mcp_config.json should launch mcp-supervisor.mjs'
  );

  const dbDir = fs.mkdtempSync(path.join(root, 'mcp-ui-ver-'));
  process.env.TASKBOARD_DATA_DIR = dbDir;
  const { handleToolCall, getUiBuildVersion } = await import('../scripts/mcp-server.mjs');
  const expectedVer = getUiBuildVersion();
  assert.ok(expectedVer && expectedVer !== '0:0:0');

  const pollRes = await handleToolCall('taskboard_ui_action', { action: 'poll_digest', payload: {} });
  const pollJson = JSON.parse(pollRes.content[0].text);
  assert.equal(pollJson.uiVersion, expectedVer);

  const htmlRes = await handleToolCall('taskboard_ui_action', { action: 'get_ui_html', payload: {} });
  const htmlJson = JSON.parse(htmlRes.content[0].text);
  assert.equal(htmlJson.uiVersion, expectedVer);
  assert.match(htmlJson.html, /uiHotReloadBar/);
  assert.match(htmlJson.html, /btnHotReloadUiNow/);
});
