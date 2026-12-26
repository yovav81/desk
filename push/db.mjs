// The sender's view of the database: PostgREST with the service-role key
// (bypasses RLS — this module runs only in CI, never in the browser). Plain
// fetch, no client library. Error messages carry the HTTP status and nothing
// else: never the key, never a response body, never a subscription endpoint.

// `in.(...)` value list. Ids contain ':' ("MAYA:1630") and '.' ("QQ9.L"), which
// PostgREST reads as syntax unless each value is double-quoted.
export const inFilter = (ids) =>
  `in.(${ids.map((id) => `"${String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')})`;

// What the sender needs from each source table: enough to say what the item is
// and to open it (news.url / filings.doc_url).
const SELECTS = {
  news: 'id,sec_id,title,published_at,url',
  filings: 'id,sec_id,title,published_at,doc_url,source',
};

// No request may hang the workflow step it runs in.
const TIMEOUT_MS = 15000;

export function supabaseDb({ url, key, fetchImpl = fetch }) {
  const base = `${url.replace(/\/+$/, '')}/rest/v1`;
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };

  async function call(method, table, { params, body, prefer } = {}) {
    const qs = params ? `?${new URLSearchParams(params)}` : '';
    const res = await fetchImpl(`${base}/${table}${qs}`, {
      method,
      headers: prefer ? { ...headers, Prefer: prefer } : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${method} ${table} -> HTTP ${res.status}`);
    if (res.status === 204) return null;
    try {
      return await res.json();
    } catch {
      return null; // 201 with an empty body
    }
  }

  return {
    async getConfig() {
      const rows = await call('GET', 'push_config', { params: { select: 'key,value' } });
      return Object.fromEntries((rows || []).map((r) => [r.key, r.value]));
    },
    // Insert-if-absent, both rows in one request: a key pair is never half-written
    // and a second sender racing us cannot replace keys devices already trust.
    async putConfig(values) {
      await call('POST', 'push_config', {
        body: Object.entries(values).map(([k, value]) => ({ key: k, value })),
        prefer: 'resolution=ignore-duplicates',
      });
    },
    async listMembers() {
      const rows = await call('GET', 'list_members', { params: { select: 'list_key,sec_id', status: 'eq.ok' } });
      const out = {};
      for (const r of rows || []) if (r.sec_id != null) (out[r.list_key] ||= []).push(r.sec_id);
      return out;
    },
    async adminUids() {
      const rows = await call('GET', 'profiles', { params: { select: 'id', is_admin: 'is.true' } });
      return (rows || []).map((r) => r.id);
    },
    async subscriptions() {
      return (await call('GET', 'push_subscriptions', { params: { select: 'endpoint,user_uid,p256dh,auth,lists' } })) || [];
    },
    async deleteSubscription(endpoint) {
      await call('DELETE', 'push_subscriptions', { params: { endpoint: `eq.${endpoint}` } });
    },
    async getState() {
      const rows = await call('GET', 'push_state', { params: { select: 'list_key,source,last_id' } });
      return Object.fromEntries((rows || []).map((r) => [`${r.list_key}:${r.source}`, Number(r.last_id)]));
    },
    async setState(listKey, source, lastId) {
      await call('POST', 'push_state', {
        body: [{ list_key: listKey, source, last_id: lastId, updated_at: new Date().toISOString() }],
        prefer: 'resolution=merge-duplicates',
      });
    },
    async maxId(source) {
      const rows = await call('GET', source, { params: { select: 'id', order: 'id.desc', limit: '1' } });
      return rows?.[0]?.id ?? 0;
    },
    // Rows newer than the mark for these securities, OLDEST FIRST, so the mark
    // can advance to the last one handled even when a round is cut at the limit.
    async newRows(source, secIds, afterId) {
      return (await call('GET', source, {
        params: {
          select: SELECTS[source], sec_id: inFilter(secIds), id: `gt.${afterId}`,
          order: 'id.asc', limit: '500',
        },
      })) || [];
    },
    // The newest rows for these securities, regardless of any mark (test mode).
    async latestRows(source, secIds, limit) {
      return (await call('GET', source, {
        params: { select: SELECTS[source], sec_id: inFilter(secIds), order: 'id.desc', limit: String(limit) },
      })) || [];
    },
    async securityNames(secIds) {
      if (!secIds.length) return {};
      const rows = await call('GET', 'securities', { params: { select: 'sec_id,name', sec_id: inFilter(secIds) } });
      return Object.fromEntries((rows || []).map((r) => [r.sec_id, r.name]));
    },
  };
}
