import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  deleteConnection,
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
  updateExternalItemLocal,
  writebackExternalItems,
} from '../scripts/lib/connectors.mjs';
import { openBoardDb } from '../scripts/lib/db.mjs';
import { createTask, uiMoveTaskStatus } from '../scripts/lib/state-machine.mjs';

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
