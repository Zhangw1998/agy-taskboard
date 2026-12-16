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
