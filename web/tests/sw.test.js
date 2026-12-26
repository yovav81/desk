import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Run the real service worker file against a fake worker scope and drive its
// event handlers — no browser, no dependency.
function loadWorker({ windows = [] } = {}) {
  const handlers = {};
  const shown = [];
  const opened = [];
  const self = {
    location: { origin: 'https://gold.example' },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: async () => {},
    registration: { showNotification: async (title, opts) => { shown.push({ title, ...opts }); } },
    clients: {
      claim: async () => {},
      matchAll: async () => windows,
      openWindow: async (url) => { opened.push(url); },
    },
  };
  const caches = { open: async () => ({ addAll: async () => {}, put: async () => {} }), keys: async () => [], match: async () => undefined };
  vm.runInNewContext(fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), { self, caches, URL, fetch: async () => ({}) });
  const fire = async (type, event) => {
    let pending;
    handlers[type]({ ...event, waitUntil: (p) => { pending = p; } });
    await pending;
  };
  return { fire, shown, opened };
}
const pushEvent = (payload) => ({ data: { json: () => payload } });

test('a push shows the notification it carries, right-to-left, tagged per list', async () => {
  const w = loadWorker();
  await w.fire('push', pushEvent({ title: 'CORP — 2 כותרות', body: 'א\nב', tag: 'gold-corp', url: '/?tab=list:corp' }));
  assert.equal(w.shown.length, 1);
  const n = w.shown[0];
  assert.deepEqual([n.title, n.body, n.tag, n.dir, n.lang, n.data.url], ['CORP — 2 כותרות', 'א\nב', 'gold-corp', 'rtl', 'he', '/?tab=list:corp']);
  assert.equal(n.icon, '/icons/icon-192.png');
});

test('a push with no readable payload still shows something', async () => {
  const w = loadWorker();
  await w.fire('push', { data: { json: () => { throw new Error('bad json'); } } });
  await w.fire('push', { data: null });
  assert.deepEqual(w.shown.map((n) => [n.title, n.data.url]), [['GOLD', '/'], ['GOLD', '/']]);
});

const click = (url) => ({ notification: { close() { this.closed = true; }, data: { url } } });

test('tapping the notification opens the app on the list tab when no window is open', async () => {
  const w = loadWorker();
  await w.fire('notificationclick', click('/?tab=list:corp'));
  assert.deepEqual(w.opened, ['https://gold.example/?tab=list:corp']);
});

test('tapping it with the app already open navigates that window and focuses it', async () => {
  const seen = [];
  const win = { navigate: async (url) => { seen.push(['navigate', url]); return win; }, focus: async () => { seen.push(['focus']); } };
  const w = loadWorker({ windows: [win] });
  await w.fire('notificationclick', click('/?tab=list:eq'));
  assert.deepEqual(seen, [['navigate', 'https://gold.example/?tab=list:eq'], ['focus']]);
  assert.deepEqual(w.opened, []);
});

test('an item link opens the article itself, in its own window, and leaves the open GOLD window alone', async () => {
  const seen = [];
  const win = { navigate: async (url) => { seen.push(url); return win; }, focus: async () => {} };
  const w = loadWorker({ windows: [win] });
  await w.fire('notificationclick', click('https://news.example/a/1?x=2'));
  assert.deepEqual(w.opened, ['https://news.example/a/1?x=2']);
  assert.deepEqual(seen, []);
});

test('only http(s) links are ever opened; anything else lands on GOLD', async () => {
  const w = loadWorker();
  for (const bad of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'ftp://files.example/x', 'intent://evil#Intent;end']) {
    await w.fire('notificationclick', click(bad));
  }
  assert.deepEqual(w.opened, Array(4).fill('https://gold.example/'));
});

test('tapping closes the notification', async () => {
  const w = loadWorker();
  const ev = click('/');
  await w.fire('notificationclick', ev);
  assert.equal(ev.notification.closed, true);
});
