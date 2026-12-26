// Push notifications for the EQ / CORP lists (Phase 29). Runs as the last step
// of the collect workflow: one round of collection -> at most ONE notification
// per list per device.
//
//   node push/send.mjs            # normal round
//   PUSH_TEST=1 node push/send.mjs  # one test notification to every admin device
//
// Rules (decided with Yovav, 2026-12-26):
//   * batched: everything new for a list since the last round is one notification
//     ("CORP — 3 כותרות, 2 דיווחים" + up to three titles);
//   * quiet 00:00–07:00 Israel time: nothing is sent and nothing is marked, so the
//     first round after 07:00 delivers the night in one notification;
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
const SUBJECT = 'https://desk-henna.vercel.app';
const QUIET = { from: 0, to: 7, timeZone: 'Asia/Jerusalem' };

// Intl does the timezone (and its DST) — never a fixed offset.
export function isQuietHour(date) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: QUIET.timeZone }).format(date));
  return hour >= QUIET.from && hour < QUIET.to;
}

const count = (n, one, many) => (n === 1 ? one : `${n} ${many}`);
const clip = (s, max = 90) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function buildNotification(list, { news = [], filings = [] }) {
  const parts = [];
  if (news.length) parts.push(count(news.length, 'כותרת אחת', 'כותרות'));
  if (filings.length) parts.push(count(filings.length, 'דיווח אחד', 'דיווחים'));
  return {
    title: `${LABELS[list]} — ${parts.join(', ')}`,
    body: [...news, ...filings].slice(0, 3).map((it) => clip(String(it.title || ''))).join('\n'),
    tag: `gold-${list}`, // same tag = a newer round replaces the older banner
    url: `/?tab=list:${list}`,
  };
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

  async function deliver(targets, note) {
    const payload = Buffer.from(JSON.stringify(note));
    // codes: how many devices got which HTTP status — the only clue when a push
    // service refuses us, and safe to log (no endpoint, no content).
    const r = { sent: 0, failed: 0, removed: 0, codes: {} };
    for (const subscription of targets) {
      const { status } = await send({ subscription, payload, vapid });
      r.codes[status] = (r.codes[status] || 0) + 1;
      if (status >= 200 && status < 300) r.sent += 1;
      else if (status === 404 || status === 410) {
        // The push service says this subscription no longer exists.
        await db.deleteSubscription(subscription.endpoint);
        r.removed += 1;
      } else r.failed += 1;
    }
    return r;
  }

  const out = {};
  if (test) {
    const r = await deliver(subs, {
      title: 'GOLD — בדיקת התראות', body: 'אם ההודעה הזאת הגיעה, הפוש עובד.', tag: 'gold-test', url: '/',
    });
    out.test = { items: 0, ...r, quiet: false };
    return out;
  }

  const members = await db.listMembers();
  const state = await db.getState();
  const quiet = isQuietHour(new Date(now));

  for (const list of LISTS) {
    const ids = members[list] || [];
    if (!ids.length) continue;
    const fresh = {};
    const top = {}; // highest row id seen per source this round
    for (const source of SOURCES) {
      fresh[source] = [];
      const key = `${list}:${source}`;
      if (!(key in state)) {
        // First sight of this list: start from "now" — never announce history.
        await db.setState(list, source, await db.maxId(source));
        continue;
      }
      const rows = await db.newRows(source, ids, state[key]);
      if (!rows.length) continue;
      top[source] = rows[rows.length - 1].id;
      fresh[source] = rows
        .filter((r) => !r.published_at || now - Date.parse(r.published_at) <= DAY_MS)
        .reverse(); // newest first: those titles lead the notification
    }
    const res = { items: fresh.news.length + fresh.filings.length, sent: 0, failed: 0, removed: 0, quiet: false, codes: {} };
    out[list] = res;
    if (!Object.keys(top).length) continue;

    const targets = subs.filter((s) => (s.lists || []).includes(list));
    let advance = true;
    if (res.items && targets.length) {
      if (quiet) {
        res.quiet = true;
        continue; // marks stay: the first round after quiet hours delivers these
      }
      Object.assign(res, await deliver(targets, buildNotification(list, fresh)));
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
