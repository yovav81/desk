import test from 'node:test';
import assert from 'node:assert/strict';
import { supabaseDb } from '../db.mjs';

function fakeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const r = responses.shift() ?? { status: 200, json: [] };
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json };
  };
  return { calls, fetchImpl };
}
const make = (responses) => {
  const f = fakeFetch(responses);
  return { ...f, db: supabaseDb({ url: 'https://proj.supabase.example/', key: 'SERVICE-KEY', fetchImpl: f.fetchImpl }) };
};

test('every request carries the service key and targets /rest/v1', async () => {
  const { db, calls } = make([{ status: 200, json: [{ key: 'vapid_public', value: 'PUB' }] }]);
  assert.deepEqual(await db.getConfig(), { vapid_public: 'PUB' });
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://proj.supabase.example/rest/v1/push_config');
  assert.equal(calls[0].init.headers.apikey, 'SERVICE-KEY');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer SERVICE-KEY');
});

test('newRows asks for rows after the mark, for these securities, oldest first', async () => {
  const { db, calls } = make([{ status: 200, json: [{ id: 12, sec_id: 'MAYA:1', title: 't', published_at: null }] }]);
  const rows = await db.newRows('news', ['MAYA:1', 'QQ9.L'], 10);
  assert.equal(rows[0].id, 12);
  const p = calls[0].url.searchParams;
  assert.equal(calls[0].url.pathname, '/rest/v1/news');
  assert.equal(p.get('sec_id'), 'in.("MAYA:1","QQ9.L")');
  assert.equal(p.get('id'), 'gt.10');
  assert.equal(p.get('order'), 'id.asc');
  assert.equal(p.get('select'), 'id,sec_id,title,published_at,url');
});

test('maxId is 0 for an empty table', async () => {
  const { db } = make([{ status: 200, json: [] }]);
  assert.equal(await db.maxId('filings'), 0);
});

test('listMembers groups placed members by list', async () => {
  const { db, calls } = make([{ status: 200, json: [{ list_key: 'corp', sec_id: 'A' }, { list_key: 'eq', sec_id: 'B' }, { list_key: 'corp', sec_id: 'C' }] }]);
  assert.deepEqual(await db.listMembers(), { corp: ['A', 'C'], eq: ['B'] });
  assert.equal(calls[0].url.searchParams.get('status'), 'eq.ok');
});

test('getState maps list:source to a number', async () => {
  const { db } = make([{ status: 200, json: [{ list_key: 'corp', source: 'news', last_id: '42' }] }]);
  assert.deepEqual(await db.getState(), { 'corp:news': 42 });
});

test('setState upserts on the primary key', async () => {
  const { db, calls } = make([{ status: 201, json: null }]);
  await db.setState('corp', 'news', 42);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Prefer, 'resolution=merge-duplicates');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual([body[0].list_key, body[0].source, body[0].last_id], ['corp', 'news', 42]);
});

test('putConfig never overwrites an existing key', async () => {
  const { db, calls } = make([{ status: 201, json: null }]);
  await db.putConfig({ vapid_public: 'P', vapid_private: 'S' });
  assert.equal(calls[0].init.headers.Prefer, 'resolution=ignore-duplicates');
  assert.deepEqual(JSON.parse(calls[0].init.body), [{ key: 'vapid_public', value: 'P' }, { key: 'vapid_private', value: 'S' }]);
});

test('deleteSubscription addresses the row by its endpoint', async () => {
  const { db, calls } = make([{ status: 204, json: null }]);
  await db.deleteSubscription('https://push.example/send/a?b=1');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].url.searchParams.get('endpoint'), 'eq.https://push.example/send/a?b=1');
});

test('an HTTP error throws with the status and without the key or the response body', async () => {
  const { db } = make([{ status: 401, json: { message: 'secret detail' } }]);
  await assert.rejects(() => db.adminUids(), (e) => /HTTP 401/.test(e.message) && !/SERVICE-KEY|secret detail/.test(e.message));
});

test('every database request has a time limit', async () => {
  const { db, calls } = make([{ status: 200, json: [] }]);
  await db.subscriptions();
  assert.equal(calls[0].init.signal instanceof AbortSignal, true);
});

test('filings rows carry the document link and where they were filed', async () => {
  const { db, calls } = make([{ status: 200, json: [] }]);
  await db.newRows('filings', ['A'], 0);
  assert.equal(calls[0].url.searchParams.get('select'), 'id,sec_id,title,published_at,doc_url,source');
});

test('latestRows asks for the newest rows of these securities', async () => {
  const { db, calls } = make([{ status: 200, json: [{ id: 9 }] }]);
  assert.deepEqual(await db.latestRows('news', ['A', 'B'], 1), [{ id: 9 }]);
  const q = calls[0].url.searchParams;
  assert.deepEqual([q.get('sec_id'), q.get('order'), q.get('limit')], ['in.("A","B")', 'id.desc', '1']);
});

test('securityNames maps sec_id to name and asks nothing for an empty list', async () => {
  const { db, calls } = make([{ status: 200, json: [{ sec_id: 'A', name: 'Alpha' }] }]);
  assert.deepEqual(await db.securityNames([]), {});
  assert.equal(calls.length, 0);
  assert.deepEqual(await db.securityNames(['A']), { A: 'Alpha' });
  assert.equal(calls[0].url.pathname, '/rest/v1/securities');
});
