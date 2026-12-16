import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  deleteConnection,
  dispatchStandalonePrompt,
  getExternalItemDetail,
  getTriageSummary,
  hydrateExternalItem,
  listConnectorRemoteProjects,
  listConnectorsAndConnections,
  listExternalItems,
  prepareTriageDiagnoseDispatch,
  promoteExternalItemsToTask,
  readExternalAttachmentDataUrl,
  runDueConnectorSyncs,
  saveConnection,
  saveExternalItemDiagnosis,
  syncConnection,
  testConnectorConnection,
  recoverStaleDiagnosingItems,
  rewindTimestampCursor,
  updateExternalItemLocal,
  writebackExternalItems,
} from '../scripts/lib/connectors.mjs';
import { openBoardDb } from '../scripts/lib/db.mjs';
import { createTask, exportFullBackup, importFullBackup, uiMoveTaskStatus } from '../scripts/lib/state-machine.mjs';
import { buildAgentApiArgs, processStandaloneDispatches } from '../scripts/sidecar-dispatcher.mjs';

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64'
);

function createTempWorkspaceAndConnector() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-conn-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'repo-demo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const esmDir = path.join(dataDir, 'connectors', 'mock-tracker');
  fs.mkdirSync(esmDir, { recursive: true });

  fs.writeFileSync(
    path.join(esmDir, 'connector.json'),
    JSON.stringify(
      {
        id: 'mock-tracker',
        name: 'Mock Issue Tracker',
        version: '1.0.0',
        description: 'In-memory test tracker',
        type: 'esm',
        entry: 'index.mjs',
        capabilities: ['test', 'projects', 'sync', 'hydrate', 'attachments', 'users', 'status_map', 'writeback'],
        configSchema: [
          { key: 'apiBase', label: 'API URL', type: 'url', default: 'https://tracker.example.test' },
          { key: 'apiToken', label: 'API Token', type: 'secret', required: true, envFallback: ['TB_TEST_TRACKER_TOKEN'] },
        ],
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(esmDir, 'index.mjs'),
    `
const PNG = Buffer.from('${TINY_PNG_BYTES.toString('base64')}', 'base64');
let writebacks = [];
let remoteBugs = [
  {
    externalKey: 'BUG-101',
    title: 'Login button misaligned on narrow screen',
    descriptionRaw: '<p>Steps to reproduce<br/>Open login page</p><img src="/img/1.png"/>',
    severity: 'normal',
    module: 'auth',
    reporter: 'alice',
    assignee: 'bob',
    remoteStatus: 'open',
    remoteCreatedAt: '2026-12-10 10:00:00',
    remoteModifiedAt: '2026-12-15 09:00:00',
    attachmentCount: 1,
  },
  {
    externalKey: 'BUG-102',
    title: 'Already resolved issue',
    descriptionRaw: '<p>Old fixed bug</p>',
    severity: 'low',
    module: 'settings',
    reporter: 'carol',
    assignee: 'bob',
    remoteStatus: 'closed',
    remoteCreatedAt: '2026-12-01 08:00:00',
    remoteModifiedAt: '2026-12-14 08:00:00',
  },
  {
    externalKey: 'BUG-103',
    title: 'Checkout spinner never stops on timeout',
    descriptionRaw: '<p>Timeout leaves spinner running</p>',
    severity: 'critical',
    module: 'checkout',
    reporter: 'dave',
    assignee: 'erin',
    remoteStatus: 'open',
    remoteCreatedAt: '2026-12-12 10:00:00',
    remoteModifiedAt: '2026-12-15 10:30:00',
  },
];

export async function testConnection(config, { remoteProjectId }) {
  if (!config.apiToken) return { ok: false, error: 'Missing token' };
  return {
    ok: true,
    account: 'demo-user',
    projectCount: 2,
    workspaceVerified: Boolean(remoteProjectId),
    remoteProjectName: remoteProjectId === 'P-42' ? 'Demo App' : '',
  };
}

export async function listProjects(config) {
  if (!config.apiToken) throw new Error('Missing token');
  return [
    { id: 'P-42', name: 'Demo App' },
    { id: 'P-99', name: 'Other App' },
  ];
}

export async function getStatusMap() {
  return { open: '新建', in_progress: '处理中', resolved: '已解决', closed: '已关闭' };
}

export async function listUsers() {
  return [{ id: 'bob', name: 'Bob' }, { id: 'erin', name: 'Erin' }];
}

export async function listItems(config, { since }) {
  const list = since ? remoteBugs.filter((b) => b.remoteModifiedAt > since) : remoteBugs;
  return { items: list, hasMore: false };
}

export async function getItem(config, { externalKey }) {
  const found = remoteBugs.find((b) => b.externalKey === externalKey);
  if (!found) throw new Error('not found');
  return {
    item: found,
    attachments: externalKey === 'BUG-101' ? [{ sourceUrl: '/img/1.png', name: 'login.png' }] : [],
  };
}

export async function downloadAttachment() {
  return { bytes: PNG, contentType: 'image/png' };
}

export async function writeback(config, params) {
  writebacks.push(params);
  const found = remoteBugs.find((b) => b.externalKey === params.externalKey);
  if (found && params.status) found.remoteStatus = params.status;
  return { ok: true, remoteStatus: params.status || 'resolved', message: 'written back' };
}
`
  );

  // Also install a minimal CLI connector to verify CLI JSON-RPC protocol
  const cliDir = path.join(dataDir, 'connectors', 'cli-echo');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(
    path.join(cliDir, 'connector.json'),
    JSON.stringify({
      id: 'cli-echo',
      name: 'CLI Echo Tracker',
      version: '0.1.0',
      type: 'cli',
      command: [process.execPath, 'cli.mjs'],
      capabilities: ['test', 'sync'],
      configSchema: [{ key: 'token', label: 'Token', type: 'secret' }],
    })
  );
  fs.writeFileSync(
    path.join(cliDir, 'cli.mjs'),
    `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('end', () => {
  const req = JSON.parse(buf || '{}');
  if (req.method === 'testConnection') {
    process.stdout.write(JSON.stringify({ ok: true, data: { ok: true, account: 'cli-bot', message: req.config?.token || '' } }));
  } else {
    process.stdout.write(JSON.stringify({ ok: true, data: { items: [], hasMore: false } }));
  }
});
`
  );

  return { tmpDir, dataDir, workspaceDir };
}

test('pluggable connectors: discovery, secret masking, sync, hydrate, diagnose, promote, and human writeback', async (t) => {
  const { tmpDir, dataDir, workspaceDir } = createTempWorkspaceAndConnector();
  const { db } = openBoardDb(dataDir);
  t.after(() => {
    try {
      db.close();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Discover both ESM and CLI plugins
  const initial = listConnectorsAndConnections(db, dataDir);
  assert.equal(initial.plugins.length, 2);
  assert.deepEqual(
    initial.plugins.map((p) => p.id),
    ['cli-echo', 'mock-tracker']
  );

  // 2. CLI connector works with env: secret indirection
  process.env.TB_CLI_SECRET_DEMO = 'cli-secret-val';
  t.after(() => {
    delete process.env.TB_CLI_SECRET_DEMO;
  });
  const cliTest = await testConnectorConnection(db, dataDir, {
    pluginId: 'cli-echo',
    config: { token: 'env:TB_CLI_SECRET_DEMO' },
  });
  assert.equal(cliTest.ok, true);
  assert.equal(cliTest.account, 'cli-bot');
  assert.equal(cliTest.message, 'cli-secret-val');

  // 3. Save connection with secret -> masked for UI & preserved on subsequent edit with blank secret
  const conn = saveConnection(db, dataDir, {
    pluginId: 'mock-tracker',
    name: 'Demo Tracker',
    workspacePath: workspaceDir,
    remoteProjectId: 'P-42',
    remoteProjectName: 'Demo App',
    autoSyncMinutes: 15,
    config: { apiToken: 'super-secret-token-1234' },
  });
  assert.equal(conn.config.apiToken, '');
  assert.equal(conn.fieldStatus.apiToken.configured, true);
  assert.match(conn.fieldStatus.apiToken.masked, /^supe••••/);

  const updatedConn = saveConnection(db, dataDir, {
    id: conn.id,
    pluginId: 'mock-tracker',
    workspacePath: workspaceDir,
    remoteProjectId: 'P-42',
    autoSyncMinutes: 30,
    config: { apiToken: '' },
  });
  assert.equal(updatedConn.autoSyncMinutes, 30);
  assert.equal(updatedConn.fieldStatus.apiToken.configured, true);

  // 4. Test connection & list remote projects using saved secret
  const testRes = await testConnectorConnection(db, dataDir, { connectionId: conn.id });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.account, 'demo-user');
  assert.equal(testRes.workspaceVerified, true);

  const remoteProjs = await listConnectorRemoteProjects(db, dataDir, { connectionId: conn.id });
  assert.equal(remoteProjs.supported, true);
  assert.equal(remoteProjs.projects.length, 2);

  // 5. Sync items: open -> inbox, closed -> synced
  const syncRes = await syncConnection(db, dataDir, conn.id, { full: false });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.fetched, 3);
  assert.equal(syncRes.created, 3);

  const inboxList = listExternalItems(db, { workspacePath: workspaceDir, stage: 'inbox' });
  assert.equal(inboxList.items.length, 2);
  assert.equal(inboxList.counts.inbox, 2);
  assert.equal(inboxList.counts.synced, 1);

  const bug101 = inboxList.items.find((i) => i.externalKey === 'BUG-101');
  const bug103 = inboxList.items.find((i) => i.externalKey === 'BUG-103');
  assert.ok(bug101);
  assert.ok(bug103);

  // 6. Hydrate item + cache PNG attachment + read Data URL
  const hydrated = await hydrateExternalItem(db, dataDir, bug101.id);
  assert.equal(hydrated.item.isHydrated, true);
  assert.equal(hydrated.attachments.length, 1);
  assert.equal(hydrated.attachments[0].status, 'cached');
  assert.equal(hydrated.attachments[0].mimeType, 'image/png');
  assert.ok(fs.existsSync(hydrated.attachments[0].localPath));

  const imgData = readExternalAttachmentDataUrl(db, dataDir, hydrated.attachments[0].id);
  assert.equal(imgData.isImage, true);
  assert.ok(imgData.dataUrl.startsWith('data:image/png;base64,'));

  // 7. Update local repair note + dispatch Antigravity read-only diagnosis + save diagnosis
  updateExternalItemLocal(db, dataDir, bug101.id, { repairNote: 'Repro only on 360dp width' });
  const diagDispatch = prepareTriageDiagnoseDispatch(db, dataDir, { itemIds: [bug101.id] });
  assert.equal(diagDispatch.workspacePath, path.resolve(workspaceDir));
  assert.match(diagDispatch.prompt, /taskboard_triage_get/);
  assert.match(diagDispatch.prompt, /taskboard_triage_save_diagnosis/);

  const diagSaved = saveExternalItemDiagnosis(db, dataDir, {
    itemId: bug101.id,
    category: 'UI Layout',
    confidence: 88,
    suspectedFiles: ['src/LoginButton.tsx'],
    fixTrack: 'fast',
    riskLevel: 'low',
    rootCauseSummary: 'Button width overflows container padding on narrow viewport.',
    fixSteps: ['Constrain max-width on LoginButton', 'Add responsive snapshot check'],
    verification: 'npm test',
  });
  assert.equal(diagSaved.item.triageState, 'triaged');
  assert.equal(diagSaved.item.diagnosis.confidence, 88);

  // 8. Promote single item to Kanban task -> moves item to in_progress -> moving task to review makes item ready_writeback
  const promoted = promoteExternalItemsToTask(db, dataDir, { itemIds: [bug101.id] }, { createTaskFn: createTask });
  assert.equal(promoted.reused, false);
  assert.ok(promoted.taskId);

  const afterPromote = getExternalItemDetail(db, dataDir, bug101.id);
  assert.equal(afterPromote.item.linkedTaskId, promoted.taskId);
  assert.equal(afterPromote.item.effectiveStage, 'in_progress');

  uiMoveTaskStatus(db, { taskId: promoted.taskId, toStatus: 'review' });
  const readyDetail = getExternalItemDetail(db, dataDir, bug101.id);
  assert.equal(readyDetail.item.effectiveStage, 'ready_writeback');
  assert.equal(getTriageSummary(db).counts.ready_writeback, 1);

  // 9. Human writeback gate updates remote & local synced + writes audit comment on linked task
  const wb = await writebackExternalItems(db, dataDir, {
    itemIds: [bug101.id],
    status: 'resolved',
    comment: 'Fixed button width and verified.',
    markSynced: true,
  });
  assert.equal(wb.succeeded, 1);
  assert.equal(wb.failed, 0);

  const syncedDetail = getExternalItemDetail(db, dataDir, bug101.id);
  assert.equal(syncedDetail.item.effectiveStage, 'synced');
  assert.equal(syncedDetail.item.remoteStatus, 'resolved');
  const taskComments = db.prepare('SELECT body FROM comments WHERE task_id = ?').all(promoted.taskId);
  assert.ok(taskComments.some((c) => String(c.body).includes('BUG-101')));

  // 10. Batch promote multiple items into a single task
  const batchPromoted = promoteExternalItemsToTask(
    db,
    dataDir,
    { itemIds: [bug101.id, bug103.id] },
    { createTaskFn: createTask }
  );
  assert.ok(batchPromoted.taskId);
  assert.equal(getExternalItemDetail(db, dataDir, bug103.id).item.linkedTaskId, batchPromoted.taskId);

  // 11. Scheduled sync skips recently-synced connections and runs due ones
  const skipped = await runDueConnectorSyncs(db, dataDir, Date.now());
  assert.equal(skipped.length, 0);
  const due = await runDueConnectorSyncs(db, dataDir, Date.now() + 60 * 60_000);
  assert.equal(due.length, 1);
  assert.equal(due[0].ok, true);

  // 12. Delete connection cleans up cached items while keeping promoted Kanban task
  deleteConnection(db, conn.id);
  assert.equal(listExternalItems(db, { workspacePath: workspaceDir }).items.length, 0);
  const taskStillExists = db.prepare('SELECT id FROM tasks WHERE id = ?').get(promoted.taskId);
  assert.ok(taskStillExists);
});

test('connectors robustness: stale diagnosing auto-recovery, 1s cursor overlap, and backup-v10 secret stripping & restore', async (t) => {
  const { tmpDir, dataDir, workspaceDir } = createTempWorkspaceAndConnector();
  const { db } = openBoardDb(dataDir);
  t.after(() => {
    try {
      db.close();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. 1-second timestamp cursor rewind preserves space-separated & ISO formats
  assert.equal(rewindTimestampCursor('2026-12-15 10:30:00', 1000), '2026-12-15 10:29:59');
  assert.equal(rewindTimestampCursor('2026-12-15T10:30:00.000Z', 1000), '2026-12-15T10:29:59.000Z');

  // 2. Save connection, sync, and verify stale diagnosing auto-recovery (>20 min)
  const conn = saveConnection(db, dataDir, {
    pluginId: 'mock-tracker',
    name: 'Prod Tracker',
    workspacePath: workspaceDir,
    remoteProjectId: 'P-42',
    config: { apiToken: 'plain-secret-xyz987', safeEnvRef: 'env:TB_PUBLIC_ENV' },
  });
  await syncConnection(db, dataDir, conn.id, { full: true });
  const items = listExternalItems(db, { workspacePath: workspaceDir, stage: 'inbox' }).items;
  assert.equal(items.length, 2);
  const [first, second] = items;

  // Save diagnosis on second item, then put both into 'diagnosing' 25 minutes ago
  saveExternalItemDiagnosis(db, dataDir, {
    itemId: second.id,
    category: 'Timeout',
    confidence: 91,
    suspectedFiles: ['src/checkout.ts'],
    rootCauseSummary: 'Missing abort controller cleanup',
  });
  const staleTs = Date.now() - 25 * 60_000;
  db.prepare("UPDATE external_items SET triage_state = 'diagnosing', updated_at = ? WHERE id IN (?, ?)").run(
    staleTs,
    first.id,
    second.id
  );
  const recovered = recoverStaleDiagnosingItems(db, Date.now());
  assert.equal(recovered, 2);
  assert.equal(getExternalItemDetail(db, dataDir, first.id).item.triageState, 'inbox');
  assert.equal(getExternalItemDetail(db, dataDir, second.id).item.triageState, 'triaged');

  // 3.getTriageSummary exposes topItems for Overview Command Center closed-loop card
  const summary = getTriageSummary(db);
  assert.ok(Array.isArray(summary.topItems) && summary.topItems.length >= 2);
  assert.ok(summary.topItems.some((it) => it.diagnosis?.confidence === 91));

  // 4. Full backup v10 strips plain secrets, preserves env: refs, and safely disables stripped connections on restore into fresh DB
  db.prepare("UPDATE external_items SET triage_state = 'diagnosing' WHERE id = ?").run(first.id);
  const backup = exportFullBackup(db, { dataDir });
  assert.equal(backup.schema, 'taskboard-backup-v10');
  assert.equal(backup.externalConnections.length, 1);
  const exportedCfg = JSON.parse(backup.externalConnections[0].config_json);
  assert.equal(exportedCfg.apiToken, '');
  assert.equal(exportedCfg.safeEnvRef, 'env:TB_PUBLIC_ENV');
  assert.equal(backup.externalConnections[0].secrets_stripped, 1);
  assert.equal(JSON.stringify(backup).includes('plain-secret-xyz987'), false);

  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-restore-v10-'));
  const { db: db2 } = openBoardDb(freshDir);
  t.after(() => {
    try {
      db2.close();
    } catch {}
    fs.rmSync(freshDir, { recursive: true, force: true });
  });
  const preview = importFullBackup(db2, backup, { previewOnly: true });
  assert.equal(preview.connectionCount, 1);
  assert.equal(preview.externalItemCount, 3);

  const restored = importFullBackup(db2, backup, { previewOnly: false });
  assert.equal(restored.importedConnections, 1);
  assert.equal(restored.importedExternalItems, 3);
  const restoredConnRow = db2.prepare('SELECT enabled FROM external_connections WHERE id = ?').get(conn.id);
  assert.equal(restoredConnRow.enabled, 0, 'connection with stripped secret must restore disabled until re-authed');
  const restoredFirst = db2.prepare('SELECT triage_state FROM external_items WHERE id = ?').get(first.id);
  assert.equal(restoredFirst.triage_state, 'inbox', 'in-flight diagnosing item must reset to inbox/triaged on restore');
});

test('sidecar send-message and standalone triage dispatch always deliver with --as-user', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-as-user-'));
  const dataDir = path.join(tmpDir, 'data');
  const fakeAppData = path.join(tmpDir, 'agy-data');
  const convId = '11111111-2222-3333-4444-555555555555';
  fs.mkdirSync(path.join(fakeAppData, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(fakeAppData, 'conversations', `${convId}.db`), '');

  const fakeBin = path.join(tmpDir, 'fake-agentapi');
  const logFile = path.join(tmpDir, 'calls.jsonl');
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    { mode: 0o755 }
  );

  const prevAppData = process.env.ANTIGRAVITY_USER_DATA_DIR;
  const prevBin = process.env.AGENTAPI_BIN;
  process.env.ANTIGRAVITY_USER_DATA_DIR = fakeAppData;
  process.env.AGENTAPI_BIN = fakeBin;

  const { db } = openBoardDb(dataDir);
  t.after(() => {
    try {
      db.close();
    } catch {}
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_USER_DATA_DIR;
    else process.env.ANTIGRAVITY_USER_DATA_DIR = prevAppData;
    if (prevBin === undefined) delete process.env.AGENTAPI_BIN;
    else process.env.AGENTAPI_BIN = prevBin;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. buildAgentApiArgs uses --as-user for existing conversations
  const args = buildAgentApiArgs({
    action: 'send_message',
    target_conversation_id: convId,
    prompt: 'Fix issue #101',
  });
  assert.deepEqual(args, ['send-message', '--as-user', convId, 'Fix issue #101']);

  // 2. Standalone triage prompt routes through sidecar queue when heartbeat is active
  const now = Date.now();
  db.prepare(
    `INSERT INTO board_settings (key, value_json, updated_at)
     VALUES ('dispatcher_heartbeat', ?, ?)`
  ).run(JSON.stringify({ pid: process.pid, updatedAt: now, agentApiAvailable: true }), now);

  const queued = await dispatchStandalonePrompt(db, {
    workspacePath: tmpDir,
    targetConversationId: convId,
    title: '[AI分析] #101',
    prompt: 'Analyze issue #101',
  });
  assert.equal(queued.ok, true);
  assert.equal(queued.queued, true);
  assert.equal(queued.action, 'send_message');

  await processStandaloneDispatches(db);
  const row = db.prepare('SELECT status, error FROM standalone_dispatch_queue WHERE id = ?').get(queued.queueId);
  assert.equal(row.status, 'done');
  assert.equal(row.error, null);

  const calls = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(calls, [['send-message', '--as-user', convId, 'Analyze issue #101']]);
});

