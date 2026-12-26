import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { b64u, b64uDecode, encrypt, generateVapidKeys, sendPush, vapidAuthorization } from '../webpush.mjs';

// RFC 8291, section 5 + appendix A (the specification's own worked example).
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

// The RECEIVER's side of RFC 8291, written independently of encrypt() so the
// round-trip test is not the implementation checking itself.
function decrypt(body, { uaPrivate, uaPublic, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const data = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const secret = ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, info, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  const end = plain.lastIndexOf(2);
  return plain.subarray(0, end);
}

test('encrypt reproduces the RFC 8291 example byte for byte', () => {
  const body = encrypt({
    payload: Buffer.from(RFC.plaintext), p256dh: RFC.uaPublic, auth: RFC.auth,
    salt: b64uDecode(RFC.salt), localPrivateKey: b64uDecode(RFC.asPrivate),
  });
  assert.equal(b64u(body), RFC.body);
});

test('a message encrypted with fresh keys decrypts on the receiving side (Hebrew payload)', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const payload = Buffer.from(JSON.stringify({ title: 'CORP — 2 כותרות', body: 'מליסרון מדווחת' }));
  const body = encrypt({ payload, p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) });
  const out = decrypt(body, { uaPrivate: ua.getPrivateKey(), uaPublic: ua.getPublicKey(), auth });
  assert.deepEqual(JSON.parse(out.toString('utf8')), { title: 'CORP — 2 כותרות', body: 'מליסרון מדווחת' });
});

test('two encryptions of the same payload differ (fresh salt and key each time)', () => {
  const args = { payload: Buffer.from('x'), p256dh: RFC.uaPublic, auth: RFC.auth };
  assert.notEqual(b64u(encrypt(args)), b64u(encrypt(args)));
});

test('a payload too large for one record is refused, not truncated', () => {
  assert.throws(() => encrypt({ payload: Buffer.alloc(4000), p256dh: RFC.uaPublic, auth: RFC.auth }), /too large/);
});

test('generateVapidKeys returns an uncompressed P-256 point and a 32-byte scalar', () => {
  const k = generateVapidKeys();
  assert.equal(b64uDecode(k.publicKey).length, 65);
  assert.equal(b64uDecode(k.publicKey)[0], 4);
  assert.equal(b64uDecode(k.privateKey).length, 32);
});

test('VAPID header is a JWT the public key verifies, scoped to the push service origin', () => {
  const k = generateVapidKeys();
  const now = Date.UTC(2026, 11, 26, 20, 0, 0);
  const header = vapidAuthorization({
    endpoint: 'https://push.example.net/send/abc123?x=1',
    vapid: { ...k, subject: 'https://gold.example' }, now,
  });
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(m, header);
  assert.equal(m[4], k.publicKey);
  assert.deepEqual(JSON.parse(b64uDecode(m[1])), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(b64uDecode(m[2])), {
    aud: 'https://push.example.net', exp: now / 1000 + 12 * 3600, sub: 'https://gold.example',
  });
  const pub = b64uDecode(k.publicKey);
  const key = crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk',
  });
  const ok = crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, b64uDecode(m[3]));
  assert.equal(ok, true);
});

test('sendPush posts an aes128gcm body with the Web Push headers and reports the status', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { status: 201 };
  };
  const res = await sendPush({
    subscription: { endpoint: 'https://push.example.net/send/abc', p256dh: RFC.uaPublic, auth: RFC.auth },
    payload: Buffer.from('{"title":"t"}'), vapid: { ...generateVapidKeys(), subject: 'https://gold.example' }, fetchImpl,
  });
  assert.deepEqual(res, { status: 201 });
  const { url, init } = calls[0];
  assert.equal(url, 'https://push.example.net/send/abc');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(init.headers.TTL, '43200');
  assert.equal(init.headers.Urgency, 'normal');
  assert.match(init.headers.Authorization, /^vapid t=.+, k=.+$/);
  assert.ok(Buffer.isBuffer(init.body) && init.body.length > 86 + 16);
});

test('sendPush turns a network failure into status 0 instead of throwing', async () => {
  const res = await sendPush({
    subscription: { endpoint: 'https://push.example.net/send/abc', p256dh: RFC.uaPublic, auth: RFC.auth },
    payload: Buffer.from('x'), vapid: { ...generateVapidKeys(), subject: 'https://gold.example' },
    fetchImpl: async () => { throw new Error('socket hang up'); },
  });
  assert.deepEqual(res, { status: 0 });
});

test('a push request has a time limit, so one stuck push service cannot hang the round', async () => {
  let signal;
  await sendPush({
    subscription: { endpoint: 'https://push.example.net/send/abc', p256dh: RFC.uaPublic, auth: RFC.auth },
    payload: Buffer.from('x'), vapid: { ...generateVapidKeys(), subject: 'https://gold.example' },
    fetchImpl: async (url, init) => { signal = init.signal; return { status: 201 }; },
  });
  assert.equal(signal instanceof AbortSignal, true);
});
