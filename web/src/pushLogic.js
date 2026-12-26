// Pure helpers for push notifications — no browser globals read here, so the
// decisions are unit-tested under node (web/tests/pushLogic.test.js).

// pushManager.subscribe() wants the VAPID public key as bytes; it is stored and
// served as base64url text.
export function urlBase64ToUint8Array(b64u) {
  const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
  const raw = atob((b64u + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export const PUSH_LISTS = [
  ['eq', 'EQ'],
  ['corp', 'CORP'],
];

// Flip one list on/off, keeping the canonical order.
export function toggleList(lists, key) {
  const on = new Set(lists);
  if (on.has(key)) on.delete(key);
  else on.add(key);
  return PUSH_LISTS.map(([k]) => k).filter((k) => on.has(k));
}

// 'ok' | 'ios-install' | 'unsupported'. On an iPhone/iPad web push exists only
// inside the app installed to the home screen — in a Safari tab the API is
// simply absent, and the useful thing to say is "install it", not "unsupported".
export function pushSupport({ hasServiceWorker, hasPushManager, hasNotification, isIos, isStandalone }) {
  if (hasServiceWorker && hasPushManager && hasNotification) return 'ok';
  if (isIos && !isStandalone) return 'ios-install';
  return 'unsupported';
}
