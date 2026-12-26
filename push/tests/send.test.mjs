import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PER_ROUND, buildItemNotification, buildMoreNotification, isQuietHour, runPush } from '../send.mjs';
import { inFilter } from '../db.mjs';

const DAY = Date.UTC(2026, 11, 27, 10, 0, 0); // 12:00 in Israel (winter, UTC+2)
const iso = (ms) => new Date(ms).toISOString();

// An in-memory stand-in for the database layer, same interface as db.mjs.
function fakeDb(over = {}) {
  const db = {
    config: {}, state: {}, deleted: [],
    members: { corp: ['S1', 'S2'], eq: ['E1'] },
    names: { S1: 'מליסרון בע"מ', S2: 'אמות השקעות', E1: 'Zedcorp' },
    admins: ['admin-1'],
    subs: [{ endpoint: 'https://push.example/a', user_uid: 'admin-1', p256dh: 'P', auth: 'A', lists: ['eq', 'corp'] }],
    rows: { news: [], filings: [] },
    ...over,
  };
  const forIds = (source, ids) => db.rows[source].filter((r) => ids.includes(r.sec_id));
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
    newRows: async (source, ids, after) => forIds(source, ids).filter((r) => r.id > after).sort((a, b) => a.id - b.id),
    latestRows: async (source, ids, limit) => forIds(source, ids).sort((a, b) => b.id - a.id).slice(0, limit),
    securityNames: async (ids) => Object.fromEntries(ids.filter((i) => db.names[i]).map((i) => [i, db.names[i]])),
  });
}
function recorder(status = 201) {
  const sent = [];
  const send = async ({ subscription, payload }) => {
    const code = typeof status === 'function' ? status(subscription) : status;
    sent.push({ endpoint: subscription.endpoint, ...JSON.parse(payload.toString('utf8')) });
    return { status: code };
  };
  return { sent, send };
}
const news = (id, sec_id, title, ageH = 1) =>
  ({ id, sec_id, title, published_at: iso(DAY - ageH * 3600e3), url: `https://news.example/a/${id}` });
const filing = (id, sec_id, title, source = 'maya', ageH = 1) =>
  ({ id, sec_id, title, source, published_at: iso(DAY - ageH * 3600e3), doc_url: `https://files.example/d/${id}.pdf` });
const marked = { 'corp:news': 10, 'corp:filings': 10, 'eq:news': 10, 'eq:filings': 10 };

test('quiet hours are 00:00–07:00 Israel time, winter and summer', () => {
  assert.equal(isQuietHour(new Date('2026-12-26T22:30:00Z')), true);  // 00:30 IST
  assert.equal(isQuietHour(new Date('2026-12-27T04:59:00Z')), true);  // 06:59
  assert.equal(isQuietHour(new Date('2026-12-27T05:00:00Z')), false); // 07:00
  assert.equal(isQuietHour(new Date('2026-12-26T21:59:00Z')), false); // 23:59
  assert.equal(isQuietHour(new Date('2026-07-01T21:30:00Z')), true);  // 00:30 IDT
  assert.equal(isQuietHour(new Date('2026-07-01T04:30:00Z')), false); // 07:30 IDT
});

test('a headline becomes: company name, the headline, and a tap that opens the article itself', () => {
  assert.deepEqual(buildItemNotification('corp', 'news', news(42, 'S1', 'מליסרון רוכשת קניון'), 'מליסרון בע"מ'), {
    title: 'מליסרון בע"מ', body: 'מליסרון רוכשת קניון', tag: 'gold-news-42', url: 'https://news.example/a/42',
  });
});

test('a filing says where it was filed and opens the document itself', () => {
  assert.deepEqual(buildItemNotification('corp', 'filings', filing(7, 'S1', 'דוח מיידי על אירוע'), 'מליסרון בע"מ'), {
    title: 'מליסרון בע"מ · מאיה', body: 'דוח מיידי על אירוע', tag: 'gold-filings-7', url: 'https://files.example/d/7.pdf',
  });
  assert.equal(buildItemNotification('eq', 'filings', filing(8, 'E1', 'דוח רבעוני (10-Q)', 'sec'), 'Zedcorp').title, 'Zedcorp · SEC');
});

test('an item without a usable link opens the list in GOLD instead', () => {
  const noUrl = { ...news(1, 'S1', 'x'), url: null };
  const bad = { ...news(2, 'S1', 'x'), url: 'javascript:alert(1)' };
  const huge = { ...news(3, 'S1', 'x'), url: `https://news.example/${'a'.repeat(2000)}` };
  for (const row of [noUrl, bad, huge]) {
    assert.equal(buildItemNotification('corp', 'news', row, 'n').url, '/?tab=list:corp');
  }
});

test('a company with no name on file falls back to the list name', () =>
  assert.equal(buildItemNotification('corp', 'news', news(1, 'S9', 'x'), undefined).title, 'CORP'));

test('a very long headline is cut to a readable length', () => {
  const n = buildItemNotification('eq', 'news', news(1, 'E1', 'ט'.repeat(400)), 'Zedcorp');
  assert.equal(n.body.length, 180);
  assert.equal(n.body.endsWith('…'), true);
});

test('the overflow notification counts the rest and opens the list', () => {
  assert.deepEqual(buildMoreNotification('corp', 14), {
    title: 'CORP — עוד 14 פריטים חדשים', body: 'לחץ לפתיחת הרשימה ב־GOLD', tag: 'gold-corp-more', url: '/?tab=list:corp',
  });
  assert.equal(buildMoreNotification('eq', 1).title, 'EQ — עוד פריט חדש אחד');
});

test('first run sets the marks and sends nothing', async () => {
  const db = fakeDb({ rows: { news: [news(40, 'S1', 'old')], filings: [filing(7, 'S1', 'f')] } });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.deepEqual(sent, []);
  assert.deepEqual(db.state, { 'corp:news': 40, 'corp:filings': 7, 'eq:news': 40, 'eq:filings': 7 });
});

test('every new item is its own notification, newest first, and the marks advance', async () => {
  const db = fakeDb({ state: { ...marked }, rows: {
    news: [news(11, 'S1', 'כותרת א', 3), news(12, 'S2', 'כותרת ב', 1), news(13, 'E1', 'eq headline', 1)],
    filings: [filing(15, 'S2', 'דוח מיידי', 'maya', 2)] } });
  const { sent, send } = recorder();
  const out = await runPush({ db, send, now: DAY });
  assert.deepEqual(sent.map((s) => [s.title, s.body, s.url]), [
    ['אמות השקעות', 'כותרת ב', 'https://news.example/a/12'],
    ['אמות השקעות · מאיה', 'דוח מיידי', 'https://files.example/d/15.pdf'],
    ['מליסרון בע"מ', 'כותרת א', 'https://news.example/a/11'],
    ['Zedcorp', 'eq headline', 'https://news.example/a/13'],
  ]);
  assert.equal(new Set(sent.map((s) => s.tag)).size, 4); // distinct tags: none replaces another
  assert.deepEqual(db.state, { 'corp:news': 12, 'corp:filings': 15, 'eq:news': 13, 'eq:filings': 10 });
  assert.deepEqual(out.corp, { items: 3, sent: 3, failed: 0, removed: 0, quiet: false, codes: { 201: 3 } });
});

test('a burst is capped: the newest items one by one, the rest as a single "more" notification', async () => {
  const many = Array.from({ length: MAX_PER_ROUND + 5 }, (_, i) => news(100 + i, 'S1', `כותרת ${i}`, 20 - i));
  const db = fakeDb({ state: { ...marked }, members: { corp: ['S1'] }, rows: { news: many, filings: [] } });
  const { sent, send } = recorder();
  const out = await runPush({ db, send, now: DAY });
  assert.equal(sent.length, MAX_PER_ROUND + 1);
  assert.equal(sent[0].body, `כותרת ${MAX_PER_ROUND + 4}`); // the newest leads
  assert.deepEqual([sent.at(-1).title, sent.at(-1).url], ['CORP — עוד 5 פריטים חדשים', '/?tab=list:corp']);
  assert.equal(db.state['corp:news'], 100 + MAX_PER_ROUND + 4);
  assert.equal(out.corp.items, MAX_PER_ROUND + 5);
});

test('during quiet hours nothing is sent and the marks stay, so the morning round delivers', async () => {
  const night = Date.UTC(2026, 11, 26, 23, 0, 0); // 01:00 Israel
  const row = { ...news(11, 'S1', 'לילה'), published_at: iso(night - 600e3) };
  const db = fakeDb({ state: { ...marked }, rows: { news: [row], filings: [] } });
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
  const db = fakeDb({ state: { ...marked }, rows: { news: [{ ...news(11, 'S1', 'בלי תאריך'), published_at: null }], filings: [] } });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.equal(sent.length, 1);
});

test('a device only gets the lists it asked for', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c'), news(12, 'E1', 'e')], filings: [] } });
  db.subs[0].lists = ['eq'];
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.deepEqual(sent.map((s) => s.title), ['Zedcorp']);
  assert.equal(db.state['corp:news'], 11); // nobody to tell: the mark moves on
});

test('a subscription that does not belong to an admin is ignored', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'c')], filings: [] } });
  db.subs.push({ endpoint: 'https://push.example/x', user_uid: 'someone-else', p256dh: 'P', auth: 'A', lists: ['corp'] });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY });
  assert.deepEqual(sent.map((s) => s.endpoint), ['https://push.example/a']);
});

test('a subscription the push service says is gone is deleted and not tried again this round', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(11, 'S1', 'a'), news(12, 'S1', 'b')], filings: [] } });
  const { sent, send } = recorder(410);
  const out = await runPush({ db, send, now: DAY });
  assert.deepEqual(db.deleted, ['https://push.example/a']);
  assert.equal(sent.length, 1);
  assert.equal(db.state['corp:news'], 12);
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
  const { send } = recorder((s) => (s.endpoint.endsWith('/a') ? 403 : 201));
  const out = await runPush({ db, send, now: DAY });
  assert.equal(db.state['corp:news'], 11);
  assert.deepEqual([out.corp.sent, out.corp.failed], [1, 1]);
  assert.deepEqual(out.corp.codes, { 201: 1, 403: 1 });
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

test('a list with nothing new reports zeros', async () => {
  const db = fakeDb({ state: { ...marked } });
  const { send } = recorder();
  const out = await runPush({ db, send, now: DAY });
  assert.deepEqual(out.corp, { items: 0, sent: 0, failed: 0, removed: 0, quiet: false, codes: {} });
});

test('test mode sends the newest real item as it will really look, at any hour, and touches no marks', async () => {
  const db = fakeDb({ state: { ...marked }, rows: { news: [news(5, 'S1', 'ישנה'), news(9, 'S2', 'האחרונה')], filings: [] } });
  const { sent, send } = recorder();
  const out = await runPush({ db, send, now: Date.UTC(2026, 11, 26, 23, 0, 0), test: true });
  assert.deepEqual(sent.map((s) => [s.title, s.body, s.url]), [['אמות השקעות', 'האחרונה', 'https://news.example/a/9']]);
  assert.deepEqual(db.state, marked);
  assert.deepEqual(out.test, { items: 1, sent: 1, failed: 0, removed: 0, quiet: false, codes: { 201: 1 } });
});

test('test mode with no items at all still sends a plain test notification', async () => {
  const db = fakeDb({ state: { ...marked } });
  const { sent, send } = recorder();
  await runPush({ db, send, now: DAY, test: true });
  assert.deepEqual(sent.map((s) => [s.title, s.tag]), [['GOLD — בדיקת התראות', 'gold-test']]);
});

test('inFilter quotes every id (ids contain ":" and ".")', () => {
  assert.equal(inFilter(['MAYA:1630', 'QQ9.L', 'a"b']), 'in.("MAYA:1630","QQ9.L","a\\"b")');
});
