import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNotification, isQuietHour, runPush } from '../send.mjs';
import { inFilter } from '../db.mjs';

const DAY = Date.UTC(2026, 11, 27, 10, 0, 0); // 12:00 in Israel (winter, UTC+2)
const iso = (ms) => new Date(ms).toISOString();

// An in-memory stand-in for the database layer, same interface as db.mjs.
function fakeDb(over = {}) {
  const db = {
    config: {}, state: {}, deleted: [],
    members: { corp: ['S1', 'S2'], eq: ['E1'] },
    admins: ['admin-1'],
    subs: [{ endpoint: 'https://push.example/a', user_uid: 'admin-1', p256dh: 'P', auth: 'A', lists: ['eq', 'corp'] }],
    rows: { news: [], filings: [] },
    ...over,
  };
  return Object.assign(db, {
    getConfig: async () => ({ ...db.config }),
    putConfig: async (rows) => { for (const [k, v] of Object.entries(rows)) if (!(k in db.config)) db.config[k] = v; },
    listMembers: async () => db.members,
    adminUids: async () => db.admins,
    subscriptions: async () => db.subs,
    deleteSubscription: async (endpoint) => { db.deleted.push(endpoint); },
    getState: async () => ({ ...db.state }),
    setState: async (list, source, id) => { db.state[`${list}:${source}`] = id; },
    maxId: async (source) => Math.max(0, ...db.rows[source].map((r) => r.id)),
    newRows: async (source, ids, after) =>
      db.rows[source].filter((r) => ids.includes(r.sec_id) && r.id > after).sort((a, b) => a.id - b.id),
  });
}
function recorder(status = 201) {
  const sent = [];
  const send = async ({ subscription, payload }) => {
    sent.push({ endpoint: subscription.endpoint, ...JSON.parse(payload.toString('utf8')) });
    return { status: typeof status === 'function' ? status(subscription) : status };
  };
  return { sent, send };
}
const news = (id, sec_id, title, ageH = 1) => ({ id, sec_id, title, published_at: iso(DAY - ageH * 3600e3) });
const marked = { 'corp:news': 10, 'corp:filings': 10, 'eq:news': 10, 'eq:filings': 10 };

test('quiet hours are 00:00–07:00 Israel time, winter and summer', () => {
  assert.equal(isQuietHour(new Date('2026-12-26T22:30:00Z')), true);  // 00:30 IST
  assert.equal(isQuietHour(new Date('2026-12-27T04:59:00Z')), true);  // 06:59
  assert.equal(isQuietHour(new Date('2026-12-27T05:00:00Z')), false); // 07:00
  assert.equal(isQuietHour(new Date('2026-12-26T21:59:00Z')), false); // 23:59
  assert.equal(isQuietHour(new Date('2026-07-01T21:30:00Z')), true);  // 00:30 IDT
  assert.equal(isQuietHour(new Date('2026-07-01T04:30:00Z')), false); // 07:30 IDT
});

test('notification text: counts, Hebrew singular/plural, three titles at most', () => {
  const n = buildNotification('corp', {
    news: [{ title: 'א' }, { title: 'ב' }, { title: 'ג' }], filings: [{ title: 'ד' }, { title: 'ה' }],
  });
  assert.deepEqual(n, { title: 'CORP — 3 כותרות, 2 דיווחים', body: 'א\nב\nג', tag: 'gold-corp', url: '/?tab=list:corp' });
  assert.equal(buildNotification('eq', { news: [{ title: 'א' }], filings: [] }).title, 'EQ — כותרת אחת');
  assert.equal(buildNotification('eq', { news: [], filings: [{ title: 'ד' }] }).title, 'EQ — דיווח אחד');
});

test('notification titles are cut to a readable length', () => {
  const n = buildNotification('eq', { news: [{ title: 'ט'.repeat(300) }], filings: [] });
  assert.equal(n.body.length, 90);
  assert.equal(n.body.endsWith('…'), true);
});

test('first run sets the marks and sends nothing', async () => {
  const db = fakeDb({ rows: { news: [news(40, 'S1', 'old')], filings: [{ id: 7, sec_id: 'S1', title: 'f', published_at: iso(DAY) }] } });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.deepEqual(sent, []);
  assert.deepEqual(db.state, { 'corp:news': 40, 'corp:filings': 7, 'eq:news': 40, 'eq:filings': 7 });
});

test('new items go out as ONE notification per list and the marks advance', async () => {
  const db = fakeDb({ state: { ...marked }, rows: {
    news: [news(11, 'S1', 'כותרת א'), news(12, 'S2', 'כותרת ב'), news(13, 'E1', 'eq headline')],
    filings: [{ id: 15, sec_id: 'S2', title: 'דוח מיידי', published_at: iso(DAY - 60e3) }] } });
  const { sent, send } = recorder();
  const out = await runPush({ db, send, now: DAY });
  assert.deepEqual(sent.map((s) => [s.title, s.tag]), [['CORP — 2 כותרות, דיווח אחד', 'gold-corp'], ['EQ — כותרת אחת', 'gold-eq']]);
  assert.deepEqual(db.state, { 'corp:news': 12, 'corp:filings': 15, 'eq:news': 13, 'eq:filings': 10 });
  assert.deepEqual(out.corp, { items: 3, sent: 1, failed: 0, removed: 0, quiet: false, codes: { 201: 1 } });
});

test('newest titles lead the notification body', async () => {
  const db = fakeDb({ state: { ...marked }, members: { corp: ['S1'] },
    rows: { news: [news(11, 'S1', 'ישן', 5), news(12, 'S1', 'חדש', 1)], filings: [] } });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.equal(sent[0].body, 'חדש\nישן');
});

test('during quiet hours nothing is sent and the marks stay, so the morning round delivers', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'לילה')], filings: [] } });
  const night = Date.UTC(2026, 11, 26, 23, 0, 0); // 01:00 Israel
  db.rows.news[0].published_at = iso(night - 600e3);
  const { sent, send } = recorder();
  const out = await runPush({ db, send, now: night });
  assert.deepEqual(sent, []);
  assert.equal(db.state['corp:news'], 10);
  assert.equal(out.corp.quiet, true);
  await runPush({ db, send, now: night + 7 * 3600e3 }); // 08:00
  assert.equal(sent.length, 1);
  assert.equal(db.state['corp:news'], 11);
});

test('items older than 24 hours are skipped silently and the mark still advances', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'ארכיון', 30)], filings: [] } });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.deepEqual(sent, []);
  assert.equal(db.state['corp:news'], 11);
});

test('an item with no date is treated as new', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [{ id: 11, sec_id: 'S1', title: 'בלי תאריך', published_at: null }], filings: [] } });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.equal(sent.length, 1);
});

test('a device only gets the lists it asked for', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c'), news(12, 'E1', 'e')], filings: [] } });
  db.subs[0].lists = ['eq'];
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.deepEqual(sent.map((s) => s.tag), ['gold-eq']);
  assert.equal(db.state['corp:news'], 11); // nobody to tell: the mark moves on
});

test('a subscription that does not belong to an admin is ignored', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c')], filings: [] } });
  db.subs.push({ endpoint: 'https://push.example/x', user_uid: 'someone-else', p256dh: 'P', auth: 'A', lists: ['corp'] });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.deepEqual(sent.map((s) => s.endpoint), ['https://push.example/a']);
});

test('a subscription the push service says is gone (404/410) is deleted', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c')], filings: [] } });
  const { send } = recorder(410);
  const out = await runPush({ db, send, now: DAY });
  assert.deepEqual(db.deleted, ['https://push.example/a']);
  assert.equal(db.state['corp:news'], 11);
  assert.deepEqual([out.corp.sent, out.corp.failed, out.corp.removed], [0, 0, 1]);
});

test('when every send fails for another reason the mark stays, so the next round retries', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c')], filings: [] } });
  const { send } = recorder(500);
  const out = await runPush({ db, send, now: DAY });
  assert.equal(db.state['corp:news'], 10);
  assert.deepEqual(db.deleted, []);
  assert.deepEqual([out.corp.sent, out.corp.failed], [0, 1]);
});

test('one device failing does not hold back the others', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c')], filings: [] } });
  db.subs.push({ endpoint: 'https://push.example/b', user_uid: 'admin-1', p256dh: 'P', auth: 'A', lists: ['corp'] });
  const { send } = recorder((s) => (s.endpoint.endsWith('/a') ? 500 : 201));
  const out = await runPush({ db, send, now: DAY });
  assert.equal(db.state['corp:news'], 11);
  assert.deepEqual([out.corp.sent, out.corp.failed], [1, 1]);
});

test('the VAPID key pair is created once and then reused', async () => {
  const db = fakeDb();
  const { send } = recorder();
  await runPush({ db, send, now: DAY });
  const first = { ...db.config };
  await runPush({ db, send, now: DAY });
  assert.deepEqual(db.config, first);
  assert.equal(Buffer.from(first.vapid_public, 'base64url').length, 65);
  assert.equal(Buffer.from(first.vapid_private, 'base64url').length, 32);
});

test('test mode sends one notification to every admin device and touches no marks', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c')], filings: [] } });
  const { sent, send } = recorder();
  const out = await runPush({ db, send, now: Date.UTC(2026, 11, 26, 23, 0, 0), test: true });
  assert.deepEqual(sent.map((s) => [s.title, s.tag]), [['GOLD — בדיקת התראות', 'gold-test']]);
  assert.deepEqual(db.state, marked);
  assert.deepEqual(out.test, { items: 0, sent: 1, failed: 0, removed: 0, quiet: false, codes: { 201: 1 } });
});

test('inFilter quotes every id (ids contain ":" and ".")', () => {
  assert.equal(inFilter(['MAYA:1630', 'QQ9.L', 'a"b']), 'in.("MAYA:1630","QQ9.L","a\\"b")');
});

test('the result says which HTTP statuses the push services answered with', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c')], filings: [] } });
  db.subs.push({ endpoint: 'https://push.example/b', user_uid: 'admin-1', p256dh: 'P', auth: 'A', lists: ['corp'] });
  const { send } = recorder((sub) => (sub.endpoint.endsWith('/a') ? 403 : 201));
  const out = await runPush({ db, send, now: DAY });
  assert.deepEqual(out.corp.codes, { 201: 1, 403: 1 });
});

test('a list with nothing sent reports no statuses', async () => {
  const db = fakeDb({ state: { ...marked } });
  const { send } = recorder();
  const out = await runPush({ db, send, now: DAY });
  assert.deepEqual(out.corp, { items: 0, sent: 0, failed: 0, removed: 0, quiet: false, codes: {} });
});
