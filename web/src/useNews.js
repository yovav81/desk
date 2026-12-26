import { useCallback, useEffect, useState } from 'react';
import { supabase } from './supabaseClient';
import { dedupeByKey, scopedQueries } from './feedScopes.js';

// Fetches the four source types into ONE unified, type-tagged list (fetched
// per SCOPE server-side, then filtered client-side per tab so tab switches are
// instant — see scopedQueries below):
//   - web news:    news (category 'stock' | 'macro')      -> type 'web'
//   - email:       emails (subject/sender, no url)         -> type 'email'
//   - maya filing: filings where source='maya'             -> type 'maya'
//   - sec filing:  filings where source='sec'              -> type 'sec'
// Read-only via the anon client. If a table returns 0 rows with NO error, that
// is RLS (needs a read policy) — same as securities/quotes/watchlist/users.

// THE 1000-ROW TRAP: PostgREST silently caps every query at the server's
// max_rows (1000). A query with NO order and NO limit therefore returns an
// ARBITRARY 1000-row window once the table outgrows it — in practice roughly
// insertion order, i.e. the OLDEST rows. That is exactly how the main feed
// froze at 15.07 while `news` sat at 1444+ rows: fresh items existed but fell
// outside the unordered window, and the client-side sort can't recover rows it
// never received. EVERY feed query must order newest-first server-side with an
// explicit limit. 500/table renders no more DOM than the old cap did, and
// covers ~a day of news + years of emails/filings at current volumes.
const FEED_LIMIT = 500;

// One mapping per source type, shared by the dashboard feed (useNews, fetches
// every scope) and the detail page (useSecurityFeed, fetches one sec_id) so both
// speak the identical item shape.
const mapWeb = (n) => ({
  key: `news-${n.id}`,
  type: 'web',
  category: n.category, // 'stock' | 'macro'
  title: n.title,
  source: n.source,
  url: n.url,
  sec_id: n.sec_id,
  ts: n.published_at,
});
const mapEmail = (e) => ({
  key: `email-${e.id}`,
  emailId: e.id, // for the expand-in-place lazy fetch (body + attachments)
  type: 'email',
  category: null,
  title: e.subject,
  source: e.sender,
  url: null,
  sec_id: e.sec_id,
  is_single_stock: e.is_single_stock, // sql/011: Bloomberg per-stock subject -> never macro
  ts: e.received_at,
});
const mapFiling = (f) => ({
  key: `filing-${f.id}`,
  type: f.source === 'sec' ? 'sec' : 'maya',
  category: null,
  title: f.title,
  source: f.source,
  url: f.doc_url,
  sec_id: f.sec_id,
  ts: f.published_at,
});

// One row per source table: its columns, the date it sorts by, and its mapper.
const TABLES = {
  news: ['id, sec_id, source, title, url, published_at, category', 'published_at', mapWeb],
  emails: ['id, sec_id, sender, subject, received_at, is_single_stock', 'received_at', mapEmail],
  filings: ['id, sec_id, source, title, doc_url, published_at', 'published_at', mapFiling],
};
// How each planned query (feedScopes.scopedQueries — the plan and its rationale
// live there, unit-tested) filters its table. is_single_stock (sql/011) is
// excluded HERE as well as in the tab predicate, so Bloomberg per-stock alerts
// can't eat the macro window.
function applyScope(q, { table, kind, ids }) {
  if (kind === 'ids') return q.in('sec_id', ids);
  if (table === 'news') return q.eq('category', 'macro');
  return q.is('sec_id', null).eq('is_single_stock', false);
}

export function useNews(refreshTick, { watchSecIds = [], basketIds = [], lists = {} } = {}) {
  const [items, setItems] = useState([]);
  const [status, setStatus] = useState('loading'); // loading | ready | error
  const [error, setError] = useState('');
  // fetchedAt = client time of the last SUCCESSFUL fetch (drives "עודכן: לפני X");
  // manualTick = refresh()'s signal, re-running the SAME load() (no new query).
  const [fetchedAt, setFetchedAt] = useState(null);
  const [manualTick, setManualTick] = useState(0);
  const refresh = useCallback(() => setManualTick((n) => n + 1), []);

  // Arrays arrive with a fresh identity every render; the effect keys on their
  // CONTENT so it refetches when a scope really changes (add/remove a security)
  // and never just because the parent re-rendered.
  const scopeKey = JSON.stringify([watchSecIds, basketIds, lists]);

  useEffect(() => {
    let cancelled = false;
    const [w, b, l] = JSON.parse(scopeKey);

    async function load() {
      const queries = scopedQueries({ watchSecIds: w, basketIds: b, lists: l });
      // nullsFirst:false matters: DESC ordering puts NULL dates FIRST by
      // default, which would burn window slots on dateless rows.
      const results = await Promise.all(
        queries.map((scope) => {
          const [cols, dateCol] = TABLES[scope.table];
          return applyScope(supabase.from(scope.table).select(cols), scope)
            .order(dateCol, { ascending: false, nullsFirst: false })
            .limit(FEED_LIMIT);
        }),
      );
      if (cancelled) return;

      const firstError = results.find((r) => r.error)?.error;
      if (firstError) {
        setError(firstError.message || String(firstError));
        setStatus('error');
        return;
      }

      // The same row can arrive through two scopes (a security that is both on
      // the watchlist and on a list): one item per key.
      const merged = dedupeByKey(
        results.flatMap((r, i) => (r.data || []).map(TABLES[queries[i].table][2])),
      );

      if (import.meta.env.DEV) {
        console.debug('[news] scopes=%d items=%d', queries.length, merged.length);
      }

      setItems(merged);
      setStatus('ready');
      setFetchedAt(Date.now());
    }

    load();
    return () => {
      cancelled = true;
    };
    // refreshTick (auto-refresh) + manualTick (refresh button) both re-run the
    // fetch. status never returns to 'loading', so refetches swap in flicker-free.
  }, [refreshTick, manualTick, scopeKey]);

  return { items, status, error, fetchedAt, refresh };
}

// Detail page: the four source types for ONE security, newest first. Filtered
// server-side by sec_id rather than reusing useNews() — no reason to pull every
// security's feed to show one. Macro news can't leak in (it has sec_id NULL).
export function useSecurityFeed(secId) {
  const [items, setItems] = useState([]);
  const [status, setStatus] = useState('loading'); // loading | ready | error
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!secId) {
      setItems([]);
      setStatus('ready');
      return;
    }
    setStatus('loading');

    async function load() {
      // Same 1000-row trap as the main feed (see FEED_LIMIT above): per-security
      // subsets are far below the limit today, so results are identical — but a
      // chatty security must age out its OLDEST items, never arbitrary ones.
      const [newsRes, emailRes, filingRes] = await Promise.all([
        supabase
          .from('news')
          .select('id, sec_id, source, title, url, published_at, category')
          .eq('sec_id', secId)
          .eq('category', 'stock')
          .order('published_at', { ascending: false, nullsFirst: false })
          .limit(FEED_LIMIT),
        supabase
          .from('emails')
          .select('id, sec_id, sender, subject, received_at, is_single_stock')
          .eq('sec_id', secId)
          .order('received_at', { ascending: false, nullsFirst: false })
          .limit(FEED_LIMIT),
        supabase
          .from('filings')
          .select('id, sec_id, source, title, doc_url, published_at')
          .eq('sec_id', secId)
          .order('published_at', { ascending: false, nullsFirst: false })
          .limit(FEED_LIMIT),
      ]);
      if (cancelled) return;

      const firstError = newsRes.error || emailRes.error || filingRes.error;
      if (firstError) {
        setError(firstError.message || String(firstError));
        setStatus('error');
        return;
      }

      setItems([
        ...(newsRes.data || []).map(mapWeb),
        ...(emailRes.data || []).map(mapEmail),
        ...(filingRes.data || []).map(mapFiling),
      ]);
      setStatus('ready');
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [secId]);

  return { items, status, error };
}
