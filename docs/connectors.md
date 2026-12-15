# Taskboard External Connector Protocol

Taskboard keeps its core repository 100% tracker-agnostic. You can connect any external issue/bug/work-item system (GitHub Issues, Jira, Linear, self-hosted trackers, etc.) by dropping a self-contained connector plugin into your local Taskboard data directory:

```text
~/.gemini/antigravity/plugin_data/taskboard/connectors/
  <plugin-id>/
    connector.json   # Manifest + dynamic Settings form schema
    index.mjs        # ESM implementation (or CLI command declared in connector.json)
```

## Security & Human Gate Guarantees

1. **Secrets stay local**: Fields with `"secret": true` (or `"type": "secret"`) are masked in the UI, stored only in the local SQLite database (or referenced as `env:VAR_NAME`), and never written to `.taskboard.json`.
2. **Strict human writeback gate**: Agents only receive read-only & local diagnosis MCP tools (`taskboard_triage_get`, `taskboard_triage_save_diagnosis`). Remote status updates and comments (`writeback`) are exclusively invoked from the UI after human confirmation.

## `connector.json` Manifest

```json
{
  "id": "my-tracker",
  "name": "My Issue Tracker",
  "version": "1.0.0",
  "description": "Pull issues into the Triage inbox and write back verified fixes.",
  "type": "esm",
  "entry": "index.mjs",
  "capabilities": ["test", "projects", "sync", "hydrate", "attachments", "users", "status_map", "writeback"],
  "remoteProjectLabel": "Remote Project / Repo",
  "remoteProjectPlaceholder": "e.g. owner/repo or project-id",
  "defaultWritebackStatus": "resolved",
  "defaultTerminalStatuses": ["resolved", "verified", "closed", "done"],
  "defaultRejectedStatuses": ["rejected", "wontfix", "cancelled"],
  "configSchema": [
    {
      "key": "apiBase",
      "label": "API Base URL",
      "type": "url",
      "default": "https://api.example.com",
      "placeholder": "https://api.example.com"
    },
    {
      "key": "token",
      "label": "Access Token",
      "type": "secret",
      "required": true,
      "envFallback": ["MY_TRACKER_TOKEN"],
      "help": "Enter a token directly or reference an environment variable via env:MY_TRACKER_TOKEN."
    }
  ]
}
```

### Supported `type` Modes

- **`"esm"`** (default): Loads `entry` (e.g. `index.mjs`) dynamically with mtime-based hot reload. Export named methods or `export default { ... }` or `export function createConnector({ manifest, pluginDir }) { ... }`.
- **`"cli"`**: Set `"type": "cli"` and `"command": ["python3", "connector.py"]` (or any executable). Taskboard writes `{"method","config","params"}` to stdin and expects `{"ok":true,"data":...}` on stdout. For `downloadAttachment`, return `{"bytesBase64":"...","contentType":"image/png"}`.

## Connector Methods

Only `testConnection` and `listItems` are required; implement additional methods matching your declared `capabilities`:

| Method | Signature | Expected Return |
| :--- | :--- | :--- |
| `testConnection` | `(config, { remoteProjectId })` | `{ ok, account?, projectCount?, workspaceVerified?, remoteProjectName?, message?, error? }` |
| `listProjects` | `(config)` | `[{ id, name, category?, status? }]` |
| `listItems` | `(config, { remoteProjectId, since, cursor, page, limit, full })` | `{ items: ExternalItem[], nextCursor?, hasMore? }` |
| `getItem` | `(config, { remoteProjectId, externalKey })` | `{ item: ExternalItem, attachments?: [{ sourceUrl, downloadUrl?, name?, mimeType? }] }` |
| `downloadAttachment` | `(config, { remoteProjectId, externalKey, sourceUrl, downloadUrl, attachment })` | `{ bytes: Buffer \| Uint8Array, contentType? }` |
| `listUsers` | `(config, { remoteProjectId })` | `[{ id, name, email? }]` |
| `getStatusMap` | `(config, { remoteProjectId, force })` | `{ [statusKey]: label }` |
| `writeback` | `(config, { remoteProjectId, externalKey, status?, comment?, assignee?, fields? })` | `{ ok: true, remoteStatus?, remoteStatusLabel?, message? }` |

### Standard `ExternalItem` Shape

```js
{
  externalKey: '10042',           // Required unique ID within the connection
  title: 'Crash when tapping ...',
  descriptionRaw: '<p>...</p>',   // Optional raw HTML / Markdown
  descriptionClean: '...',        // Optional plain text (auto-stripped if omitted)
  itemType: 'bug',                // 'bug' | 'issue' | 'story' | 'task'
  severity: 'normal',
  priority: 'high',
  module: 'checkout',
  reporter: 'alice',
  assignee: 'bob',
  remoteStatus: 'in_progress',
  remoteStatusLabel: 'In Progress',
  remoteCreatedAt: '2026-12-01 10:00:00',
  remoteModifiedAt: '2026-12-15 12:30:00',
  externalUrl: 'https://...',
  attachmentCount: 2,
}
```
