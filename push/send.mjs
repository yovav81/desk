// Push notifications for the EQ / CORP lists (Phase 29). Runs as the last step
// of the collect workflow.
//
//   node push/send.mjs              # normal round
//   PUSH_TEST=1 node push/send.mjs  # test: the newest real item, to every admin device
//
// Rules (decided with Yovav, 2026-12-26/27):
//   * ONE NOTIFICATION PER ITEM — company name, the headline, and a tap that
//     opens the item itself (the article / the filed document), not a list to
//     search through. (The first version sent one summary per list per round;
//     landing on a list and hunting for the new item was the complaint.)
//   * a burst is capped: the newest MAX_PER_ROUND items per list go out one by
//     one, the rest as a single "עוד N" notification that opens the list;
//   * quiet 00:00–07:00 Israel time: nothing is sent and nothing is marked, so the
//     first round after 07:00 delivers the night (capped the same way);
//   * "new" is by ROW ID past a per-list, per-table mark (push_state) — never by
//     fetched_at, whose meaning is unknown — and only items published in the last
//     24 hours are announced (a week-old headline collected today is not news);
//   * the mark moves only once someone was told, or there was nobody to tell;
//   * only admins' devices, and only the lists each device asked for.
//
// Web news and filings are announced; forwarded emails are not (they already
// arrived in an inbox). Fail-soft: always exits 0, and prints counts only —
// never a title (EQ's are private), never an endpoint.
import { pathToFileURL } from 'node:url';
import { supabaseDb } from './db.mjs';
import { generateVapidKeys, sendPush } from './webpush.mjs';

const LISTS = ['corp', 'eq'];
const LABELS = { corp: 'CORP', eq: 'EQ' };
const SOURCES = ['news', 'filings'];
const DAY_MS = 24 * 3600 * 1000;
export const MAX_PER_ROUND = 8;
const FILED_AT = { sec: 'SEC', maya: 'מאיה' };
const SUBJECT = 'https://desk-henna.vercel.app';
const QUIET = { from: 0, to: 7, timeZone: 'Asia/Jerusalem' };

// Intl does the timezone (and its DST) — never a fixed offset.
export function isQuietHour(date) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: QUIET.timeZone }).format(date));
  return hour >= QUIET.from && hour < QUIET.to;
}

const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const listUrl = (list) => `/?tab=list:${list}`;

// Only a plain http(s) link may be opened by a tap — the link comes from stored
// feed data (same rule as safeUrl in the dashboard). Anything else, or a link
// too long to fit a push message, falls back to the list inside GOLD.
const itemUrl = (raw, list) =>
  typeof raw === 'string' && /^https?:\/\//i.test(raw) && raw.length <= 1500 ? raw : listUrl(list);

export function buildItemNotification(list, source, row, name) {
  const who = name || LABELS[list];
  return {
    title: source === 'filings' ? `${who} · ${FILED_AT[row.source] || FILED_AT.maya}` : who,
    body: clip(String(row.title || ''), 180),
    tag: `gold-${source}-${row.id}`, // unique: one item never replaces another
    url: itemUrl(source === 'filings' ? row.doc_url : row.url, list),
  };
}

export function buildMoreNotification(list, n) {
  return {
    title: `${LABELS[list]} — ${n === 1 ? 'עוד פריט חדש אחד' : `עוד ${n} פריטים חדשים`}`,
    body: 'לחץ לפתיחת הרשימה ב־GOLD',
    tag: `gold-${list}-more`,
    url: listUrl(list),
  };
}

// Company names for the titles. Fail-soft: without them a notification is
// titled with the list name — less useful, never a reason to send nothing.
async function namesFor(db, items) {
  try {
    return await db.securityNames([...new Set(items.map((it) => it.row.sec_id))]);
  } catch {
    return {};
  }
}

async function ensureVapid(db) {
  let cfg = await db.getConfig();
  if (!cfg.vapid_public && !cfg.vapid_private) {
    const k = generateVapidKeys();
    await db.putConfig({ vapid_public: k.publicKey, vapid_private: k.privateKey });
    cfg = await db.getConfig(); // re-read: if another run won the race, use ITS keys
  }
  if (!cfg.vapid_public || !cfg.vapid_private) throw new Error('push_config holds an incomplete key pair');
  return { publicKey: cfg.vapid_public, privateKey: cfg.vapid_private, subject: SUBJECT };
}

export async function runPush({ db, send = sendPush, now = Date.now(), test = false }) {
  const vapid = await ensureVapid(db);
  const admins = new Set(await db.adminUids());
  const subs = (await db.subscriptions()).filter((s) => admins.has(s.user_uid));

  // Send every note to every target, in order. A device the push service says
  // is gone (404/410) is deleted and skipped for the rest of the round.
  // codes: how many sends got which HTTP status — the only clue when a push
  // service refuses us, and safe to log (no endpoint, no content).
  async function deliver(targets, notes) {
    const r = { sent: 0, failed: 0, removed: 0, codes: {} };
    for (const subscription of targets) {
      for (const note of notes) {
        const { status } = await send({ subscription, payload: Buffer.from(JSON.stringify(note)), vapid });
        r.codes[status] = (r.codes[status] || 0) + 1;
        if (status >= 200 && status < 300) r.sent += 1;
        else if (status === 404 || status === 410) {
          await db.deleteSubscription(subscription.endpoint);
          r.removed += 1;
          break;
        } else r.failed += 1;
      }
    }
    return r;
  }

  const out = {};
  if (test) {
    // Show the real thing: the newest headline of a list, exactly as a live
    // notification would look and open. A plain message only if there is none.
    const members = await db.listMembers();
    let note = { title: 'GOLD — בדיקת התראות', body: 'אם ההודעה הזאת הגיעה, הפוש עובד.', tag: 'gold-test', url: '/' };
    let items = 0;
    for (const list of LISTS) {
      const ids = members[list] || [];
      const [row] = ids.length ? await db.latestRows('news', ids, 1) : [];
      if (!row) continue;
      const names = await namesFor(db, [{ row }]);
      note = buildItemNotification(list, 'news', row, names[row.sec_id]);
      items = 1;
      break;
    }
    out.test = { items, ...(await deliver(subs, [note])), quiet: false };
    return out;
  }

  const members = await db.listMembers();
  const state = await db.getState();
  const quiet = isQuietHour(new Date(now));

  for (const list of LISTS) {
    const ids = members[list] || [];
    if (!ids.length) continue;
    const fresh = []; // { source, row }, across both tables
    const top = {}; // highest row id seen per source this round
    for (const source of SOURCES) {
      const key = `${list}:${source}`;
      if (!(key in state)) {
        // First sight of this list: start from "now" — never announce history.
        await db.setState(list, source, await db.maxId(source));
        continue;
      }
      const rows = await db.newRows(source, ids, state[key]);
      if (!rows.length) continue;
      top[source] = rows[rows.length - 1].id;
      for (const row of rows) {
        if (!row.published_at || now - Date.parse(row.published_at) <= DAY_MS) fresh.push({ source, row });
      }
    }
    // Newest first; an item with no date counts as just published.
    const when = (it) => (it.row.published_at ? Date.parse(it.row.published_at) : now);
    fresh.sort((a, b) => when(b) - when(a));

    const res = { items: fresh.length, sent: 0, failed: 0, removed: 0, quiet: false, codes: {} };
    out[list] = res;
    if (!Object.keys(top).length) continue;

    const targets = subs.filter((s) => (s.lists || []).includes(list));
    let advance = true;
    if (res.items && targets.length) {
      if (quiet) {
        res.quiet = true;
        continue; // marks stay: the first round after quiet hours delivers these
      }
      const head = fresh.slice(0, MAX_PER_ROUND);
      const names = await namesFor(db, head);
      const notes = head.map((it) => buildItemNotification(list, it.source, it.row, names[it.row.sec_id]));
      if (fresh.length > head.length) notes.push(buildMoreNotification(list, fresh.length - head.length));
      Object.assign(res, await deliver(targets, notes));
      advance = res.sent > 0 || res.failed === 0; // everyone failed -> retry next round
    }
    if (advance) for (const [source, id] of Object.entries(top)) await db.setState(list, source, id);
  }
  return out;
}

async function main() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.log('PUSH skipped: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set');
    return;
  }
  const annotate = process.env.GITHUB_ACTIONS === 'true';
  try {
    const out = await runPush({ db: supabaseDb({ url, key }), test: process.env.PUSH_TEST === '1' });
    for (const [list, r] of Object.entries(out)) {
      const codes = Object.entries(r.codes).map(([c, n]) => `${c}x${n}`).join(',') || '-';
      const line = `items=${r.items} sent=${r.sent} failed=${r.failed} removed=${r.removed} quiet=${r.quiet} http=${codes}`;
      console.log(`PUSH ${list} ${line}`);
      if (annotate && (list === 'test' || r.items || r.sent || r.failed || r.removed)) console.log(`::notice title=PUSH ${list}::${line}`);
    }
    if (!Object.keys(out).length) console.log('PUSH nothing to do (no list members yet)');
  } catch (e) {
    // Fail-soft: a push problem must never turn the collect run red.
    console.log(`PUSH failed (ignored): ${e.message}`);
    if (annotate) console.log(`::warning title=PUSH::${e.message}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main();
