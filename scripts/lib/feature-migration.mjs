// The draft schema stored separate rows for verification contexts. Keep every
// observation, but never promote a context-specific pass to a feature-wide pass.
export function consolidateFeatureRows(rows) {
  const groups = new Map();
  const result = [];
  // Match SQLite's built-in NOCASE collation.
  const fold = value => value.replace(/[A-Z]/g, c => c.toLowerCase());
  for (const row of rows) {
    if (!Object.hasOwn(row, 'environment')) {
      result.push(row);
      continue;
    }
    const key = JSON.stringify([row.workspace_path, fold(row.module), fold(row.name)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
    const first = group[0];
    const ids = new Set();
    const priorChecks = [];
    const statuses = new Set();
    for (const row of group) {
      const data = JSON.parse(row.data);
      statuses.add(data.status);
      for (const id of data.taskIds) ids.add(id);
      for (const entry of [{ ...data, at: row.updated_at }, ...(data.history || [])]) {
        const { name, module, build, status, evidence, taskIds, at, origin } = entry;
        priorChecks.push({ name, module, build, status, evidence, taskIds, at, origin,
          context: entry.environment || row.environment });
      }
    }
    priorChecks.sort((a, b) => b.at - a.at);
    const latest = priorChecks[0];
    const review = statuses.size > 1 || statuses.has('available') || (group.length > 1 && statuses.has('unavailable'));
    const data = {
      name: first.name, module: first.module, taskIds: [...ids],
      status: review ? 'pending' : latest.status,
      evidence: review ? (statuses.has('unavailable') ? '旧记录含不可用结果，请核对后复验。' : '请核对原验收记录并复验。') : latest.evidence,
      build: review ? '' : latest.build, origin: 'migration', versions: {}, history: [], priorChecks,
    };
    result.push({ id: first.id, workspace_path: first.workspace_path, module: first.module, name: first.name,
      data: JSON.stringify(data), updated_at: first.updated_at, version: Number(first.version) + 1 });
  }
  return result;
}
