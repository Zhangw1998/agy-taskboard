/**
 * Lightweight client for Antigravity's local ConversationService HTTP+JSON API.
 * Used to start a brand-new conversation inside a specific official project
 * (via `projectId`) even when Taskboard is opened in full-page or cross-project view.
 */

export function hasConversationServiceEnv(env = process.env) {
  return Boolean(
    String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
      String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim()
  );
}

export async function createProjectConversationViaApi(
  { projectId = '', title = '', model = '', prompt = '' } = {},
  env = process.env,
  fetchImpl = globalThis.fetch
) {
  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf) {
    throw new Error('ConversationService environment variables are not available.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is not available.');
  }

  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) {
    throw new Error('Missing official projectId for CreateConversation.');
  }

  const cleanTitle = String(title || '').trim();
  const cleanModel = String(model || '').trim();
  const cleanPrompt = String(prompt || '').trim();
  const url = `http://${lsAddr}/product.v1.ConversationService/CreateConversation`;
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrf,
  };

  const sendRequest = async (includeModel) => {
    const body = {
      projectId: cleanProjectId,
      ...(cleanTitle ? { title: cleanTitle } : {}),
      ...(includeModel && cleanModel ? { model: cleanModel } : {}),
      ...(cleanPrompt ? { prompt: [{ text: cleanPrompt }] } : {}),
    };
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, text, parsed };
  };

  let first = await sendRequest(true);
  if (!first.ok && cleanModel && /model|invalid|not found|unsupported/i.test(first.text || '')) {
    first = await sendRequest(false);
  }
  if (!first.ok) {
    const detail = first.parsed?.message || first.text || `HTTP ${first.status}`;
    throw new Error(`CreateConversation failed (${first.status}): ${String(detail).slice(0, 240)}`);
  }

  const convId = String(first.parsed?.conversation?.id || first.parsed?.id || '').trim();
  return {
    ok: true,
    conversationId: convId,
    projectId: cleanProjectId,
  };
}

let cachedLiveConvs = null;
let cachedLiveConvsAt = 0;
const LIVE_CONVS_TTL_MS = 4_000;

export function clearLiveConversationsCache() {
  cachedLiveConvs = null;
  cachedLiveConvsAt = 0;
}

/**
 * Queries Antigravity's ConversationService/ListConversations for live,
 * non-archived, top-level interactive conversations across all (or one) project.
 */
export async function listLiveConversationsViaApi(
  { pageSize = 100, projectId = '', force = false, maxPages = 3 } = {},
  env = process.env,
  fetchImpl = globalThis.fetch
) {
  if (!hasConversationServiceEnv(env) || typeof fetchImpl !== 'function') {
    return null;
  }
  const cleanProj = String(projectId || '').trim();
  const useCache = !cleanProj && !force && fetchImpl === globalThis.fetch;
  if (useCache && Array.isArray(cachedLiveConvs) && Date.now() - cachedLiveConvsAt < LIVE_CONVS_TTL_MS) {
    return cachedLiveConvs;
  }

  const lsAddr = String(env.ANTIGRAVITY_LS_ADDRESS).trim();
  const csrf = String(env.ANTIGRAVITY_CSRF_TOKEN).trim();
  const url = `http://${lsAddr}/product.v1.ConversationService/ListConversations`;
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrf,
  };

  const items = [];
  const seen = new Set();
  let pageToken = '';

  for (let page = 0; page < maxPages; page++) {
    const body = {
      pageSize: Math.min(Math.max(Number(pageSize) || 100, 1), 100),
      includeArchived: false,
      parentConversationId: '',
      ...(cleanProj ? { projectId: cleanProj } : {}),
      ...(pageToken ? { pageToken } : {}),
    };
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) {
      return null;
    }
    const parsed = await res.json();
    const list = Array.isArray(parsed?.conversations) ? parsed.conversations : [];
    for (const c of list) {
      const id = String(c?.id || '').trim();
      if (!id || seen.has(id)) continue;
      if (c?.annotations?.archived === true) continue;
      if (c?.metadata?.parentConversationId) continue;
      seen.add(id);
      const rawTitle = String(c?.annotations?.title || c?.state?.summary || '').replace(/\s+/g, ' ').trim();
      const updatedMs = Date.parse(String(c?.state?.updateTime || c?.metadata?.createTime || '')) || 0;
      items.push({
        id,
        projectId: String(c?.metadata?.projectId || '').trim(),
        title: rawTitle || `对话 ${id.slice(0, 8)}`,
        runState: String(c?.state?.runState || '').trim(),
        updatedAt: updatedMs,
      });
    }
    pageToken = String(parsed?.nextPageToken || '').trim();
    if (!pageToken || list.length === 0) break;
  }

  if (useCache) {
    cachedLiveConvs = items;
    cachedLiveConvsAt = Date.now();
  }
  return items;
}
