import test from 'node:test';
import assert from 'node:assert/strict';
import { pushSupport, toggleList, urlBase64ToUint8Array } from '../src/pushLogic.js';

test('VAPID public key (base64url) becomes the byte array subscribe() needs', () => {
  const key = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
  const bytes = urlBase64ToUint8Array(key);
  assert.equal(bytes instanceof Uint8Array, true);
  assert.equal(bytes.length, 65);
  assert.deepEqual(Buffer.from(bytes), Buffer.from(key, 'base64url'));
});

test('toggleList adds and removes, keeping a stable order', () => {
  assert.deepEqual(toggleList(['eq', 'corp'], 'eq'), ['corp']);
  assert.deepEqual(toggleList(['corp'], 'eq'), ['eq', 'corp']);
  assert.deepEqual(toggleList([], 'corp'), ['corp']);
});

const full = { hasServiceWorker: true, hasPushManager: true, hasNotification: true, isIos: false, isStandalone: false };

test('a browser with every API is supported', () => assert.equal(pushSupport(full), 'ok'));

test('an iPhone in a browser tab must install the app first', () =>
  assert.equal(pushSupport({ ...full, hasPushManager: false, isIos: true }), 'ios-install'));

test('an installed iPhone app with the API is supported', () =>
  assert.equal(pushSupport({ ...full, isIos: true, isStandalone: true }), 'ok'));

test('anything missing elsewhere is unsupported', () => {
  assert.equal(pushSupport({ ...full, hasNotification: false }), 'unsupported');
  assert.equal(pushSupport({ ...full, hasServiceWorker: false }), 'unsupported');
});
