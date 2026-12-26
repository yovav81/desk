import test from 'node:test';
import assert from 'node:assert/strict';
import { filterFeed, dedupeByKey, idsOrNull, listTabs } from '../src/feedScopes.js';

const items = [
  { key: 'news-1', type: 'web', category: 'stock', sec_id: 'AAA', ts: '2026-01-03T00:00:00Z' },
  { key: 'news-2', type: 'web', category: 'macro', sec_id: null, ts: '2026-01-04T00:00:00Z' },
  { key: 'mail-1', type: 'email', sec_id: null, is_single_stock: false, ts: '2026-01-02T00:00:00Z' },
  { key: 'mail-2', type: 'email', sec_id: null, is_single_stock: true, ts: '2026-01-05T00:00:00Z' },
  { key: 'news-3', type: 'web', category: 'stock', sec_id: 'ETF1', ts: '2026-01-01T00:00:00Z' },
  { key: 'fil-1', type: 'maya', sec_id: 'ZZZ', ts: '2026-01-06T00:00:00Z' },
  { key: 'news-4', type: 'web', category: 'macro', sec_id: 'AAA', ts: '2025-12-31T00:00:00Z' },
];
const ctx = {
  watchSecIds: ['AAA'],
  secAssetTypes: { AAA: 'stock', ETF1: 'etf', ZZZ: 'issuer' },
  lists: { corp: ['ZZZ'] },
};
const keys = (xs) => xs.map((i) => i.key);

test('mine = watchlisted items; web news must be category stock', () =>
  assert.deepEqual(keys(filterFeed(items, 'mine', ctx)), ['news-1']));

test('macro = general + basket, minus single-stock mail and stock-attributed items', () =>
  assert.deepEqual(keys(filterFeed(items, 'macro', ctx)), ['news-2', 'mail-1', 'news-3']));

test('all = mine + macro, newest first, list-only items excluded', () =>
  assert.deepEqual(keys(filterFeed(items, 'all', ctx)), ['news-2', 'news-1', 'mail-1', 'news-3']));

test('list tab = every type attributed to a list member', () =>
  assert.deepEqual(keys(filterFeed(items, 'list:corp', ctx)), ['fil-1']));

test('list tab for a list that does not exist is empty', () =>
  assert.deepEqual(filterFeed(items, 'list:eq', ctx), []));

test('unresolvable sec_id is never macro', () =>
  assert.deepEqual(
    filterFeed([{ key: 'x', type: 'web', category: 'stock', sec_id: 'NOPE', ts: null }], 'macro', ctx),
    [],
  ));

test('items without a date sort last', () =>
  assert.deepEqual(
    keys(filterFeed(
      [{ key: 'a', type: 'web', category: 'macro', sec_id: null, ts: null },
       { key: 'b', type: 'web', category: 'macro', sec_id: null, ts: '2026-01-01T00:00:00Z' }],
      'macro', ctx)),
    ['b', 'a'],
  ));

test('dedupeByKey keeps the first occurrence', () =>
  assert.deepEqual(
    dedupeByKey([{ key: 'a', n: 1 }, { key: 'a', n: 2 }, { key: 'b', n: 3 }]).map((i) => i.n),
    [1, 3],
  ));

test('idsOrNull: an empty id list means "skip the query"', () => {
  assert.equal(idsOrNull([]), null);
  assert.equal(idsOrNull(undefined), null);
  assert.deepEqual(idsOrNull(['A', 'A', 'B']), ['A', 'B']);
});

test('no list tabs without lists', () => assert.deepEqual(listTabs({}), []));

test('list tabs only for non-empty lists', () =>
  assert.deepEqual(listTabs({ corp: ['Z'], eq: [] }), [{ key: 'list:corp', label: 'CORP' }]));

test('EQ tab comes before CORP', () =>
  assert.deepEqual(keys(listTabs({ corp: ['Z'], eq: ['Y'] })), ['list:eq', 'list:corp']));

import { scopedQueries } from '../src/feedScopes.js';
const shape = (qs) => qs.map((q) => `${q.table}:${q.kind}:${(q.ids || []).join('+')}`);

test('scopes: empty watchlist and no lists -> only the two general macro queries', () =>
  assert.deepEqual(shape(scopedQueries({ watchSecIds: [], basketIds: [], lists: {} })), ['news:macro:', 'emails:macro:']));

test('scopes: mine, basket and each non-empty list get all three tables', () =>
  assert.deepEqual(
    shape(scopedQueries({ watchSecIds: ['A'], basketIds: ['E'], lists: { eq: ['X'], corp: [] } })),
    ['news:ids:A', 'emails:ids:A', 'filings:ids:A', 'news:macro:', 'emails:macro:',
     'news:ids:E', 'emails:ids:E', 'filings:ids:E', 'news:ids:X', 'emails:ids:X', 'filings:ids:X'],
  ));

test('scopes: no arguments at all still yields the macro queries', () =>
  assert.deepEqual(shape(scopedQueries()), ['news:macro:', 'emails:macro:']));

import { groupLists, tabFromSearch } from '../src/feedScopes.js';

test('groupLists: rows -> ids per list, placed members only', () =>
  assert.deepEqual(
    groupLists([
      { list_key: 'corp', sec_id: 'A' }, { list_key: 'eq', sec_id: 'B' },
      { list_key: 'corp', sec_id: 'C' }, { list_key: 'corp', sec_id: null },
    ]),
    { corp: ['A', 'C'], eq: ['B'] },
  ));

test('groupLists: nothing readable -> no lists', () => {
  assert.deepEqual(groupLists([]), {});
  assert.deepEqual(groupLists(undefined), {});
});

test('tabFromSearch reads a known tab from the URL', () => {
  assert.equal(tabFromSearch('?tab=list:corp'), 'list:corp');
  assert.equal(tabFromSearch('?tab=list%3Aeq&x=1'), 'list:eq');
  assert.equal(tabFromSearch('?tab=macro'), 'macro');
});

test('tabFromSearch ignores anything it does not know', () => {
  assert.equal(tabFromSearch(''), null);
  assert.equal(tabFromSearch('?tab=list:nope'), null);
  assert.equal(tabFromSearch('?tab=<script>'), null);
});
