// Family notification helper (stock Node.js, built-in modules only).
// - Holds the app's private notification (VAPID) key in /data/vapid.json (owner-only, never printed).
// - Listens on 127.0.0.1 only, inside the web container's network namespace, so only the Family api
//   can ask it to send. nginx does not pass anything to it.
// - Only sends to the standard push services (Apple, Google, Mozilla, Microsoft). It never logs keys,
//   push addresses or notification text.
// - Lesson from Eyes 1.1.5: start as root only to hand the data folder to uid 1000 (chown while root),
//   then drop to 1000 for good (setuid), then tighten permissions as the owner (chmod after the switch).
import { createServer } from 'node:http';
import { chmodSync, lchownSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { endpointAllowed, generateVapidKeys, sendPush, vapidPublicKey } from './webpush.mjs';

const MAX_BODY = 8192;
const log = (line) => console.log(`[family-push] ${line}`);

export function startHelper({
  dataDir = process.env.FAMILY_PUSH_DATA || '/data',
  port = Number(process.env.FAMILY_PUSH_PORT || 8091),
  host = process.env.FAMILY_PUSH_HOST || '127.0.0.1',
  subject = process.env.FAMILY_PUSH_SUBJECT || 'https://github.com/yourdadyourmom8013/Party-App',
  testHosts = (process.env.FAMILY_PUSH_TEST_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
} = {}) {
  const keyFile = join(dataDir, 'vapid.json');
  let storage = 'ok';
  let jwk = null;
  let text = null;
  try {
    text = readFileSync(keyFile, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') storage = 'unreadable';
  }
  if (text !== null) {
    try {
      const k = JSON.parse(text);
      if (k && k.d && k.x && k.y) jwk = k; else storage = 'unreadable';
    } catch { storage = 'unreadable'; }
  }
  if (!jwk) {
    jwk = generateVapidKeys();
    if (storage === 'ok') {
      // brand new key: save it owner-only. An existing but unreadable key file is never replaced.
      try {
        mkdirSync(dataDir, { recursive: true });
        const tmp = `${keyFile}.tmp`;
        writeFileSync(tmp, JSON.stringify(jwk), { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, keyFile);
        log('made a new notification key and saved it (owner-only)');
      } catch {
        storage = 'not-writable';
        log('warning: cannot save the notification key; using a temporary one until the folder is fixed');
      }
    } else {
      log('warning: the saved notification key could not be read; using a temporary one (the file is left untouched)');
    }
  }
  const publicKey = vapidPublicKey(jwk);

  function reply(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  const server = createServer((req, res) => {
    const remote = req.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return reply(res, 403, { error: 'forbidden' });
    const path = (req.url || '').split('?')[0];
    if (req.method === 'GET' && path === '/health') return reply(res, 200, { ok: true, storage, key: storage === 'ok' ? 'saved' : 'temporary' });
    if (req.method === 'GET' && path === '/key') return reply(res, 200, { publicKey });
    if (req.method === 'POST' && path === '/send') {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reply(res, 413, { error: 'too-large' }); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', async () => {
        if (size > MAX_BODY) return;
        let msg;
        try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(res, 400, { error: 'bad-request' }); }
        const sub = msg && msg.subscription;
        if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
          return reply(res, 400, { error: 'bad-subscription' });
        }
        if (!endpointAllowed(sub.endpoint, testHosts)) return reply(res, 400, { error: 'push-service-not-allowed' });
        let status = 0;
        try {
          status = await sendPush(sub, msg.payload || {}, {
            jwk, subject, ttl: Math.min(Math.max(Number(msg.ttl) || 3600, 0), 86400), urgency: msg.urgency === 'normal' ? 'normal' : 'high',
          });
        } catch {
          return reply(res, 400, { error: 'bad-subscription' });
        }
        return reply(res, 200, { status });
      });
      return undefined;
    }
    return reply(res, 404, { error: 'not-found' });
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      log(`ready on ${host}:${server.address().port} (key ${storage === 'ok' ? 'saved' : 'temporary'})`);
      resolve({ port: server.address().port, publicKey, close: () => new Promise((d) => server.close(() => d())) });
    });
  });
}

/** Root only long enough to give the data folder to the app user, then never again. */
export function dropPrivileges(dataDir, runAs = process.env.FAMILY_PUSH_RUN_AS || '1000:1000') {
  const warn = (text) => log(`note: ${text}`);
  const attempt = (what, fn) => {
    try { fn(); return true; } catch (error) { warn(`could not ${what} (${error.code || 'error'}); carrying on`); return false; }
  };
  const owned = (path) => {
    try { const i = lstatSync(path); return { uid: i.uid, gid: i.gid, link: i.isSymbolicLink() }; } catch { return null; }
  };
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) {
    const [uid, gid] = runAs.split(':').map(Number);
    if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid === 0) throw new Error('FAMILY_PUSH_RUN_AS must be a non-root uid:gid');
    attempt('create the data folder', () => mkdirSync(dataDir, { recursive: true }));
    // 1) chown while still root (needs CAP_CHOWN). Never follow links, never delete anything.
    for (const path of [dataDir, join(dataDir, 'vapid.json')]) {
      const info = owned(path);
      if (!info || info.link) continue;
      if (info.uid !== uid || info.gid !== gid) attempt('give the data to the app user', () => lchownSync(path, uid, gid));
    }
    // 2) leave root for good before reading the key or opening the port.
    attempt('clear extra groups', () => process.setgroups?.([gid]));
    attempt('switch group', () => process.setgid(gid));
    attempt('switch user', () => process.setuid(uid));
    if (process.getuid() === 0) warn('still running as root');
  }
  // 3) chmod as the owner (root without CAP_FOWNER can't chmod someone else's file: the Eyes 1.1.2 crash).
  const me = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const [path, mode] of [[dataDir, 0o700], [join(dataDir, 'vapid.json'), 0o600]]) {
    const info = owned(path);
    if (!info || info.link) continue;
    if (me !== null && info.uid !== me) { warn('a data file belongs to another user; leaving its permissions alone'); continue; }
    attempt('set private permissions', () => chmodSync(path, mode));
  }
  if (!isRoot) return 'not-root';
  return process.getuid() === 0 ? 'root' : 'dropped';
}

if (process.argv[1] && /push-helper\.mjs$/.test(process.argv[1])) {
  const stop = () => process.exit(0);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const dataDir = process.env.FAMILY_PUSH_DATA || '/data';
  const how = dropPrivileges(dataDir);
  log(`running as uid ${process.getuid?.()} (${how})`);
  await startHelper({ dataDir });
}
