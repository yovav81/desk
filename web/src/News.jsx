import { useEffect, useMemo, useState } from 'react';
import { theme as t } from './theme';
import { useNews } from './useNews';
import { FeedItem, Notice } from './FeedItem';
import { fmtRelative, tsValue } from './format';
import { basketIdsOf, filterFeed, listTabs } from './feedScopes.js';
import PushControl from './PushControl';

// Left panel: unified feed of four source types with three filter tabs, plus
// one tab per list the caller can see (EQ / CORP — admin only, via RLS).
// READ-ONLY. Watchlist sec_ids come in as a prop (reused from the watchlist
// fetch) to decide "my stocks" membership. Item rendering + badges live in
// FeedItem.jsx, shared with the detail page.

const BASE_TABS = [
  { key: 'mine', label: 'המניות שלי' },
  { key: 'macro', label: 'מאקרו וסקירות' },
  { key: 'all', label: 'הכל' },
];

export default function News({ watchSecIds = [], secLabels = {}, secAssetTypes = {}, lists = {}, initialTab = 'all', watchReady = true, refreshTick, mobile = false }) {
  // Each scope is fetched server-side (see useNews): the feed is no longer one
  // pool-wide window that other users' securities can crowd.
  const basketIds = useMemo(() => basketIdsOf(secAssetTypes), [secAssetTypes]);
  const { items, status, error, fetchedAt, refresh } = useNews(refreshTick, { watchSecIds, basketIds, lists });
  const tabs = useMemo(() => [...BASE_TABS, ...listTabs(lists)], [lists]);
  const [tab, setTab] = useState(initialTab); // default: הכל
  // A list tab can vanish (lists still loading, or not an admin): fall back.
  const activeTab = tabs.some((tb) => tb.key === tab) ? tab : 'all';
  const needsWatch = activeTab === 'mine' || activeTab === 'all';

  const [spinning, setSpinning] = useState(false); // icon spins until fetchedAt advances
  const [, forceRel] = useState(0);
  useEffect(() => {
    const id = setInterval(() => forceRel((n) => n + 1), 30000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => setSpinning(false), [fetchedAt]);

  // Freshness readout: the timestamp of the NEWEST item across the whole feed
  // (not the active tab) — i.e. how recent our data is. Deliberately NOT "when
  // the browser fetched": that would read "עכשיו" forever. Derived from ts
  // already fetched; no extra query. null when there's nothing to time.
  const lastUpdated = useMemo(() => {
    let max = 0;
    for (const it of items) {
      const v = tsValue(it.ts);
      if (v > max) max = v;
    }
    return max || null;
  }, [items]);

  // Tab predicates live in feedScopes.js (pure, unit-tested).
  const shown = useMemo(
    () => filterFeed(items, activeTab, { watchSecIds, secAssetTypes, lists }),
    [items, watchSecIds, secAssetTypes, lists, activeTab],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }}>
      {/* header + tabs */}
      <div
        style={{
          padding: '18px 24px 12px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>חדשות</div>
          {status === 'ready' && lastUpdated && (
            <div style={{ fontSize: 12, color: t.mut }}>הפריט האחרון: {fmtRelative(lastUpdated)}</div>
          )}
          <button
            onClick={() => {
              setSpinning(true);
              refresh();
            }}
            aria-label="רענון"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              padding: '5px 10px',
              borderRadius: 999,
              fontSize: 12,
              fontFamily: 'Heebo, sans-serif',
              cursor: 'pointer',
              border: `1px solid ${t.bd}`,
              background: 'transparent',
              color: t.acc,
            }}
          >
            <span style={{ display: 'inline-block', animation: spinning ? 'spin .8s linear infinite' : 'none' }}>⟳</span>
            {fetchedAt && <span style={{ color: t.mut }}>עודכן: {fmtRelative(fetchedAt)}</span>}
          </button>
        </div>
        {/* Notifications for the lists — only for whoever can see a list tab. */}
        {tabs.length > BASE_TABS.length && <PushControl />}
        {/* flexWrap: the three chips must never overflow — they wrap on a
            narrow panel (mobile, or a desktop panel dragged narrow). On
            mobile the padding grows toward a 40px+ tap target. */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {tabs.map((tb) => {
            const active = activeTab === tb.key;
            return (
              <button
                key={tb.key}
                onClick={() => setTab(tb.key)}
                style={{
                  padding: mobile ? '10px 16px' : '6px 13px',
                  borderRadius: 999,
                  fontSize: 12.5,
                  fontWeight: 500,
                  fontFamily: 'Heebo, sans-serif',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  border: `1px solid ${active ? t.acc : t.bd}`,
                  background: active ? t.accSoft : 'transparent',
                  color: active ? t.acc : t.mut,
                }}
              >
                {tb.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* body */}
      <div style={{ flex: 1, overflowY: 'auto', minHeight: 0, padding: '0 24px 24px', display: 'flex', flexDirection: 'column' }}>
        {status === 'loading' && <Notice title="טוען…" />}
        {status === 'error' && <Notice title="שגיאה בטעינת החדשות" sub={error} />}
        {status === 'ready' && !watchReady && needsWatch && <Notice title="טוען…" />}
        {status === 'ready' && (watchReady || !needsWatch) && shown.length === 0 && (
          <Notice title="אין חדשות להצגה" />
        )}
        {status === 'ready' &&
          (watchReady || !needsWatch) &&
          shown.map((item) => (
            <FeedItem key={item.key} item={item} secLabel={item.sec_id ? secLabels[item.sec_id] : null} />
          ))}
      </div>
    </div>
  );
}

