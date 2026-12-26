// Pure feed logic — no React, no Supabase, no relative imports — so it runs
// under `node --test web/tests/` exactly as it runs in the browser.
//
// Tabs: 'mine' | 'macro' | 'all' | 'list:<key>'. The first three behave as they
// always have (the predicates moved here verbatim from News.jsx); a list tab is
// every source type attributed to a member of that list (EQ / CORP, admin-only
// — membership comes from list_members, which RLS serves to admins alone).

const tsNum = (ts) => {
  const v = ts ? Date.parse(ts) : NaN;
  return Number.isNaN(v) ? 0 : v; // nulls/invalid sort last
};

const isBasketType = (at) => at === 'etf' || at === 'fund';

export function filterFeed(items, tab, { watchSecIds = [], secAssetTypes = {}, lists = {} } = {}) {
  const watch = new Set(watchSecIds);
  const inWatch = (it) => it.sec_id != null && watch.has(it.sec_id);

  // "My stocks": all four types whose sec_id is in the watchlist (web news
  // must be category 'stock').
  const mine = () => items.filter((it) => (it.type === 'web' ? it.category === 'stock' && inWatch(it) : inWatch(it)));

  // Macro = the general items (no sec_id) PLUS anything attributed to an
  // ETF/fund: a basket item is market reading, not company news. A
  // STOCK-attributed item stays out — it belongs to that security's own feed.
  // An UNRESOLVABLE sec_id is treated as NOT macro: never leak an unknown stock
  // item into the macro tab. An unattributed email whose SUBJECT is a Bloomberg
  // per-stock alert (sql/011) is about one security by definition — not macro.
  const macro = () =>
    items.filter((it) =>
      it.sec_id != null
        ? isBasketType(secAssetTypes[it.sec_id])
        : it.type === 'web'
          ? it.category === 'macro'
          : it.type === 'email' && !it.is_single_stock,
    );

  let list;
  if (tab === 'mine') list = mine();
  else if (tab === 'macro') list = macro();
  else if (typeof tab === 'string' && tab.startsWith('list:')) {
    const members = new Set(lists[tab.slice(5)] || []);
    list = items.filter((it) => it.sec_id != null && members.has(it.sec_id));
  } else list = dedupeByKey([...mine(), ...macro()]);

  return [...list].sort((a, b) => tsNum(b.ts) - tsNum(a.ts));
}

export function dedupeByKey(items) {
  const seen = new Set();
  return items.filter((it) => (seen.has(it.key) ? false : seen.add(it.key)));
}

// `.in('sec_id', [])` must never be sent (PostgREST rejects an empty list):
// null tells the caller to skip that scope's queries entirely.
export function idsOrNull(ids) {
  const uniq = [...new Set(ids || [])].filter((x) => x != null && x !== '');
  return uniq.length ? uniq : null;
}

// The feed's query plan, as plain data (useNews turns each entry into a
// Supabase query). The feed used to be ONE newest-500 window per table across
// the whole shared pool, filtered client-side — so every security anyone added
// shortened the period every OTHER user's "המניות שלי" covered. Each scope now
// gets its own server-side filter and its own newest-first window:
//   mine   — the caller's watchlist            (3 tables, kind 'ids')
//   macro  — general items with no sec_id      (news + emails, kind 'macro')
//   basket — items attributed to an ETF/fund   (3 tables, kind 'ids')
//   lists  — one scope per visible list        (3 tables each, kind 'ids')
// A scope with no ids is skipped entirely.
const ALL_TABLES = ['news', 'emails', 'filings'];

export function scopedQueries({ watchSecIds = [], basketIds = [], lists = {} } = {}) {
  const out = [];
  const addIds = (ids) => ids && ALL_TABLES.forEach((table) => out.push({ table, kind: 'ids', ids }));
  addIds(idsOrNull(watchSecIds));
  out.push({ table: 'news', kind: 'macro' }, { table: 'emails', kind: 'macro' });
  addIds(idsOrNull(basketIds));
  for (const ids of Object.values(lists || {})) addIds(idsOrNull(ids));
  return out;
}

export const basketIdsOf = (secAssetTypes = {}) =>
  Object.keys(secAssetTypes).filter((id) => isBasketType(secAssetTypes[id]));

const LIST_LABELS = [
  ['eq', 'EQ'],
  ['corp', 'CORP'],
];

// Tabs for the lists the caller can actually see, in a fixed order.
export function listTabs(lists = {}) {
  return LIST_LABELS.filter(([key]) => (lists[key] || []).length > 0).map(([key, label]) => ({
    key: `list:${key}`,
    label,
  }));
}

// list_members rows -> { eq: [sec_id…], corp: [sec_id…] }. Unplaced members
// (sec_id null) carry nothing to show.
export function groupLists(rows) {
  const out = {};
  for (const r of rows || []) {
    if (r.sec_id == null) continue;
    (out[r.list_key] ||= []).push(r.sec_id);
  }
  return out;
}

// A push notification opens the app at /?tab=list:corp. Only tab keys this
// module knows are honoured — the value comes from a URL.
const KNOWN_TABS = new Set(['mine', 'macro', 'all', ...LIST_LABELS.map(([key]) => `list:${key}`)]);

export function tabFromSearch(search) {
  const tab = new URLSearchParams(search || '').get('tab');
  return tab && KNOWN_TABS.has(tab) ? tab : null;
}
