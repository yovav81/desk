// Web Push with nothing but node:crypto — no dependency to pin, audit or patch.
//
//   RFC 8291  message encryption (ECDH P-256 + HKDF-SHA256 + AES-128-GCM,
//             "aes128gcm" content coding, one record)
//   RFC 8292  VAPID: a short-lived ES256 JWT that tells the push service who
//             is sending, bound to that service's origin
//
// tests/webpush.test.mjs pins encrypt() to the RFC's own worked example byte
// for byte, and round-trips a fresh message through an independent receiver.
import crypto from 'node:crypto';

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const b64uDecode = (str) => Buffer.from(str, 'base64url');

const CURVE = 'prime256v1';
const RECORD_SIZE = 4096;
// One record carries the payload, a 1-byte delimiter and the 16-byte GCM tag.
// Push services cap a message near 4KB, so a notification must fit in one.
const MAX_PAYLOAD = RECORD_SIZE - 16 - 1 - 1000;

const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

export function generateVapidKeys() {
  const ecdh = crypto.createECDH(CURVE);
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

// `salt` and `localPrivateKey` exist for the RFC test vector only; in normal
// use both are generated fresh for every message, as the RFC requires.
export function encrypt({ payload, p256dh, auth, salt, localPrivateKey }) {
  const plain = Buffer.from(payload);
  if (plain.length > MAX_PAYLOAD) throw new Error(`payload too large for one push record (${plain.length} bytes)`);
  const uaPublic = b64uDecode(p256dh);
  const authSecret = b64uDecode(auth);

  const local = crypto.createECDH(CURVE);
  if (localPrivateKey) local.setPrivateKey(localPrivateKey);
  else local.generateKeys();
  const asPublic = local.getPublicKey();
  const shared = local.computeSecret(uaPublic);

  // RFC 8291 §3.3–3.4: fold the subscription's auth secret into the key material.
  const ikm = hkdf(shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const useSalt = salt || crypto.randomBytes(16);
  const cek = hkdf(ikm, useSalt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, useSalt, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 = "last record" padding delimiter (RFC 8188 §2).
  const sealed = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  // Header: salt(16) | record size(4, big-endian) | key id length(1) | key id.
  const header = Buffer.alloc(21);
  useSalt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, sealed]);
}

export function vapidAuthorization({ endpoint, vapid, now = Date.now() }) {
  const pub = b64uDecode(vapid.publicKey);
  const key = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: vapid.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) },
    format: 'jwk',
  });
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  // 12h: well inside the 24h the RFC allows, so clock skew can't expire it early.
  const claims = b64u(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapid.subject,
  }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// Returns { status }: the push service's HTTP status, or 0 when the request
// itself failed. Never throws and never returns the endpoint — an endpoint is a
// capability URL and must not end up in a log line.
export async function sendPush({ subscription, payload, vapid, ttl = 12 * 3600, urgency = 'normal', fetchImpl = fetch }) {
  try {
    const body = encrypt({ payload, p256dh: subscription.p256dh, auth: subscription.auth });
    const res = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: urgency,
        Authorization: vapidAuthorization({ endpoint: subscription.endpoint, vapid }),
      },
      body,
      signal: AbortSignal.timeout(15000), // a stuck push service must not hang the round
    });
    return { status: res.status };
  } catch {
    return { status: 0 };
  }
}
