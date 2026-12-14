// Standard Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload
// encryption (RFC 8291 / RFC 8188). Node's built-in crypto only, no packages.
// Nothing in this file logs keys, endpoints, or payloads.

import {
  createECDH,
  createHmac,
  createCipheriv,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';

export function b64u(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

export function fromB64u(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(text)) throw new Error('not base64url');
  return Buffer.from(text.replace(/=+$/, ''), 'base64url');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

/** A fresh VAPID key pair, as a JWK private key (P-256). */
export function generateVapidKeys() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d };
}

export function vapidPublicKey(jwk) {
  return b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)]));
}

export function vapidHeader(jwk, endpoint, subject, nowSeconds = Math.floor(Date.now() / 1000)) {
  const audience = new URL(endpoint).origin;
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: audience, exp: nowSeconds + 12 * 3600, sub: subject }));
  const unsigned = `${header}.${claims}`;
  const key = createPrivateKey({ key: jwk, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${vapidPublicKey(jwk)}`;
}

/** RFC 8291 encryption of one small payload for one subscription. */
export function encryptPayload(plaintext, p256dh, authSecret, { salt = randomBytes(16), ecdh = null } = {}) {
  const uaPublic = fromB64u(p256dh);
  const auth = fromB64u(authSecret);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('bad p256dh');
  if (auth.length !== 16) throw new Error('bad auth');
  const local = ecdh || createECDH('prime256v1');
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const shared = local.computeSecret(uaPublic);
  const prkKey = hmac(auth, shared);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** Push services Family is willing to talk to. Anything else is refused (no SSRF). */
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

export function endpointAllowed(endpoint, testHosts = []) {
  let url;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.username || url.password) return false;
  if (testHosts.includes(url.host)) return url.protocol === 'http:' || url.protocol === 'https:';
  if (url.protocol !== 'https:' || (url.port && url.port !== '443')) return false;
  return PUSH_HOSTS.some((pattern) => pattern.test(url.hostname));
}

/** Send one push. Returns the push service's HTTP status (0 on network error). */
export async function sendPush(subscription, payload, { jwk, subject, ttl = 3600, urgency = 'high', fetchImpl = fetch } = {}) {
  const body = encryptPayload(JSON.stringify(payload), subscription.keys.p256dh, subscription.keys.auth);
  try {
    const response = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidHeader(jwk, subscription.endpoint, subject),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: urgency,
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
    try { await response.arrayBuffer(); } catch { /* ignore body */ }
    return response.status;
  } catch {
    return 0;
  }
}
