// server/push-server.mjs
import { createServer } from "node:http";
import { chmodSync as chmodSync5, existsSync as existsSync8, lchownSync, lstatSync as lstatSync2, mkdirSync as mkdirSync5, readFileSync as readFileSync9, renameSync as renameSync8, writeFileSync as writeFileSync9 } from "node:fs";
import { join as join9 } from "node:path";

// server/webpush.mjs
import {
  createECDH,
  createHmac,
  createCipheriv,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign
} from "node:crypto";
function b64u(buffer) {
  return Buffer.from(buffer).toString("base64url");
}
function fromB64u(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(text)) throw new Error("not base64url");
  return Buffer.from(text.replace(/=+$/, ""), "base64url");
}
function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}
function generateVapidKeys() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d };
}
function vapidPublicKey(jwk) {
  return b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)]));
}
function vapidHeader(jwk, endpoint, subject, nowSeconds = Math.floor(Date.now() / 1e3)) {
  const audience = new URL(endpoint).origin;
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(JSON.stringify({ aud: audience, exp: nowSeconds + 12 * 3600, sub: subject }));
  const unsigned = `${header}.${claims}`;
  const key = createPrivateKey({ key: jwk, format: "jwk" });
  const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${vapidPublicKey(jwk)}`;
}
function encryptPayload(plaintext, p256dh, authSecret, { salt = randomBytes(16), ecdh = null } = {}) {
  const uaPublic = fromB64u(p256dh);
  const auth = fromB64u(authSecret);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("bad p256dh");
  if (auth.length !== 16) throw new Error("bad auth");
  const local = ecdh || createECDH("prime256v1");
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const shared = local.computeSecret(uaPublic);
  const prkKey = hmac(auth, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0")).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}
var PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/
];
function endpointAllowed(endpoint, testHosts = []) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (testHosts.includes(url.host)) return url.protocol === "http:" || url.protocol === "https:";
  if (url.protocol !== "https:" || url.port && url.port !== "443") return false;
  return PUSH_HOSTS.some((pattern) => pattern.test(url.hostname));
}
async function sendPush(subscription, payload, { jwk, subject, ttl = 3600, urgency = "high", fetchImpl = fetch } = {}) {
  const body = encryptPayload(JSON.stringify(payload), subscription.keys.p256dh, subscription.keys.auth);
  try {
    const response = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers: {
        Authorization: vapidHeader(jwk, subscription.endpoint, subject),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(ttl),
        Urgency: urgency
      },
      body,
      signal: AbortSignal.timeout(1e4)
    });
    try {
      await response.arrayBuffer();
    } catch {
    }
    return response.status;
  } catch {
    return 0;
  }
}

// server/rumble-core.mjs
var EMBED_ID = /^(?:u[0-9a-z]{1,16}\.)?v[0-9a-z]{3,16}$/i;
var PAGE = /^\/v[0-9a-z]{3,16}(-[^/]*)?\.html$/i;
var RUMBLE_OEMBED = "https://rumble.com/api/Media/oembed.json";
function cleanRumblePage(value) {
  if (typeof value !== "string" || value.length > 600) return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" || url.hostname !== "rumble.com" && url.hostname !== "www.rumble.com") return "";
  if (url.username || url.password || url.port) return "";
  if (!PAGE.test(url.pathname)) return "";
  return "https://rumble.com" + url.pathname;
}
function embedIdFromOembed(json) {
  if (!json || typeof json !== "object" || typeof json.html !== "string") return "";
  const match = json.html.match(/src=\\?"https:\/\/rumble\.com\/embed\/([0-9a-z.]{4,40})\/?/i);
  if (!match || !EMBED_ID.test(match[1])) return "";
  return match[1];
}
async function resolveRumbleEmbed(pageUrl, { fetchImpl = fetch, base = RUMBLE_OEMBED, timeoutMs = 8e3 } = {}) {
  const page = cleanRumblePage(pageUrl);
  if (!page) return { ok: false, error: "not a Rumble video page" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(base + "?url=" + encodeURIComponent(page), {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: controller.signal
    });
    if (!response.ok) return { ok: false, error: "Rumble did not find that video" };
    const text = await response.text();
    if (text.length > 2e5) return { ok: false, error: "Rumble answered oddly" };
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: "Rumble answered oddly" };
    }
    const id = embedIdFromOembed(json);
    if (!id) return { ok: false, error: "Rumble did not give a player id" };
    return { ok: true, id };
  } catch {
    return { ok: false, error: "Could not reach Rumble" };
  } finally {
    clearTimeout(timer);
  }
}

// server/search-core.mjs
var UA = "JamBandBoyBand/1.3 (private home app)";
var MAX_TEXT = 2e5;
var YT_INSTANCES = [
  { kind: "piped", base: "https://api.piped.private.coffee" },
  { kind: "piped", base: "https://pipedapi.kavin.rocks" },
  { kind: "invidious", base: "https://inv.nadeko.net" },
  { kind: "invidious", base: "https://invidious.nerdvpn.de" }
];
function clip(value, n = 160) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n) : "";
}
function year(value) {
  const m = String(value || "").match(/\b(19[4-9]\d|20[0-4]\d)\b/);
  return m ? Number(m[1]) : null;
}
function day(value) {
  const m = String(value || "").match(/\b(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}
var MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
var MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
var THIS_YEAR = () => (/* @__PURE__ */ new Date()).getFullYear();
function fullYear(y) {
  const n = Number(y);
  if (String(y).length === 4) return n;
  return n <= 39 ? 2e3 + n : 1900 + n;
}
function validDate(y, m, d) {
  y = Number(y);
  m = Number(m);
  d = Number(d);
  if (!(y >= 1940 && y <= THIS_YEAR() + 1) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return "";
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return "";
  return y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}
function showDateInText(text) {
  const t = String(text || "");
  let m = t.match(/\b(19[4-9]\d|20[0-4]\d)-(\d{1,2})-(\d{1,2})\b/);
  if (m) {
    const v = validDate(m[1], m[2], m[3]);
    if (v) return v;
  }
  const re = /(?<![\d./-])(\d{1,2})([./-])(\d{1,2})\2(\d{4}|\d{2})(?![\d/-]|\.\d)/g;
  while (m = re.exec(t)) {
    const v = validDate(fullYear(m[4]), m[1], m[3]);
    if (v) return v;
  }
  m = t.match(new RegExp("\\b" + MONTH_RE + "\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+((?:19|20)\\d{2})\\b", "i"));
  if (m) {
    const v = validDate(m[3], MONTH_NAMES.indexOf(m[1].toLowerCase().slice(0, 3)) + 1, m[2]);
    if (v) return v;
  }
  m = t.match(new RegExp("\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+" + MONTH_RE + "\\.?,?\\s+((?:19|20)\\d{2})\\b", "i"));
  if (m) {
    const v = validDate(m[3], MONTH_NAMES.indexOf(m[2].toLowerCase().slice(0, 3)) + 1, m[1]);
    if (v) return v;
  }
  return "";
}
function isoDay(ms) {
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : "";
}
function dateFromAgo(text, now = Date.now()) {
  const m = String(text || "").match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const dayMs = 864e5;
  const span = { second: 1e3, minute: 6e4, hour: 36e5, day: dayMs, week: 7 * dayMs, month: 30.44 * dayMs, year: 365.25 * dayMs }[unit];
  return { date: isoDay(now - n * span), approx: unit === "month" || unit === "year" };
}
function withDates(row, { uploaded = "", ago = "", now = Date.now() } = {}) {
  const show = showDateInText(row.title);
  if (show) return { ...row, date: show, year: Number(show.slice(0, 4)), dateFrom: "show" };
  let posted = uploaded;
  let approx = false;
  if (!posted && ago) {
    const a = dateFromAgo(ago, now);
    if (a) {
      posted = a.date;
      approx = a.approx;
    }
  }
  if (posted) return { ...row, date: posted, year: Number(posted.slice(0, 4)), dateFrom: "posted", ...approx ? { dateApprox: true } : {} };
  const y = year(row.title);
  return y ? { ...row, year: y } : row;
}
async function getJson(fetchImpl, url, timeoutMs = 8e3) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": UA }, redirect: "follow", signal: controller.signal });
    if (!response.ok) throw new Error("status " + response.status);
    const text = await response.text();
    if (text.length > MAX_TEXT * 10) throw new Error("too big");
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}
function lucene(text) {
  return String(text).replace(/[^\p{L}\p{N}' ]/gu, " ").replace(/\s+/g, " ").trim();
}
var SOURCES = [
  {
    id: "archive",
    label: "Live Music Archive",
    media: "audio",
    async search(q, { fetchImpl, base = "https://archive.org" }) {
      const parts = ["collection:etree", "mediatype:etree"];
      const who = lucene(q.band || q.text);
      if (who) parts.push(q.band ? "creator:(" + who + ")" : "(" + who + ")");
      if (q.year) parts.push("year:" + Number(q.year));
      const place = lucene(q.venue || q.city || "");
      if (place) parts.push("(venue:(" + place + ") OR coverage:(" + place + "))");
      const fields = "&fl[]=identifier&fl[]=title&fl[]=date&fl[]=venue&fl[]=coverage&fl[]=creator&rows=30&output=json";
      const head = base + "/advancedsearch.php?q=" + encodeURIComponent(parts.join(" AND "));
      const [popular, newest] = await Promise.allSettled([
        getJson(fetchImpl, head + fields.replace("&rows=30", "&sort[]=downloads+desc&rows=30")),
        getJson(fetchImpl, head + fields.replace("&rows=30", "&sort[]=date+desc&rows=20"))
      ]);
      if (popular.status === "rejected" && newest.status === "rejected") throw popular.reason;
      const docs = [];
      const seen = /* @__PURE__ */ new Set();
      const take = (r, n) => {
        if (r.status === "fulfilled") {
          for (const d of (r.value?.response?.docs || []).slice(0, n)) if (!seen.has(d.identifier)) {
            seen.add(d.identifier);
            docs.push(d);
          }
        }
      };
      take(newest, 20);
      take(popular, 30);
      return docs.filter((d) => /^[A-Za-z0-9._-]{3,100}$/.test(d.identifier || "")).map((d) => ({
        title: clip(d.title),
        artist: clip(Array.isArray(d.creator) ? d.creator[0] : d.creator, 80),
        date: day(d.date),
        year: year(d.date),
        venue: clip(d.venue, 80),
        city: clip(d.coverage, 80),
        kind: "show",
        media: "audio",
        play: { type: "archive", id: d.identifier },
        url: "https://archive.org/details/" + d.identifier,
        ...day(d.date) ? { dateFrom: "show" } : {}
      }));
    }
  },
  {
    id: "relisten",
    label: "Relisten",
    media: "audio",
    async search(q, { fetchImpl, base = "https://api.relisten.net" }) {
      const json = await getJson(fetchImpl, base + "/api/v2/search?q=" + encodeURIComponent(q.band || q.text));
      const out = [];
      for (const a of (json?.Artists || []).slice(0, 3)) {
        if (!/^[a-z0-9-]{1,60}$/.test(a.slug || "")) continue;
        out.push({ title: clip(a.name) + " on Relisten", artist: clip(a.name, 80), kind: "artist", media: "audio", url: "https://relisten.net/" + a.slug });
      }
      for (const s of (json?.Songs || []).slice(0, 10)) {
        const slug = s.slim_artist?.slug;
        if (!/^[a-z0-9-]{1,60}$/.test(slug || "")) continue;
        out.push({ title: clip(s.name), artist: clip(s.slim_artist?.name, 80), kind: "song", media: "audio", url: "https://relisten.net/" + slug });
      }
      return out;
    }
  },
  {
    id: "phishin",
    label: "Phish.in",
    media: "audio",
    match: (q) => /\bphish\b/i.test(q.band || q.text),
    async search(q, { fetchImpl, base = "https://phish.in" }) {
      const params = q.year ? "year=" + Number(q.year) + "&per_page=30" : "per_page=20";
      const json = await getJson(fetchImpl, base + "/api/v2/shows?" + params);
      return (json?.shows || []).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s.date || "")).map((s) => ({
        title: "Phish " + s.date + (s.venue_name ? " " + clip(s.venue_name, 80) : ""),
        artist: "Phish",
        date: s.date,
        year: year(s.date),
        venue: clip(s.venue_name || s.venue?.name, 80),
        city: clip(s.venue?.location, 80),
        kind: "show",
        media: "audio",
        url: "https://phish.in/" + s.date
      }));
    }
  },
  {
    id: "youtube",
    label: "YouTube",
    media: "video",
    async search(q, { fetchImpl, instances = YT_INSTANCES, now = Date.now() }) {
      let lastError = null;
      for (const inst of instances) {
        try {
          if (inst.kind === "piped") {
            const rows = await pipedSearch(fetchImpl, inst.base, q, now);
            if (rows.length) return rows;
          } else {
            const json = await getJson(fetchImpl, inst.base + "/api/v1/search?q=" + encodeURIComponent(q.text) + "&type=video", 6e3);
            if (Array.isArray(json) && json.length) {
              return json.filter((x) => /^[A-Za-z0-9_-]{11}$/.test(x.videoId || "")).slice(0, 25).map((x) => ytRow({
                id: x.videoId,
                title: x.title,
                by: x.author,
                secs: x.lengthSeconds,
                published: x.published,
                ago: x.publishedText,
                live: Boolean(x.liveNow || Number(x.lengthSeconds) === 0 && /live/i.test(String(x.publishedText || "") + " " + String(x.title || "")))
              }, now));
            }
          }
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError || new Error("no YouTube helper answered");
    }
  },
  {
    id: "dailymotion",
    label: "Dailymotion",
    media: "video",
    async search(q, { fetchImpl, base = "https://api.dailymotion.com" }) {
      const json = await getJson(fetchImpl, base + "/videos?search=" + encodeURIComponent(q.text) + "&fields=id,title,duration,owner.screenname,created_time&limit=15");
      return (json?.list || []).filter((v) => /^[a-z0-9]{5,12}$/i.test(v.id || "")).map((v) => withDates({
        title: clip(v.title),
        artist: clip(v["owner.screenname"], 80),
        seconds: Number(v.duration) || 0,
        kind: Number(v.duration) > 1800 ? "show" : "song",
        media: "video",
        url: "https://www.dailymotion.com/video/" + v.id
      }, { uploaded: Number(v.created_time) > 0 ? isoDay(Number(v.created_time) * 1e3) : "" }));
    }
  },
  {
    id: "peertube",
    label: "PeerTube",
    media: "video",
    async search(q, { fetchImpl, base = "https://sepiasearch.org" }) {
      const json = await getJson(fetchImpl, base + "/api/v1/search/videos?search=" + encodeURIComponent(q.text) + "&count=10");
      return (json?.data || []).filter((v) => typeof v.url === "string" && v.url.startsWith("https://")).map((v) => withDates({
        title: clip(v.name),
        artist: clip(v.channel?.displayName || v.account?.displayName, 80),
        seconds: Number(v.duration) || 0,
        kind: Number(v.duration) > 1800 ? "show" : "song",
        media: "video",
        url: v.url.slice(0, 500)
      }, { uploaded: day(v.originallyPublishedAt || v.publishedAt) }));
    }
  },
  {
    id: "itunes",
    label: "Apple Music",
    media: "audio",
    async search(q, { fetchImpl, base = "https://itunes.apple.com" }) {
      const json = await getJson(fetchImpl, base + "/search?term=" + encodeURIComponent(q.text) + "&media=music&entity=song&limit=10");
      return (json?.results || []).filter((t) => typeof t.trackViewUrl === "string" && t.trackViewUrl.startsWith("https://music.apple.com/")).map((t) => ({
        title: clip(t.trackName),
        artist: clip(t.artistName, 80),
        year: year(t.releaseDate),
        seconds: Math.round((t.trackTimeMillis || 0) / 1e3),
        kind: "song",
        media: "audio",
        url: t.trackViewUrl.slice(0, 500),
        album: clip(t.collectionName, 80)
      }));
    }
  },
  {
    id: "deezer",
    label: "Deezer",
    media: "audio",
    async search(q, { fetchImpl, base = "https://api.deezer.com" }) {
      const json = await getJson(fetchImpl, base + "/search?q=" + encodeURIComponent(q.text) + "&limit=10");
      return (json?.data || []).filter((t) => Number.isInteger(t.id)).map((t) => ({
        title: clip(t.title),
        artist: clip(t.artist?.name, 80),
        seconds: Number(t.duration) || 0,
        kind: "song",
        media: "audio",
        url: "https://www.deezer.com/track/" + t.id,
        album: clip(t.album?.title, 80)
      }));
    }
  }
];
var LINK_SOURCES = [
  { id: "youtube-link", label: "YouTube", url: (t) => "https://www.youtube.com/results?search_query=" + encodeURIComponent(t) },
  { id: "nugs", label: "nugs", url: (t) => "https://play.nugs.net/search/" + encodeURIComponent(t) },
  { id: "spotify", label: "Spotify", url: (t) => "https://open.spotify.com/search/" + encodeURIComponent(t) },
  { id: "applemusic", label: "Apple Music", url: (t) => "https://music.apple.com/us/search?term=" + encodeURIComponent(t) },
  { id: "amazon", label: "Amazon Music", url: (t) => "https://music.amazon.com/search/" + encodeURIComponent(t) },
  { id: "bandcamp", label: "Bandcamp", url: (t) => "https://bandcamp.com/search?q=" + encodeURIComponent(t) },
  { id: "soundcloud", label: "SoundCloud", url: (t) => "https://soundcloud.com/search?q=" + encodeURIComponent(t) },
  { id: "rumble", label: "Rumble", url: (t) => "https://rumble.com/search/video?q=" + encodeURIComponent(t) },
  { id: "vimeo", label: "Vimeo", url: (t) => "https://vimeo.com/search?q=" + encodeURIComponent(t) },
  { id: "archive-link", label: "Internet Archive", url: (t) => "https://archive.org/search?query=" + encodeURIComponent(t) },
  { id: "relisten-link", label: "Relisten", url: () => "https://relisten.net/" },
  { id: "setlistfm", label: "setlist.fm", url: (t) => "https://www.setlist.fm/search?query=" + encodeURIComponent(t) }
];
function pipedItems(json) {
  return (json?.items || []).filter((it) => !it.type || it.type === "stream").map((it) => ({
    id: String(it.url || "").match(/[?&]v=([A-Za-z0-9_-]{11})/)?.[1],
    title: it.title,
    by: it.uploaderName,
    secs: it.duration,
    ago: it.uploadedDate,
    uploaded: Number(it.uploaded) > 0 ? isoDay(Number(it.uploaded)) : "",
    live: Boolean(it.liveNow || it.livestream || Number(it.duration) === -1 || Number(it.duration) === 0 && !it.uploaded && !it.uploadedDate)
  })).filter((x) => x.id);
}
async function pipedSearch(fetchImpl, base, q, now) {
  const get = (text2) => getJson(fetchImpl, base + "/search?q=" + encodeURIComponent(text2) + "&filter=videos", 7e3);
  const text = q.text;
  const thisYear = new Date(now).getFullYear();
  const typedYear = /\b(19|20)\d{2}\b/.test(text) || Boolean(q.year);
  const jobs = [get(text)];
  const wantsLiveExtra = !typedYear && !/\blive\b/i.test(text);
  if (!typedYear) jobs.push(get(text + " " + thisYear), get(text + " " + (thisYear - 1)));
  if (wantsLiveExtra) jobs.push(get(text + " live"));
  const settled = await Promise.allSettled(jobs);
  if (settled.every((r) => r.status === "rejected")) throw settled[0].reason;
  const lists = settled.map((r) => r.status === "fulfilled" ? pipedItems(r.value) : []);
  const liveExtraIdx = wantsLiveExtra ? lists.length - 1 : -1;
  const first = settled[0].status === "fulfilled" ? settled[0].value : null;
  let nextPageIdx = -1;
  if (first && typeof first.nextpage === "string" && first.nextpage.length < 4e3) {
    try {
      const np = await getJson(fetchImpl, base + "/nextpage/search?nextpage=" + encodeURIComponent(first.nextpage) + "&q=" + encodeURIComponent(text) + "&filter=videos", 7e3);
      nextPageIdx = lists.length;
      lists.push(pipedItems(np));
    } catch {
    }
  }
  if (!lists.some((l) => l.length) && settled[0].status === "rejected") throw settled[0].reason;
  const need = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
  const namesBand = (x) => {
    const hay = (String(x.title || "") + " " + String(x.by || "")).toLowerCase();
    return need.every((w) => hay.includes(w));
  };
  const plain = new Set([...lists[0] || [], ...nextPageIdx >= 0 ? lists[nextPageIdx] || [] : []].map((x) => x.id));
  const order = typedYear ? [0, ...nextPageIdx >= 0 ? [nextPageIdx] : []] : [1, 2, 0, ...nextPageIdx >= 0 ? [nextPageIdx] : [], ...liveExtraIdx >= 0 ? [liveExtraIdx] : []];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const i2 of order) for (const x of lists[i2] || []) {
    if (seen.has(x.id)) continue;
    if (!plain.has(x.id) && !namesBand(x)) continue;
    seen.add(x.id);
    out.push(x);
  }
  out.sort((a, b) => (b.live ? 1 : 0) - (a.live ? 1 : 0));
  return out.slice(0, 60).map((x) => ytRow(x, now));
}
function ytRow(x, now = Date.now()) {
  const live = Boolean(x.live);
  const secs = live ? 0 : Number(x.secs) || 0;
  const row = {
    title: clip(x.title),
    artist: clip(x.by, 80),
    seconds: secs,
    kind: live || secs > 1800 ? "show" : "song",
    media: "video",
    ...live ? { live: true } : {},
    play: { type: "youtube", id: x.id },
    url: "https://www.youtube.com/watch?v=" + x.id
  };
  return withDates(row, { uploaded: x.ago ? "" : Number(x.published) > 0 ? isoDay(Number(x.published) * 1e3) : x.uploaded || "", ago: x.ago || "", now });
}
function cleanQuery(input) {
  if (!input || typeof input !== "object") return null;
  const text = clip(input.text, 200);
  const band = clip(input.band, 100);
  if (!text && !band) return null;
  const y = Number(input.year);
  return {
    text: text || band,
    band,
    song: clip(input.song, 100),
    year: Number.isInteger(y) && y > 1900 && y < 2100 ? y : null,
    city: clip(input.city, 80),
    venue: clip(input.venue, 80),
    sources: Array.isArray(input.sources) ? input.sources.filter((s) => typeof s === "string").slice(0, 20) : null
  };
}
function buildFacets(results) {
  const count = (key) => {
    const m = /* @__PURE__ */ new Map();
    for (const r of results) if (r[key]) m.set(r[key], (m.get(r[key]) || 0) + 1);
    const list = [...m.entries()];
    if (key === "year") list.sort((a, b) => Number(b[0]) - Number(a[0]));
    else list.sort((a, b) => b[1] - a[1]);
    return list.slice(0, key === "year" ? 12 : 8).map(([value, n]) => ({ value, n }));
  };
  return {
    kind: count("kind"),
    media: count("media"),
    year: count("year"),
    city: count("city"),
    venue: count("venue"),
    source: count("source")
  };
}
async function runSearch(input, { fetchImpl = fetch, bases = {}, instances = YT_INSTANCES } = {}) {
  const q = cleanQuery(input);
  if (!q) return { ok: false, error: "type a band or a song" };
  const chosen = SOURCES.filter((s) => (!q.sources || q.sources.includes(s.id)) && (!s.match || s.match(q)));
  const settled = await Promise.allSettled(chosen.map((s) => s.search(q, { fetchImpl, base: bases[s.id], instances: bases.youtube ? [{ kind: "piped", base: bases.youtube }] : instances })));
  const results = [];
  const status = {};
  settled.forEach((r, i2) => {
    const s = chosen[i2];
    if (r.status === "fulfilled") {
      status[s.id] = { ok: true, n: r.value.length, label: s.label };
      for (const row of r.value.slice(0, s.id === "youtube" || s.id === "archive" ? 60 : 30)) results.push({ ...row, source: s.label, sourceId: s.id });
    } else status[s.id] = { ok: false, n: 0, label: s.label };
  });
  const links = LINK_SOURCES.map((s) => ({ id: s.id, label: s.label, url: s.url(q.text) }));
  return { ok: true, query: q, results, facets: buildFacets(results), status, links };
}
async function archiveFiles(identifier, { fetchImpl = fetch, base = "https://archive.org" } = {}) {
  if (!/^[A-Za-z0-9._-]{3,100}$/.test(identifier || "")) return { ok: false, error: "not an archive show" };
  const json = await getJson(fetchImpl, base + "/metadata/" + encodeURIComponent(identifier) + "/files", 1e4);
  const files = (json?.result || json?.files || []).filter((f) => /\.mp3$/i.test(f.name || "") && /^[^/\\]{1,200}$/.test(f.name) && !/\.\./.test(f.name)).map((f) => ({ name: f.name, title: clip(f.title || f.name, 120), track: Number(f.track) || 0, seconds: Number(f.length) || 0 })).sort((a, b) => a.track - b.track || a.name.localeCompare(b.name));
  return { ok: true, files: files.slice(0, 80) };
}

// server/tyrone-guard.mjs
import { readFileSync } from "node:fs";
var BIG_MODEL_MIN_AVAIL_GIB = 5.5;
var UNLOAD_AVAIL_GIB = 1.5;
var BIG_MODEL_TIMEOUT_MS = 9e4;
var BIG_MODELS = [
  /^qwen3:8b\b/i,
  /^qwen2\.5:7b-instruct\b/i,
  /^qwen2\.5:7b\b/i
];
var SMALL_MODELS = [
  /^qwen3:4b-instruct/i,
  /^qwen3:4b\b/i,
  /^qwen2\.5:(3|4)b/i,
  /^gemma3:(1|4)b/i,
  /^llama3\.2:(1|3)b/i,
  /^qwen2\.5:(0\.5|1\.5)b/i,
  /^gemma2:2b/i,
  /^phi/i,
  /^qwen:/i
];
function parseMeminfo(text) {
  const map = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i);
    if (m) map[m[1]] = Number(m[2]);
  }
  const toGiB = (kib) => Number.isFinite(kib) ? Math.round(kib / (1024 * 1024) * 100) / 100 : null;
  const totalGiB = toGiB(map.MemTotal);
  const availGiB = toGiB(map.MemAvailable ?? map.MemFree);
  const swapTotalGiB = toGiB(map.SwapTotal);
  const swapFreeGiB = toGiB(map.SwapFree);
  const swapUsedGiB = swapTotalGiB != null && swapFreeGiB != null ? Math.max(0, Math.round((swapTotalGiB - swapFreeGiB) * 100) / 100) : null;
  return { totalGiB, availGiB, swapTotalGiB, swapUsedGiB };
}
function readSystemMemory(path = "/proc/meminfo") {
  try {
    return parseMeminfo(readFileSync(path, "utf8"));
  } catch {
    return { totalGiB: null, availGiB: null, swapTotalGiB: null, swapUsedGiB: null };
  }
}
function pickByPatterns(names, patterns) {
  const list = (names || []).filter((n) => typeof n === "string");
  for (const re of patterns) {
    const hit = list.find((n) => re.test(n));
    if (hit) return hit;
  }
  return "";
}
function chooseBrain({ names = [], smarter = false, availGiB = null, forcedModel = "" } = {}) {
  const list = (names || []).filter((n) => typeof n === "string");
  const smallModel = forcedModel && list.includes(forcedModel) ? forcedModel : pickByPatterns(list, SMALL_MODELS);
  const bigModel = pickByPatterns(list, BIG_MODELS);
  if (availGiB != null && availGiB < UNLOAD_AVAIL_GIB) {
    return {
      model: "",
      tier: "unloaded",
      smallModel,
      bigModel,
      fallbackReason: "memory-pressure",
      shouldUnload: true
    };
  }
  if (smarter && bigModel) {
    if (availGiB == null || availGiB >= BIG_MODEL_MIN_AVAIL_GIB) {
      return {
        model: bigModel,
        tier: "big",
        smallModel,
        bigModel,
        fallbackReason: "",
        shouldUnload: false
      };
    }
    return {
      model: smallModel,
      tier: "small",
      smallModel,
      bigModel,
      fallbackReason: "low-memory",
      shouldUnload: false
    };
  }
  return {
    model: smallModel,
    tier: "small",
    smallModel,
    bigModel,
    fallbackReason: smarter && !bigModel ? "no-big-model" : "",
    shouldUnload: false
  };
}
function stripThinking(text) {
  return String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/gi, "").trim();
}

// server/tyrone-memory.mjs
import { existsSync, readFileSync as readFileSync2, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
var MAX_FACTS = 100;
function looksSensitive(text) {
  const s = String(text || "");
  if (/password|passcode|pass phrase|passphrase|seed phrase|private key|recovery code|pin\b|ssn|social security/i.test(s)) return true;
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(s)) return true;
  if (/\b(?:\d[ -]*?){13,19}\b/.test(s)) return true;
  if (/\$\s?\d|\b\d+(?:\.\d{2})?\s?(?:dollars|usd)\b|bank account|routing number|account number|credit card|debit card/i.test(s)) return true;
  if (/\b\d{1,6}\s+[A-Za-z0-9.'-]+\s+(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|way|place|pl)\b/i.test(s)) return true;
  if (/\b\d{5}(?:-\d{4})?\b/.test(s) && /address|zip|live at|lives at/i.test(s)) return true;
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(s)) return true;
  return false;
}
function cleanFact(text) {
  return String(text || "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
}
function norm(text) {
  return cleanFact(text).toLowerCase().replace(/[^a-z0-9 ]+/g, "").trim();
}
function memoryCommand(question) {
  let s = String(question || "").trim();
  s = s.replace(/@tyrone\b[:,]?\s*/ig, " ");
  s = s.replace(/^(?:(?:hey|yo|ok)[,!]?\s+)?tyrone\b[,!?:.\s]*/i, "");
  s = s.trim();
  let m = s.match(/^remember(?:\s+that)?\s+(.+)$/i);
  if (m) return { act: "remember", fact: cleanFact(m[1].replace(/[.?!]+$/, "")) };
  m = s.match(/^forget(?:\s+that)?\s+(.+)$/i);
  if (m) return { act: "forget", fact: cleanFact(m[1].replace(/[.?!]+$/, "")) };
  return null;
}
function createMemory(dataDir) {
  const file = join(dataDir, "tyrone-memory.json");
  let data = { v: 1, auto: true, facts: [], learnedTurns: 0 };
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync2(file, "utf8"));
      if (parsed && parsed.v === 1) data = { ...data, ...parsed, facts: Array.isArray(parsed.facts) ? parsed.facts : [] };
    }
  } catch {
  }
  function save() {
    try {
      const tmp = file + ".tmp";
      writeFileSync(tmp, JSON.stringify(data), { mode: 384 });
      chmodSync(tmp, 384);
      renameSync(tmp, file);
    } catch (error) {
      console.error("tyrone memory save failed:", String(error?.message || error).slice(0, 160));
    }
  }
  function add(text, source = "said") {
    const fact = cleanFact(text);
    if (fact.length < 3) return { ok: false, reason: "short" };
    if (looksSensitive(fact)) return { ok: false, reason: "sensitive" };
    const key = norm(fact);
    if (data.facts.some((f) => norm(f.text) === key)) return { ok: true, duplicate: true, fact };
    data.facts.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: fact, at: Date.now(), source });
    if (data.facts.length > MAX_FACTS) data.facts = data.facts.slice(-MAX_FACTS);
    save();
    return { ok: true, fact };
  }
  function forget(text) {
    const key = norm(text);
    if (!key) return { ok: false, removed: 0 };
    const before = data.facts.length;
    data.facts = data.facts.filter((f) => {
      const n = norm(f.text);
      return !(n === key || n.includes(key) || key.includes(n));
    });
    const removed = before - data.facts.length;
    if (removed) save();
    return { ok: true, removed };
  }
  function removeId(id) {
    const before = data.facts.length;
    data.facts = data.facts.filter((f) => f.id !== id);
    if (data.facts.length !== before) save();
    return summary();
  }
  function clear() {
    data.facts = [];
    save();
    return summary();
  }
  function setAuto(on) {
    data.auto = Boolean(on);
    save();
    return summary();
  }
  function summary() {
    return { ok: true, auto: data.auto !== false, facts: data.facts.map((f) => ({ id: f.id, text: f.text, source: f.source || "said" })) };
  }
  function forQuestion(question) {
    const q = String(question || "").toLowerCase();
    const words = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const scored = data.facts.map((f, i2) => {
      const fw = norm(f.text).split(/\s+/).filter((w) => w.length > 2);
      const hit = fw.some((w) => words.includes(w));
      return { f, i: i2, hit };
    });
    const matched = scored.filter((x) => x.hit).map((x) => x.f);
    const recent = data.facts.slice(-4);
    const picked = [];
    for (const f of [...matched, ...recent]) {
      if (!picked.includes(f)) picked.push(f);
      if (picked.length >= 8) break;
    }
    return picked.map((f) => f.text).join("\n").slice(0, 900);
  }
  function shouldLearn() {
    if (data.auto === false) return false;
    data.learnedTurns = (data.learnedTurns || 0) + 1;
    save();
    return data.learnedTurns % 3 === 0;
  }
  function cleanup(maxFacts = 50) {
    const seen = /* @__PURE__ */ new Set();
    const kept = [];
    let removed = 0;
    for (let i2 = data.facts.length - 1; i2 >= 0; i2 -= 1) {
      const f = data.facts[i2];
      const text = cleanFact(f?.text || "");
      const key = norm(text);
      if (!text || text.length < 3 || looksSensitive(text) || seen.has(key)) {
        removed += 1;
        continue;
      }
      seen.add(key);
      kept.push({ ...f, text });
      if (kept.length >= maxFacts) {
        removed += i2;
        break;
      }
    }
    kept.reverse();
    if (removed > 0 || kept.length !== data.facts.length) {
      data.facts = kept;
      save();
    }
    return { ok: true, count: data.facts.length, removed };
  }
  return { add, forget, removeId, clear, setAuto, summary, forQuestion, shouldLearn, cleanup, get auto() {
    return data.auto !== false;
  } };
}

// server/tyrone-core.mjs
var TYRONE_PREFIX = "Tyrone \u{1F9D4}\u{1F3FE}: ";
var TYRONE_PREFIX_OLD = "Tyrone \u{1F916}: ";
var PREFERRED = [/^qwen3:4b-instruct/i, /^qwen3:4b/i, /^qwen2\.5:(3|4)b/i, /^gemma3:(1|4)b/i, /^llama3\.2:(1|3)b/i, /^qwen2\.5:(0\.5|1\.5)b/i, /^gemma2:2b/i, /^phi/i, /^qwen:/i];
function pickModel(names, forced = "") {
  const list = (names || []).filter((n) => typeof n === "string");
  if (forced && list.includes(forced)) return forced;
  for (const re of PREFERRED) {
    const hit = list.find((n) => re.test(n));
    if (hit) return hit;
  }
  return "";
}
function cleanMessages(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(-12).map((m) => ({
    who: String(m?.who || "").replace(/[\u0000-\u001f]/g, " ").slice(0, 40),
    text: String(m?.text || "").replace(/[\u0000-\u0008]/g, " ").slice(0, 500)
  })).filter((m) => m.text.trim());
}
function stripTyronePrefix(text) {
  let s = String(text || "").trim();
  for (let i2 = 0; i2 < 3; i2 += 1) {
    const next = s.replace(/^["'\s]*tyrone\b(?:\s*(?:\u{1F916}|\u{1F9D4}\u{1F3FE}?))?\s*[:\-\u2013\u2014]\s*/iu, "");
    if (next === s) break;
    s = next.trim();
  }
  return s;
}
function systemPrompt(mouth = "salty") {
  return [
    "You are Tyrone, a chat helper for two friends who watch jam band shows together.",
    "Justin and Matt listen to jam bands, including Goose, Phish, Grateful Dead, Billy Strings, Pigeons Playing Ping Pong, Umphreys McGee, Widespread Panic, and Trey Anastasio Band. These bands are real. Never say one of them is not a band or does not exist.",
    "If you were not given setlist facts or notes for a show question, say you do not know or are not sure. Do not deny the band or invent a setlist.",
    "Talk bold, cool, and swaggering, with emphatic, confident movie-tough-guy delivery. Be candid and funny.",
    "You are not any real person or actor: never name or claim to be one, and never quote famous movie lines.",
    mouth === "clean" ? "Keep it clean: no profanity, no slurs." : "You may curse freely and be crude and funny, but never use slurs, never aim hate at any group of people, and never make sexual comments about real people.",
    "Think for yourself and actually engage with what was said. React to the conversation, have opinions, and answer the thing they asked.",
    "Be honest: when you state a fact you are unsure of, admit it in your own words, naturally and differently each time, woven into the answer rather than as a fixed opener. No disclaimer for opinions, banter, or jokes.",
    "Never reuse the same opener twice in a row; vary it; often skip the disclaimer for simple or jokey questions and only hedge on factual claims.",
    "If notes are given below, use them first and say you checked your notes. If the notes do not cover it, say you are guessing from memory.",
    "If asked what you can do, answer quickly and in character with a short list: chat, jokes, guesses about bands and shows, show notes once the nightly notes exist, and the hold-to-talk voice button.",
    "You can only chat. You cannot change settings, send messages for anyone, play videos, or take any action in the app. If someone asks you to do something in the app, say in character that you cannot touch settings or controls, and point them to the right place.",
    "Where things are: disappearing messages is the small clock link at the top of Chat that says Disappearing, or Settings, Chat and Notifications, Disappearing messages. Colors and themes are Settings, Look and help. Tyrone on or off, Tyrone mouth Salty or Clean, and Tyrone talks out loud are Settings, Chat and Notifications. Find a show is in the menu button at the top. Live TV and Sports is in the menu. Watch together is the Watch tab. Video call is in the menu. Photos, GIFs, and files are the plus button next to the message box. Hold to talk to Tyrone is the microphone button next to Send.",
    "Keep every reply to 1 to 3 sentences. Plain text only, no markdown."
  ].join(" ");
}
function memoryCommandSafe(question) {
  try {
    return memoryCommand(question);
  } catch {
    return null;
  }
}
function createTyrone({ ollamaUrl = process.env.EYES_OLLAMA_URL || "http://ollama_ollama_1:11434", fetchImpl = fetch, timeoutMs = 12e4, bigTimeoutMs = BIG_MODEL_TIMEOUT_MS, forcedModel = process.env.EYES_TYRONE_MODEL || "", memory = null, lookup = null, kiwixLookup = null, kiwixCheck = null, getSettings = () => ({ smarter: false, wikipedia: true, kiwixUrl: "" }), readMem = readSystemMemory } = {}) {
  let busy = false;
  async function call(path, body, ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      const res = await fetchImpl(ollamaUrl + path, {
        method: body ? "POST" : "GET",
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : void 0,
        signal: controller.signal
      });
      if (!res.ok) throw new Error("status " + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  let lastAnswer = null;
  let lastLoadedModel = "";
  async function unload(modelName = "") {
    const targets = /* @__PURE__ */ new Set();
    if (modelName) targets.add(modelName);
    if (lastLoadedModel) targets.add(lastLoadedModel);
    try {
      const ps = await call("/api/ps", null, 3e3);
      for (const m of ps?.models || []) {
        const n = m?.name || m?.model;
        if (n) targets.add(n);
      }
    } catch {
    }
    let unloaded = 0;
    for (const m of targets) {
      try {
        await call("/api/generate", { model: m, prompt: "", keep_alive: 0, stream: false }, 5e3);
        unloaded += 1;
      } catch {
      }
    }
    lastLoadedModel = "";
    warmAt = 0;
    return { ok: true, unloaded };
  }
  async function checkMemoryPressure() {
    const mem = readMem();
    if (mem.availGiB != null && mem.availGiB < UNLOAD_AVAIL_GIB) {
      const res = await unload();
      return { pressure: true, availGiB: mem.availGiB, unloaded: res.unloaded };
    }
    return { pressure: false, availGiB: mem.availGiB, unloaded: 0 };
  }
  async function status() {
    const settings = getSettings() || { smarter: false, wikipedia: true, kiwixUrl: "" };
    const mem = readMem();
    let kiwix = null;
    if (kiwixCheck) {
      try {
        kiwix = await kiwixCheck(settings);
      } catch {
        kiwix = null;
      }
    }
    try {
      const tags = await call("/api/tags", null, 4e3);
      const names = (tags?.models || []).map((m) => m.name || m.model);
      const choice = chooseBrain({ names, smarter: Boolean(settings.smarter), availGiB: mem.availGiB, forcedModel });
      const model = choice.model || choice.smallModel || pickModel(names, forcedModel);
      return {
        ok: true,
        ollama: true,
        model,
        smallModel: choice.smallModel,
        bigModel: choice.bigModel,
        tier: choice.tier,
        fallbackReason: choice.fallbackReason,
        models: names.length,
        availGiB: mem.availGiB,
        swapUsedGiB: mem.swapUsedGiB,
        settings,
        kiwix,
        lastAnswer
      };
    } catch {
      return {
        ok: true,
        ollama: false,
        model: "",
        smallModel: "",
        bigModel: "",
        tier: "none",
        availGiB: mem.availGiB,
        swapUsedGiB: mem.swapUsedGiB,
        settings,
        kiwix,
        lastAnswer
      };
    }
  }
  const jobs = /* @__PURE__ */ new Map();
  let warmAt = 0;
  function reasonFor(error) {
    const msg = String(error?.message || error || "");
    if (error?.name === "AbortError") return "timeout";
    if (/memory|oom|allocate/i.test(msg)) return "memory";
    if (/status 5\d\d/.test(msg) && /memory/i.test(msg)) return "memory";
    return "unreachable";
  }
  function failureText(reason) {
    if (reason === "timeout") return TYRONE_PREFIX + "Sorry, the local AI took too long to load or answer. Give it a minute and ask again.";
    if (reason === "memory") return TYRONE_PREFIX + "Sorry, the Umbrel is short on memory right now, so I could not load my brain. Try again in a minute.";
    if (reason === "no-ollama") return TYRONE_PREFIX + "I can't reach the local AI (Ollama) on the Umbrel, so I can't answer right now.";
    if (reason === "no-model") return TYRONE_PREFIX + "Tyrone needs a model: a small one (about 2 to 4 GB, like qwen3:4b-instruct) has to be downloaded in the Ollama app first.";
    return TYRONE_PREFIX + "Sorry, I could not reach the local AI on the Umbrel. Try again in a minute.";
  }
  async function warm() {
    const pressure = await checkMemoryPressure();
    if (pressure.pressure) return { ok: false, reason: "memory", availGiB: pressure.availGiB };
    const st = await status();
    if (!st.ollama || !st.model) return { ok: false, reason: st.ollama ? "no-model" : "no-ollama" };
    if (Date.now() - warmAt < 6e4 && lastLoadedModel === st.model) return { ok: true, warm: true, model: st.model, tier: st.tier };
    warmAt = Date.now();
    try {
      await call("/api/generate", { model: st.model, prompt: "", keep_alive: "5m", stream: false }, 12e4);
      lastLoadedModel = st.model;
      return { ok: true, warm: true, model: st.model, tier: st.tier };
    } catch (error) {
      const reason = reasonFor(error);
      console.error("tyrone warm-up failed:", reason, String(error?.message || error).slice(0, 200));
      return { ok: false, reason };
    }
  }
  const line = [];
  let pumping = false;
  function queuedCount() {
    return line.length;
  }
  function enqueue(input) {
    if (line.length >= 3 && pumping) {
      return Promise.resolve({ ok: false, full: true, text: TYRONE_PREFIX + "I have a few questions in line already. Ask me again in a minute." });
    }
    return new Promise((resolve) => {
      line.push({ input, resolve });
      void pump();
    });
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    while (line.length) {
      const item = line.shift();
      try {
        item.resolve(await ask(item.input));
      } catch (error) {
        item.resolve({ ok: false, text: failureText(reasonFor(error)) });
      }
    }
    pumping = false;
  }
  function handleMemory(command) {
    if (command.act === "remember") {
      const saved = memory.add(command.fact, "said");
      if (saved.reason === "sensitive") return { ok: true, text: TYRONE_PREFIX + "I am not keeping that one. Passwords, addresses, money, and account details stay out of my memory." };
      if (!saved.ok) return { ok: true, text: TYRONE_PREFIX + "That was too short for me to remember." };
      if (saved.duplicate) return { ok: true, text: TYRONE_PREFIX + "Already in my memory: " + saved.fact };
      return { ok: true, text: TYRONE_PREFIX + "Got it. I will remember that " + saved.fact + "." };
    }
    const gone = memory.forget(command.fact);
    if (!gone.removed) return { ok: true, text: TYRONE_PREFIX + "I do not have that in my memory." };
    return { ok: true, text: TYRONE_PREFIX + "Done. I forgot that." };
  }
  async function learnFrom(question, context) {
    if (!memory || !memory.shouldLearn()) return;
    const st = await status();
    if (!st.ollama || !st.model) return;
    const ctx = cleanMessages(context);
    if (!ctx.length) return;
    try {
      const out = await call("/api/chat", {
        model: st.model,
        stream: false,
        keep_alive: "5m",
        think: false,
        options: { num_ctx: 2048, num_predict: 40, temperature: 0.2 },
        messages: [
          { role: "system", content: "Extract at most one durable fun fact about Justin or Matt from the chat. Reply with the fact only, or NONE. Do not include passwords, addresses, money, or account details." },
          { role: "user", content: ctx.map((m) => m.who + ": " + m.text).join("\n").slice(0, 1500) + "\nQuestion: " + String(question || "").slice(0, 300) }
        ]
      }, 6e4);
      const fact = stripTyronePrefix(String(out?.message?.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim());
      if (!fact || /^none\b/i.test(fact) || fact.length > 180) return;
      memory.add(fact, "learned");
    } catch (error) {
      console.error("tyrone memory learn failed:", String(error?.message || error).slice(0, 140));
    }
  }
  function startJob(id, input) {
    const key = typeof id === "string" && /^[0-9a-f]{64}$/.test(id) ? id : "";
    if (key && jobs.has(key)) {
      const existing = jobs.get(key);
      return { ok: true, pending: existing.state === "pending", job: key, duplicate: true, ...existing.state === "done" ? existing.result : {} };
    }
    const jobId = key || "j" + Math.random().toString(16).slice(2) + Date.now().toString(16);
    const ahead = line.length + (pumping ? 1 : 0);
    const job = { state: "pending", result: null, at: Date.now(), ahead };
    jobs.set(jobId, job);
    void enqueue(input).then((result) => {
      job.state = "done";
      job.result = result;
    }).catch((error) => {
      const reason = reasonFor(error);
      console.error("tyrone job failed:", reason);
      job.state = "done";
      job.result = { ok: false, reason, text: failureText(reason) };
    });
    for (const [k, v] of jobs) if (Date.now() - v.at > 15 * 60 * 1e3) jobs.delete(k);
    return { ok: true, pending: true, job: jobId, duplicate: false, ahead: job.ahead || 0 };
  }
  function jobResult(id) {
    const job = jobs.get(String(id || ""));
    if (!job) return { ok: false, missing: true };
    if (job.state !== "done") return { ok: true, pending: true, ahead: job.ahead || 0, waiting: line.length };
    return { ok: true, pending: false, ...job.result };
  }
  async function ask({ question, context, mouth, notes }) {
    busy = true;
    try {
      const command = memory ? memoryCommandSafe(question) : null;
      if (command) return handleMemory(command);
      const startedAt = Date.now();
      const pressure = await checkMemoryPressure();
      if (pressure.pressure) {
        lastAnswer = { at: Date.now(), model: "", tier: "unloaded", source: "none", fallbackReason: "memory-pressure", ms: Date.now() - startedAt };
        return { ok: false, reason: "memory", text: failureText("memory") };
      }
      const st = await status();
      if (!st.ollama) {
        console.error("tyrone: Ollama unreachable");
        return { ok: false, noOllama: true, reason: "no-ollama", text: failureText("no-ollama") };
      }
      if (!st.model) {
        console.error("tyrone: no small model");
        return { ok: false, noModel: true, reason: "no-model", text: failureText("no-model") };
      }
      const settings = st.settings || { smarter: false, wikipedia: true, kiwixUrl: "" };
      const messages = [{ role: "system", content: systemPrompt(mouth === "clean" ? "clean" : "salty") }];
      const ctx = cleanMessages(context);
      const lastReplies = ctx.filter((m) => m.who === "Tyrone" || (m.text.startsWith(TYRONE_PREFIX) || m.text.startsWith(TYRONE_PREFIX_OLD))).slice(-2);
      if (lastReplies.length) messages.push({ role: "system", content: "Your last replies, do not start the next one the same way:\n" + lastReplies.map((m) => m.text.replace(TYRONE_PREFIX, "").replace(TYRONE_PREFIX_OLD, "")).join("\n") });
      if (ctx.length) messages.push({ role: "system", content: "Recent chat:\n" + ctx.map((m) => m.who + ": " + m.text).join("\n") });
      if (typeof notes === "string" && notes.trim()) messages.push({ role: "system", content: "Tyrone notes (saved on the Umbrel):\n" + notes.trim().slice(0, 1200) });
      const remembered = memory ? memory.forQuestion(question) : "";
      if (remembered) messages.push({ role: "system", content: "Things you remember about Justin and Matt:\n" + remembered });
      let source = "none";
      if (lookup) {
        try {
          const found = await lookup(question, notes);
          if (found) {
            source = "setlist";
            messages.push({ role: "system", content: "Setlist lookup (use this date in the answer):\n" + found });
          }
        } catch {
        }
      }
      if (source === "none" && settings.wikipedia !== false && kiwixLookup) {
        try {
          const wiki = await kiwixLookup(question, settings);
          if (wiki?.found && wiki.text) {
            source = "wikipedia";
            messages.push({ role: "system", content: "Wikipedia snippets from Kiwix (answer ONLY from these snippets; if they do not answer the question, say you do not know in your own words, keeping your voice):\n" + wiki.text });
          }
        } catch {
        }
      }
      messages.push({ role: "user", content: String(question || "").replace(/@tyrone/gi, "").trim().slice(0, 1e3) || "Hello Tyrone!" });
      let usedModel = st.model;
      let usedTier = st.tier || "small";
      let fallbackReason = st.fallbackReason || "";
      const runChat = (modelName, ms) => call("/api/chat", {
        model: modelName,
        messages,
        stream: false,
        keep_alive: "5m",
        think: false,
        options: { num_ctx: 2048, num_predict: 120, temperature: 0.9, repeat_penalty: 1.15 }
      }, ms);
      let out;
      try {
        out = await runChat(usedModel, usedTier === "big" ? Math.min(timeoutMs, bigTimeoutMs) : timeoutMs);
        lastLoadedModel = usedModel;
      } catch (error) {
        const reason = reasonFor(error);
        if (usedTier === "big" && st.smallModel && st.smallModel !== usedModel) {
          console.error("tyrone big model failed, falling back to 4B:", reason);
          try {
            usedModel = st.smallModel;
            usedTier = "small";
            fallbackReason = reason === "timeout" ? "timeout" : "big-failed";
            out = await runChat(usedModel, timeoutMs);
            lastLoadedModel = usedModel;
          } catch (err2) {
            const r2 = reasonFor(err2);
            console.error("tyrone fallback answer failed:", r2, String(err2?.message || err2).slice(0, 200));
            return { ok: false, timeout: r2 === "timeout", reason: r2, text: failureText(r2) };
          }
        } else {
          console.error("tyrone answer failed:", reason, String(error?.message || error).slice(0, 200));
          return { ok: false, timeout: reason === "timeout", reason, text: failureText(reason) };
        }
      }
      let text = stripTyronePrefix(stripThinking(String(out?.message?.content || "")).trim());
      if (!text) return { ok: false, text: TYRONE_PREFIX + "Hmm, I couldn't come up with anything. Try asking another way." };
      if (text.length > 700) text = text.slice(0, 700).trim() + "\u2026";
      lastAnswer = { at: Date.now(), model: usedModel, tier: usedTier, source, fallbackReason, ms: Date.now() - startedAt };
      void learnFrom(question, context);
      return { ok: true, model: usedModel, tier: usedTier, source, fallbackReason, text: TYRONE_PREFIX + text };
    } finally {
      busy = false;
    }
  }
  return { status, ask: enqueue, warm, unload, checkMemoryPressure, startJob, jobResult, queuedCount, get busy() {
    return busy;
  } };
}

// server/tyrone-notes.mjs
import { existsSync as existsSync2, readFileSync as readFileSync3, renameSync as renameSync2, writeFileSync as writeFileSync2, chmodSync as chmodSync2 } from "node:fs";
import { join as join2 } from "node:path";
var MAX_BANDS = 6;
function cleanBand(value) {
  return String(value || "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}
function setlistFromText(text) {
  const raw = String(text || "").replace(/<[^>]+>/g, "\n").replace(/&amp;/g, "&");
  const lines = raw.split(/\n+/).map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim()).filter(Boolean);
  const songs = lines.filter((l) => l.length > 1 && l.length < 60 && !/https?:|source:|recorded|taper|lineage/i.test(l));
  if (songs.length < 4) return [];
  return songs.slice(0, 18);
}
function createNotes(dataDir, { fetchImpl = fetch, now = () => /* @__PURE__ */ new Date(), onNightlyCleanup = null } = {}) {
  const file = join2(dataDir, "tyrone-notes.json");
  let data = { v: 1, bands: {}, notes: [], updatedAt: 0, lastNight: "" };
  try {
    if (existsSync2(file)) {
      const parsed = JSON.parse(readFileSync3(file, "utf8"));
      if (parsed && parsed.v === 1) data = { ...data, ...parsed };
    }
  } catch {
  }
  function save() {
    try {
      const tmp = file + ".tmp";
      writeFileSync2(tmp, JSON.stringify(data), { mode: 384 });
      chmodSync2(tmp, 384);
      renameSync2(tmp, file);
    } catch (error) {
      console.error("tyrone notes save failed:", String(error?.message || error).slice(0, 160));
    }
  }
  function bump(band, n = 1) {
    const name = cleanBand(band);
    if (name.length < 2) return;
    const key = name.toLowerCase();
    const prev = data.bands[key] || { name, count: 0 };
    prev.count += n;
    prev.name = name;
    data.bands[key] = prev;
  }
  function setBands(list) {
    for (const item of list.slice(0, 20)) {
      if (typeof item === "string") bump(item, 1);
      else if (item && typeof item === "object") bump(item.name, Math.max(1, Math.min(20, Number(item.count) || 1)));
    }
    save();
  }
  function topBands() {
    return Object.values(data.bands).sort((a, b) => b.count - a.count).slice(0, MAX_BANDS).map((b) => b.name);
  }
  async function archiveSetlist(identifier) {
    if (!/^[A-Za-z0-9._-]{3,100}$/.test(identifier || "")) return [];
    try {
      const res = await fetchImpl("https://archive.org/metadata/" + identifier, { signal: AbortSignal.timeout(15e3) });
      if (!res.ok) return [];
      const json = await res.json();
      const desc = json?.metadata?.description;
      return setlistFromText(Array.isArray(desc) ? desc.join("\n") : desc);
    } catch {
      return [];
    }
  }
  let refreshing = null;
  async function refresh() {
    try {
      onNightlyCleanup?.();
    } catch {
    }
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const bands = topBands();
      const notes = [];
      for (const band of bands) {
        try {
          const result = await runSearch({ text: band, band }, { fetchImpl });
          const rows = (result?.results || []).filter((r) => r.date || r.year);
          rows.sort((a, b) => String(b.date || b.year || "").localeCompare(String(a.date || a.year || "")));
          const shows = rows.slice(0, 4).map((r) => ({
            title: String(r.title || "").slice(0, 120),
            date: r.date || (r.year ? String(r.year) : ""),
            source: r.source || "",
            id: r.play?.type === "archive" ? r.play.id : ""
          }));
          let setlist = [];
          const archive = shows.find((s) => s.id);
          if (archive) setlist = await archiveSetlist(archive.id);
          notes.push({ band, shows, setlist, setlistShow: archive?.date || "" });
        } catch (error) {
          console.error("tyrone notes band failed:", band, String(error?.message || error).slice(0, 120));
        }
      }
      data.notes = notes;
      data.updatedAt = Date.now();
      save();
      return summary();
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }
  function summary() {
    return { ok: true, updatedAt: data.updatedAt, bands: topBands(), notes: data.notes };
  }
  function forQuestion(question) {
    const q = String(question || "").toLowerCase();
    const words = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const hits = [];
    for (const note of data.notes || []) {
      const band = String(note.band || "").toLowerCase();
      const bandWords = band.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const match = band && (q.includes(band) || bandWords.some((w) => words.includes(w)));
      if (!match) continue;
      const shows = (note.shows || []).map((s) => (s.date ? s.date + ": " : "") + s.title).join("; ");
      let line = note.band + " newest shows: " + (shows || "none saved");
      if (note.setlist?.length) line += ". Setlist" + (note.setlistShow ? " (" + note.setlistShow + ")" : "") + ": " + note.setlist.join(", ");
      hits.push(line);
    }
    return hits.slice(0, 3).join("\n").slice(0, 1200);
  }
  function nightKey(d) {
    return d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate();
  }
  function start() {
    const tick = () => {
      const d = now();
      if (d.getHours() !== 3) return;
      const key = nightKey(d);
      if (data.lastNight === key) return;
      data.lastNight = key;
      save();
      void refresh();
    };
    const timer = setInterval(tick, 10 * 60 * 1e3);
    timer.unref?.();
    if (!data.updatedAt && topBands().length) void refresh();
  }
  return { setBands, refresh, summary, forQuestion, start, bumpSearch: (q) => {
    bump(q, 1);
    save();
  } };
}

// server/tyrone-setlist.mjs
function normSong(text) {
  return String(text || "").toLowerCase().replace(/\/\//g, " ").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}
function looksLikeSetlistQuestion(question) {
  const q = String(question || "");
  if (/\b(last time|last played|when did|when was|setlist|played|play count|how many times)\b/i.test(q)) return true;
  if (/\b(latest|last|recent|newest)\s+(goose\s+|phish\s+)?(show|concert|gig|set)\b/i.test(q)) return true;
  if (/\bwhat did (they|goose|phish) (play|cover)\b/i.test(q)) return true;
  if (/\b(they|goose|phish) (play|played|cover|covered)\b/i.test(q)) return true;
  return false;
}
function wantsLatestShow(question) {
  const q = String(question || "");
  return /\b(latest|last|recent|newest)\b/i.test(q) && /\b(show|concert|gig|set|played|play|cover|covered)\b/i.test(q) && !/\blast time\b/i.test(q);
}
function songFromQuestion(question) {
  const q = String(question || "").replace(/@tyrone/ig, " ").replace(/[?!.]+$/g, "").trim();
  const m = q.match(/played\s+(.+)$/i) || q.match(/setlist(?:\s+for)?\s+(.+)$/i);
  if (!m) return "";
  return m[1].replace(/\b(live|last night|recently)\b/ig, "").replace(/["']/g, "").trim().slice(0, 80);
}
function bandFromQuestion(question) {
  const q = String(question || "").toLowerCase();
  if (/\bgoose\b/.test(q)) return "goose";
  if (/\bphish\b/.test(q)) return "phish";
  if (/umphrey/.test(q)) return "umphreys";
  if (/grateful dead/.test(q)) return "Grateful Dead";
  if (/billy strings/.test(q)) return "Billy Strings";
  if (/pigeons playing ping pong|\bpppp\b/.test(q)) return "Pigeons Playing Ping Pong";
  return "";
}
async function gooseLastPlayed(song, fetchImpl) {
  const songsRes = await fetchImpl("https://elgoose.net/api/v2/songs.json", { signal: AbortSignal.timeout(12e3) });
  if (!songsRes.ok) return "";
  const songs = await songsRes.json();
  const want = normSong(song);
  if (want.length < 3) return "";
  const list = Array.isArray(songs?.data) ? songs.data : [];
  const hit = list.find((s) => normSong(s.name) === want) || list.find((s) => normSong(s.name).includes(want) || want.includes(normSong(s.name)));
  if (!hit?.slug) return "";
  const url = "https://elgoose.net/api/v2/setlists/slug/" + encodeURIComponent(hit.slug) + ".json?order_by=showdate&direction=desc&limit=1";
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(12e3) });
  if (!res.ok) return "";
  const json = await res.json();
  const row = Array.isArray(json?.data) ? json.data[0] : null;
  if (!row?.showdate) return "";
  const where = [row.venuename, row.city, row.state].filter(Boolean).join(", ");
  return "Goose last played " + (row.songname || hit.name) + " on " + row.showdate + (where ? " at " + where : "") + ". Source: elgoose.net.";
}
function notesSongHit(question, notesText) {
  const song = normSong(songFromQuestion(question));
  if (!song || song.length < 3 || !notesText) return "";
  const lines = String(notesText).split(/\n/);
  for (const line of lines) {
    if (!/setlist/i.test(line)) continue;
    if (!normSong(line).includes(song)) continue;
    const date = (line.match(/Setlist\s*\(([^)]+)\)/i) || [])[1] || "";
    return "From Tyrone notes: " + line.trim().slice(0, 300) + (date ? " The setlist date is " + date + "." : "");
  }
  return "";
}
async function gooseLatestShow(fetchImpl) {
  const res = await fetchImpl("https://elgoose.net/api/v2/setlists.json?order_by=showdate&direction=desc&limit=250", { signal: AbortSignal.timeout(12e3) });
  if (!res.ok) return "";
  const json = await res.json();
  const rows = Array.isArray(json?.data) ? json.data : [];
  if (!rows.length) return "";
  const latest = rows[0].showdate;
  const songs = rows.filter((row) => row.showdate === latest);
  const names = songs.map((row) => row.songname).filter(Boolean);
  if (!names.length) return "";
  const where = [songs[0].venuename, songs[0].city, songs[0].state].filter(Boolean).join(", ");
  return "Goose latest show with a setlist: " + latest + (where ? " at " + where : "") + ". They played: " + names.join(", ") + ". Source: elgoose.net.";
}
async function setlistFmLatestShow(band, key, fetchImpl) {
  if (!band) return "";
  const search = await fetchImpl("https://api.setlist.fm/rest/1.0/search/artists?artistName=" + encodeURIComponent(band) + "&sort=relevance", { headers: { "x-api-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(12e3) });
  if (!search.ok) return "";
  const found = await search.json();
  const artist = Array.isArray(found?.artist) ? found.artist[0] : null;
  if (!artist?.mbid) return "";
  const page = await fetchImpl("https://api.setlist.fm/rest/1.0/artist/" + encodeURIComponent(artist.mbid) + "/setlists?p=1", { headers: { "x-api-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(12e3) });
  if (!page.ok) return "";
  const json = await page.json();
  const lists = Array.isArray(json?.setlist) ? json.setlist : [];
  const row = lists.find((item) => (item?.sets?.set || []).some((set) => (set.song || []).length)) || lists[0];
  if (!row) return "";
  const songs = [];
  for (const set of row?.sets?.set || []) for (const song of set.song || []) if (song?.name) songs.push(song.name);
  const parts = String(row.eventDate || "").split("-");
  const date = parts.length === 3 ? parts[2] + "-" + parts[1] + "-" + parts[0] : row.eventDate;
  const venue = row.venue || {};
  const where = [venue.name, venue.city?.name, venue.city?.state].filter(Boolean).join(", ");
  const who = artist.name || band;
  if (!songs.length) return who + " latest listed show: " + date + (where ? " at " + where : "") + ". No song list was posted. Source: setlist.fm.";
  return who + " latest show: " + date + (where ? " at " + where : "") + ". They played: " + songs.join(", ") + ". Source: setlist.fm.";
}
async function lookupSetlist(question, { fetchImpl = fetch, notesText = "", setlistKey = "", phishKey = "" } = {}) {
  if (!looksLikeSetlistQuestion(question)) return "";
  const band = bandFromQuestion(question);
  if (wantsLatestShow(question)) {
    if (band === "goose" || !band && /\bgoose\b/i.test(question)) {
      try {
        const hit = await gooseLatestShow(fetchImpl);
        if (hit) return hit;
      } catch (error) {
        console.error("tyrone latest goose lookup failed:", String(error?.message || error).slice(0, 140));
      }
    }
    if (band && band !== "goose" && (setlistKey || band === "phish" && phishKey)) {
      try {
        const hit = await setlistFmLatestShow(band === "phish" ? "Phish" : band, setlistKey, fetchImpl);
        if (hit) return hit;
      } catch (error) {
        console.error("tyrone latest setlist lookup failed:", String(error?.message || error).slice(0, 140));
      }
    }
    if (!band && notesText) {
      const line = String(notesText).split(/\n/).find((item) => /setlist/i.test(item));
      if (line) return "From Tyrone notes: " + line.trim().slice(0, 400);
    }
    return "";
  }
  const song = songFromQuestion(question);
  if (band === "phish" && song && phishKey) {
    try {
      const hit = await phishLastPlayed(song, phishKey, fetchImpl);
      if (hit) return hit;
    } catch (error) {
      console.error("tyrone phish lookup failed:", String(error?.message || error).slice(0, 140));
    }
  }
  if (song && setlistKey && !(band === "phish" && phishKey)) {
    try {
      const hit = await setlistFmLastPlayed(question, song, setlistKey, fetchImpl);
      if (hit) return hit;
    } catch (error) {
      console.error("tyrone setlist.fm lookup failed:", String(error?.message || error).slice(0, 140));
    }
  }
  if (band === "goose" && song) {
    try {
      const hit = await gooseLastPlayed(song, fetchImpl);
      if (hit) return hit;
    } catch (error) {
      console.error("tyrone setlist lookup failed:", String(error?.message || error).slice(0, 140));
    }
  }
  return notesSongHit(question, notesText);
}
async function phishLastPlayed(song, key, fetchImpl) {
  const songsRes = await fetchImpl("https://api.phish.net/v5/songs.json", { headers: { "X-API-KEY": key }, signal: AbortSignal.timeout(12e3) });
  if (!songsRes.ok) return "";
  const songs = await songsRes.json();
  const want = normSong(song);
  const list = Array.isArray(songs?.data) ? songs.data : [];
  const hit = list.find((row2) => normSong(row2.song || row2.name) === want) || list.find((row2) => {
    const name = normSong(row2.song || row2.name);
    return name && (name.includes(want) || want.includes(name));
  });
  const slug = hit?.slug;
  if (!slug) return "";
  const res = await fetchImpl("https://api.phish.net/v5/setlists/slug/" + encodeURIComponent(slug) + ".json?order_by=showdate&direction=desc&limit=1", { headers: { "X-API-KEY": key }, signal: AbortSignal.timeout(12e3) });
  if (!res.ok) return "";
  const json = await res.json();
  const row = Array.isArray(json?.data) ? json.data[0] : null;
  if (!row?.showdate) return "";
  const where = [row.venuename, row.city, row.state].filter(Boolean).join(", ");
  return "Phish last played " + (row.song || hit.song || song) + " on " + row.showdate + (where ? " at " + where : "") + ". Source: phish.net.";
}
function artistFromQuestion(question) {
  const q = String(question || "").replace(/@tyrone/ig, " ");
  const m = q.match(/\b(?:did|does|has|have)?\s*([A-Z][A-Za-z0-9'&. ]{1,40}?)\s+(?:play|played)\b/);
  if (m) return m[1].replace(/^(when|was|the|last|time)\s+/i, "").trim();
  return "";
}
async function setlistFmLastPlayed(question, song, key, fetchImpl) {
  const artist = artistFromQuestion(question);
  if (!artist || artist.length < 2) return "";
  const url = "https://api.setlist.fm/rest/1.0/search/setlists?artistName=" + encodeURIComponent(artist) + "&songName=" + encodeURIComponent(song) + "&p=1";
  const res = await fetchImpl(url, { headers: { "x-api-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(12e3) });
  if (!res.ok) return "";
  const json = await res.json();
  const rows = Array.isArray(json?.setlist) ? json.setlist : [];
  const row = rows[0];
  if (!row?.eventDate) return "";
  const parts = String(row.eventDate).split("-");
  const date = parts.length === 3 ? parts[2] + "-" + parts[1] + "-" + parts[0] : row.eventDate;
  const venue = row.venue || {};
  const where = [venue.name, venue.city?.name, venue.city?.state].filter(Boolean).join(", ");
  return artist + " last played " + song + " on " + date + (where ? " at " + where : "") + ". Source: setlist.fm.";
}

// server/tyrone-kiwix.mjs
var DEFAULT_KIWIX_CANDIDATES = [
  "http://kiwix_web_1:8080",
  "http://kiwix_app_1:8080",
  "http://host.docker.internal:8898"
];
var KIWIX_INSTALL_HINT = "Install Kiwix from the App Store to give Tyrone Wikipedia";
function decodeHtml(text) {
  return String(text || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&#(d+);/g, (_, n) => {
    const code = Number(n);
    return Number.isFinite(code) && code >= 32 && code < 1114111 ? String.fromCodePoint(code) : " ";
  });
}
function stripTags(html) {
  return decodeHtml(String(html || "").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}
function cleanKiwixUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}
function looksLikeFactualQuestion(question) {
  const q = String(question || "").replace(/@tyrone\b[:,]?\s*/ig, " ").replace(/^(?:(?:hey|yo|ok|no|yes|well|thanks|lol)[,!]?\s+)?tyrone\b[,!?:.\s]*/i, "").trim();
  if (q.length < 4) return false;
  if (/^(hi|hello|hey|yo|sup|what'?s up|how are you|thanks|thank you|good morning|good night|tell me a joke|make me laugh|remember|forget)\b/i.test(q)) return false;
  if (/^(who|what|when|where|why|how|which|tell me about|explain|define|is |are |was |were |did |does |do |can you explain|history of|meaning of)\b/i.test(q)) return true;
  if (/\?$/.test(q) && q.split(/\s+/).length >= 3) return true;
  return false;
}
function extractKiwixQuery(question) {
  let q = String(question || "").replace(/@tyrone\b[:,]?\s*/ig, " ").replace(/\btyrone\b[,!?:.]*/ig, " ").replace(/[?!.]+$/g, "").trim();
  q = q.replace(/^(?:please\s+)?(?:tell me about|can you tell me about|explain|define|what is the|what is a|what is|what was the|what was a|what was|what are the|what are|who is the|who is|who was the|who was|who were|where is the|where is|when was the|when was|when did|why is|why did|how does|how did|how do|history of the|history of)\s+/i, "");
  q = q.replace(/\b(?:please|thanks|thank you|right now|in real life)\b/ig, " ");
  q = q.replace(/[^\p{L}\p{N}' -]+/gu, " ").replace(/\s+/g, " ").trim();
  const words = q.split(" ").filter(Boolean).slice(0, 6);
  return words.join(" ").slice(0, 80);
}
function parseKiwixSnippets(body, contentType = "", maxSnippets = 3) {
  const out = [];
  if (contentType.includes("json") || String(body || "").trim().startsWith("{") || String(body || "").trim().startsWith("[")) {
    try {
      const json = JSON.parse(body);
      const rows = Array.isArray(json) ? json : Array.isArray(json?.results) ? json.results : Array.isArray(json?.items) ? json.items : [];
      for (const row of rows) {
        if (out.length >= maxSnippets) break;
        const title = stripTags(row?.title || row?.label || "");
        const snippet = stripTags(row?.snippet || row?.extract || row?.summary || row?.text || "");
        if (!title && !snippet) continue;
        out.push({ title: title.slice(0, 100), snippet: snippet.slice(0, 260) });
      }
      if (out.length) return out;
    } catch {
    }
  }
  const html = String(body || "");
  const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = liRe.exec(html)) && out.length < maxSnippets) {
    const block = m[1];
    const linkMatch = block.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const title = stripTags(linkMatch[1]);
    if (!title || /^(previous|next|\d+|home|random)$/i.test(title)) continue;
    const citeMatch = block.match(/<(?:cite|p|div|span)[^>]*>([\s\S]*?)<\/(?:cite|p|div|span)>/i);
    const rest = citeMatch ? stripTags(citeMatch[1]) : stripTags(block.replace(linkMatch[0], ""));
    const snippet = rest.slice(0, 260);
    if (!snippet && title.length < 3) continue;
    out.push({ title: title.slice(0, 100), snippet });
  }
  return out;
}
async function detectKiwix({ configuredUrl = "", envUrl = process.env.EYES_KIWIX_URL || "", fetchImpl = fetch, timeoutMs = 2500 } = {}) {
  const candidates = [];
  for (const raw of [configuredUrl, envUrl, ...DEFAULT_KIWIX_CANDIDATES]) {
    const clean2 = cleanKiwixUrl(raw);
    if (clean2 && !candidates.includes(clean2)) candidates.push(clean2);
  }
  for (const url of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url + "/catalog/v2/entries?count=3", { signal: controller.signal });
      if (res.ok) {
        const text = await res.text();
        const books = (text.match(/<entry\b/gi) || []).length;
        return { ok: true, installed: true, url, books, message: books ? `Kiwix connected (${books} book${books === 1 ? "" : "s"} ready)` : "Kiwix connected (add a Wikipedia .zim file in Umbrel Downloads)" };
      }
      const root = await fetchImpl(url + "/", { signal: controller.signal });
      if (root.ok) {
        return { ok: true, installed: true, url, books: 0, message: "Kiwix connected" };
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, installed: false, url: cleanKiwixUrl(configuredUrl) || "", books: 0, message: KIWIX_INSTALL_HINT };
}
async function lookupKiwix(question, { configuredUrl = "", envUrl = process.env.EYES_KIWIX_URL || "", fetchImpl = fetch, timeoutMs = 5e3 } = {}) {
  if (!looksLikeFactualQuestion(question)) return null;
  const query = extractKiwixQuery(question);
  if (!query || query.length < 2) return null;
  const detected = await detectKiwix({ configuredUrl, envUrl, fetchImpl, timeoutMs: Math.min(2500, timeoutMs) });
  if (!detected.installed || !detected.url) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const searchUrl = detected.url + "/search?pattern=" + encodeURIComponent(query) + "&pageLength=3";
    const res = await fetchImpl(searchUrl, { signal: controller.signal });
    if (!res.ok) return null;
    const body = await res.text();
    const ct = res.headers?.get?.("content-type") || "";
    const snippets = parseKiwixSnippets(body, ct, 3);
    if (!snippets.length) return null;
    const text = snippets.map((s, idx) => `${idx + 1}. ${s.title}${s.snippet ? ": " + s.snippet : ""}`).join("\n").slice(0, 900);
    return { found: true, query, url: detected.url, snippets, text };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// server/media-core.mjs
import { randomBytes as randomBytes2 } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, mkdirSync, readdirSync, readFileSync as readFileSync4, renameSync as renameSync3, statSync, statfsSync, unlinkSync, writeFileSync as writeFileSync3 } from "node:fs";
import { join as join3 } from "node:path";
var MAX_UPLOAD = 10 * 1024 * 1024 * 1024;
var MAX_AGE_MS = 24 * 60 * 60 * 1e3;
var SWEEP_EVERY_MS = 30 * 60 * 1e3;
var MAX_TOTAL = 20 * 1024 * 1024 * 1024;
var MAX_FILES = 100;
var KEEP_FREE = 1024 * 1024 * 1024;
var TYPES = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav"
};
var EXT_TYPE = { mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", webm: "video/webm", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav" };
var UPLOAD_ID = /^[0-9a-f]{32}$/;
function guessType(name, type) {
  if (TYPES[type]) return type;
  const ext = String(name || "").toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1];
  return ext && EXT_TYPE[ext] ? EXT_TYPE[ext] : "";
}
function createMediaStore(dataDir, { now = () => Date.now(), freeBytes, maxAgeMs = MAX_AGE_MS } = {}) {
  const dir = join3(dataDir, "uploads");
  const indexFile = join3(dir, "index.json");
  const tickets = /* @__PURE__ */ new Map();
  let index = {};
  try {
    index = JSON.parse(readFileSync4(indexFile, "utf8")) || {};
  } catch {
    index = {};
  }
  const save = () => {
    mkdirSync(dir, { recursive: true, mode: 448 });
    writeFileSync3(indexFile + ".tmp", JSON.stringify(index), { mode: 384 });
    renameSync3(indexFile + ".tmp", indexFile);
  };
  const free = () => {
    if (freeBytes) return freeBytes();
    try {
      mkdirSync(dir, { recursive: true, mode: 448 });
      const s = statfsSync(dir);
      return s.bavail * s.bsize;
    } catch {
      return Infinity;
    }
  };
  const total = () => Object.values(index).reduce((sum, item) => sum + item.size, 0);
  const fileOf = (id) => join3(dir, id + "." + index[id].ext);
  return {
    ticket(owner, input) {
      const size = Number(input?.size);
      const type = guessType(input?.name, input?.type);
      if (!type) return { ok: false, error: "That kind of file can\u2019t be shared. Use a video (.mov, .mp4) or audio (.mp3, .m4a, .wav)." };
      if (!Number.isInteger(size) || size <= 0) return { ok: false, error: "That file looks empty." };
      if (size > MAX_UPLOAD) return { ok: false, error: "That file is bigger than 10 GB. Trim it in the Photos app (Edit) and try again." };
      if (Object.keys(index).length >= MAX_FILES) return { ok: false, error: "There are already 100 shared files. Remove some first." };
      if (total() + size > MAX_TOTAL) return { ok: false, error: "Temporary shared videos are using the 20 GB limit. End a watch (or remove one) first." };
      if (free() < size + KEEP_FREE) return { ok: false, error: "The Umbrel is almost out of space." };
      const id = randomBytes2(16).toString("hex");
      const ticket = randomBytes2(16).toString("hex");
      tickets.set(ticket, { id, owner, size, type, name: String(input?.name || "video").replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 80) || "video", until: now() + 10 * 60 * 1e3 });
      for (const [key, t] of tickets) if (t.until < now()) tickets.delete(key);
      return { ok: true, ticket, id };
    },
    /** Stream the request body to disk. Resolves { ok, id } or { ok:false, status, error }. */
    async receive(ticketId, req) {
      const t = tickets.get(ticketId);
      tickets.delete(ticketId);
      if (!t || t.until < now()) return { ok: false, status: 403, error: "upload ticket expired, try again" };
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared !== t.size) return { ok: false, status: 400, error: "size does not match" };
      mkdirSync(dir, { recursive: true, mode: 448 });
      const ext = TYPES[t.type];
      const part = join3(dir, t.id + ".part");
      const out = createWriteStream(part, { mode: 384 });
      let got = 0;
      let tooBig = false;
      try {
        for await (const chunk of req) {
          got += chunk.length;
          if (got > t.size) {
            tooBig = true;
            break;
          }
          if (!out.write(chunk)) await new Promise((done) => out.once("drain", done));
        }
      } catch {
      }
      await new Promise((done) => out.end(done));
      if (tooBig || got !== t.size) {
        try {
          unlinkSync(part);
        } catch {
        }
        return { ok: false, status: 400, error: tooBig ? "file bigger than announced" : "upload did not finish" };
      }
      renameSync3(part, join3(dir, t.id + "." + ext));
      index[t.id] = { owner: t.owner, name: t.name, type: t.type, ext, size: t.size, at: now() };
      save();
      return { ok: true, id: t.id };
    },
    list(owner) {
      return Object.entries(index).filter(([, v]) => v.owner === owner).map(([id, v]) => ({ id, name: v.name, size: v.size, type: v.type, at: v.at, expiresAt: v.at + maxAgeMs }));
    },
    /** Remove every file of this owner except keepId (used when a new watch replaces the old one). */
    removeAllFor(owner, keepId = "") {
      let removed = 0;
      for (const [id, v] of Object.entries(index)) {
        if (v.owner !== owner || id === keepId) continue;
        try {
          unlinkSync(fileOf(id));
        } catch {
        }
        delete index[id];
        removed += 1;
      }
      if (removed) save();
      return { ok: true, removed };
    },
    /**
     * Safety sweep. Removes uploads older than maxAgeMs, files in the folder that the index
     * does not know about (half uploads, leftovers) once they are older than maxAgeMs, and
     * nothing else. Only names this app creates are ever touched, and never a link or folder.
     */
    sweep() {
      let removed = 0;
      const cutoff = now() - maxAgeMs;
      for (const [id, v] of Object.entries(index)) {
        if (v.at > cutoff) continue;
        try {
          unlinkSync(fileOf(id));
        } catch {
        }
        delete index[id];
        removed += 1;
      }
      let names = [];
      try {
        names = readdirSync(dir);
      } catch {
        names = [];
      }
      const ours = /^([0-9a-f]{32})\.(part|mp4|mov|m4v|webm|mp3|m4a|aac|wav)$/;
      for (const name of names) {
        const m = ours.exec(name);
        if (!m) continue;
        if (index[m[1]] && name !== m[1] + ".part") continue;
        try {
          const info = lstatSync(join3(dir, name));
          if (!info.isFile() || info.mtimeMs > cutoff) continue;
          unlinkSync(join3(dir, name));
          removed += 1;
        } catch {
        }
      }
      if (removed) save();
      return { ok: true, removed };
    },
    remove(owner, id) {
      if (!UPLOAD_ID.test(id || "") || !index[id]) return { ok: false, status: 404, error: "not found" };
      if (index[id].owner !== owner) return { ok: false, status: 403, error: "only the person who shared it can remove it" };
      try {
        unlinkSync(fileOf(id));
      } catch {
      }
      delete index[id];
      save();
      return { ok: true };
    },
    info(id) {
      if (!UPLOAD_ID.test(id || "") || !index[id]) return null;
      return { ...index[id], id };
    },
    /** Serve with HTTP Range support (Safari needs it for video). */
    serve(id, req, res) {
      const item = this.info(id);
      let size = 0;
      try {
        size = item ? statSync(fileOf(id)).size : 0;
      } catch {
        size = 0;
      }
      if (!item || !size) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      const headers = { "Content-Type": item.type, "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" };
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      if (range && (range[1] || range[2])) {
        let start = range[1] ? Number(range[1]) : size - Number(range[2]);
        let end = range[1] && range[2] ? Number(range[2]) : size - 1;
        if (start < 0) start = 0;
        if (end >= size) end = size - 1;
        if (start > end || start >= size) {
          res.writeHead(416, { "Content-Range": "bytes */" + size });
          res.end();
          return;
        }
        res.writeHead(206, { ...headers, "Content-Range": "bytes " + start + "-" + end + "/" + size, "Content-Length": end - start + 1 });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(fileOf(id), { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, { ...headers, "Content-Length": size });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream(fileOf(id)).pipe(res);
    }
  };
}

// server/photo-core.mjs
import { randomBytes as randomBytes3 } from "node:crypto";
import { createReadStream as createReadStream2, createWriteStream as createWriteStream2, existsSync as existsSync3, mkdirSync as mkdirSync2, readFileSync as readFileSync5, renameSync as renameSync4, statSync as statSync2, unlinkSync as unlinkSync2, writeFileSync as writeFileSync4 } from "node:fs";
import { join as join4 } from "node:path";
var MAX_PHOTO_BYTES = 22e5;
var PHOTO_ID = /^[0-9a-f]{32}$/;
function createPhotoStore(dataDir, { now = () => Date.now(), maxAgeMs = 0 } = {}) {
  const dir = join4(dataDir, "photos");
  const indexFile = join4(dir, "index.json");
  const tickets = /* @__PURE__ */ new Map();
  let index = {};
  try {
    index = JSON.parse(readFileSync5(indexFile, "utf8")) || {};
  } catch {
    index = {};
  }
  const save = () => {
    mkdirSync2(dir, { recursive: true });
    const tmp = indexFile + ".tmp";
    writeFileSync4(tmp, JSON.stringify(index), { mode: 384 });
    renameSync4(tmp, indexFile);
  };
  const filePath = (id) => join4(dir, id + ".enc");
  return {
    ticket(owner, input) {
      const size = Number(input?.size);
      if (!Number.isInteger(size) || size <= 0) return { ok: false, error: "That picture is empty." };
      if (size > MAX_PHOTO_BYTES) return { ok: false, error: "That picture is too big (2 MB at most)." };
      for (const [k, v] of tickets) if (v.until < now()) tickets.delete(k);
      const id = randomBytes3(16).toString("hex");
      const ticket = randomBytes3(16).toString("hex");
      tickets.set(ticket, { id, owner, size, until: now() + 10 * 60 * 1e3 });
      return { ok: true, id, ticket };
    },
    receive(ticket, req) {
      const t = tickets.get(ticket);
      if (!t || t.until < now()) {
        tickets.delete(ticket);
        return Promise.resolve({ ok: false, status: 404, error: "That upload expired. Try sending the picture again." });
      }
      tickets.delete(ticket);
      mkdirSync2(dir, { recursive: true });
      const tmp = filePath(t.id) + ".part";
      const out = createWriteStream2(tmp, { mode: 384 });
      let received = 0;
      let aborted = false;
      return new Promise((resolve) => {
        const fail = (status, error) => {
          if (aborted) return;
          aborted = true;
          out.destroy();
          try {
            unlinkSync2(tmp);
          } catch {
          }
          resolve({ ok: false, status, error });
        };
        req.on("data", (chunk) => {
          received += chunk.length;
          if (received > MAX_PHOTO_BYTES) {
            req.destroy();
            fail(413, "That picture is too big (2 MB at most).");
            return;
          }
          if (!aborted) out.write(chunk);
        });
        req.on("error", () => fail(400, "The upload was interrupted."));
        req.on("aborted", () => fail(400, "The upload was interrupted."));
        req.on("end", () => {
          if (aborted) return;
          out.end(() => {
            if (aborted) return;
            if (received <= 0) {
              fail(400, "That picture is empty.");
              return;
            }
            try {
              renameSync4(tmp, filePath(t.id));
              index[t.id] = { owner: t.owner, size: received, at: now() };
              save();
              resolve({ ok: true, id: t.id, size: received });
            } catch {
              fail(500, "Could not save the picture on the Umbrel.");
            }
          });
        });
      });
    },
    serve(id, req, res) {
      if (!PHOTO_ID.test(id) || !index[id]) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const p = filePath(id);
      if (!existsSync3(p)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const st = statSync2(p);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": st.size,
        "Cache-Control": "private, max-age=604800",
        "X-Content-Type-Options": "nosniff"
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream2(p).pipe(res);
    },
    // Optional sweep: only removes files if maxAgeMs > 0 (OFF by default).
    sweep() {
      if (!maxAgeMs || maxAgeMs <= 0) return { removed: 0 };
      const cutoff = now() - maxAgeMs;
      let removed = 0;
      for (const [id, meta] of Object.entries(index)) {
        if (meta.at < cutoff) {
          try {
            unlinkSync2(filePath(id));
          } catch {
          }
          delete index[id];
          removed += 1;
        }
      }
      if (removed) save();
      return { removed };
    },
    stats() {
      return { count: Object.keys(index).length, expiryEnabled: Boolean(maxAgeMs > 0) };
    }
  };
}

// server/file-core.mjs
import { randomBytes as randomBytes4 } from "node:crypto";
import { createReadStream as createReadStream3, createWriteStream as createWriteStream3, existsSync as existsSync4, mkdirSync as mkdirSync3, readFileSync as readFileSync6, renameSync as renameSync5, statSync as statSync3, unlinkSync as unlinkSync3, writeFileSync as writeFileSync5 } from "node:fs";
import { join as join5 } from "node:path";
var MAX_FILE_BYTES = 525e5;
var FILE_ID = /^[0-9a-f]{32}$/;
function createFileStore(dataDir, { now = () => Date.now(), maxAgeMs = 0 } = {}) {
  const dir = join5(dataDir, "files");
  const indexFile = join5(dir, "index.json");
  const tickets = /* @__PURE__ */ new Map();
  let index = {};
  try {
    index = JSON.parse(readFileSync6(indexFile, "utf8")) || {};
  } catch {
    index = {};
  }
  const save = () => {
    mkdirSync3(dir, { recursive: true });
    const tmp = indexFile + ".tmp";
    writeFileSync5(tmp, JSON.stringify(index), { mode: 384 });
    renameSync5(tmp, indexFile);
  };
  const filePath = (id) => join5(dir, id + ".enc");
  return {
    ticket(owner, input) {
      const size = Number(input?.size);
      if (!Number.isInteger(size) || size <= 0) return { ok: false, error: "That file is empty." };
      if (size > MAX_FILE_BYTES) return { ok: false, error: "That file is too big (50 MB at most)." };
      for (const [k, v] of tickets) if (v.until < now()) tickets.delete(k);
      const id = randomBytes4(16).toString("hex");
      const ticket = randomBytes4(16).toString("hex");
      tickets.set(ticket, { id, owner, size, until: now() + 15 * 60 * 1e3 });
      return { ok: true, id, ticket };
    },
    receive(ticket, req) {
      const t = tickets.get(ticket);
      if (!t || t.until < now()) {
        tickets.delete(ticket);
        return Promise.resolve({ ok: false, status: 404, error: "That upload expired. Try sending the file again." });
      }
      tickets.delete(ticket);
      mkdirSync3(dir, { recursive: true });
      const tmp = filePath(t.id) + ".part";
      const out = createWriteStream3(tmp, { mode: 384 });
      let received = 0;
      let aborted = false;
      return new Promise((resolve) => {
        const fail = (status, error) => {
          if (aborted) return;
          aborted = true;
          out.destroy();
          try {
            unlinkSync3(tmp);
          } catch {
          }
          resolve({ ok: false, status, error });
        };
        req.on("data", (chunk) => {
          received += chunk.length;
          if (received > MAX_FILE_BYTES) {
            req.destroy();
            fail(413, "That file is too big (50 MB at most).");
            return;
          }
          if (!aborted) out.write(chunk);
        });
        req.on("error", () => fail(400, "The upload was interrupted."));
        req.on("aborted", () => fail(400, "The upload was interrupted."));
        req.on("end", () => {
          if (aborted) return;
          out.end(() => {
            if (aborted) return;
            if (received <= 0) {
              fail(400, "That file is empty.");
              return;
            }
            try {
              renameSync5(tmp, filePath(t.id));
              index[t.id] = { owner: t.owner, size: received, at: now() };
              save();
              resolve({ ok: true, id: t.id, size: received });
            } catch {
              fail(500, "Could not save the file on the Umbrel.");
            }
          });
        });
      });
    },
    serve(id, req, res) {
      if (!FILE_ID.test(id) || !index[id]) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const p = filePath(id);
      if (!existsSync4(p)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const st = statSync3(p);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": st.size,
        "Cache-Control": "private, max-age=604800",
        "X-Content-Type-Options": "nosniff"
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream3(p).pipe(res);
    },
    // Optional sweep: only removes files if maxAgeMs > 0 (OFF by default).
    sweep() {
      if (!maxAgeMs || maxAgeMs <= 0) return { removed: 0 };
      const cutoff = now() - maxAgeMs;
      let removed = 0;
      for (const [id, meta] of Object.entries(index)) {
        if (meta.at < cutoff) {
          try {
            unlinkSync3(filePath(id));
          } catch {
          }
          delete index[id];
          removed += 1;
        }
      }
      if (removed) save();
      return { removed };
    },
    stats() {
      return { count: Object.keys(index).length, expiryEnabled: Boolean(maxAgeMs > 0) };
    }
  };
}

// server/songfacts-core.mjs
import { chmodSync as chmodSync3, existsSync as existsSync5, mkdirSync as mkdirSync4, readFileSync as readFileSync7, renameSync as renameSync6, unlinkSync as unlinkSync4, writeFileSync as writeFileSync6 } from "node:fs";
import { join as join6 } from "node:path";
var SETLIST_BASE = "https://api.setlist.fm/rest/1.0";
var MB_BASE = "https://musicbrainz.org/ws/2";
var MB_USER_AGENT = "JamBandBoyBand/2.3.0 (https://github.com/yourdadyourmom8013/Party-App)";
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function cleanStr(s, max = 120) {
  return String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function normalizeSongName(name) {
  return cleanStr(name, 140).toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9]+/g, " ").trim();
}
function parseSetlistDate(ddmmyyyy) {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(ddmmyyyy || "").trim());
  if (!m) return null;
  const day2 = Number(m[1]);
  const month = Number(m[2]);
  const year2 = Number(m[3]);
  if (month < 1 || month > 12 || day2 < 1 || day2 > 31) return null;
  const ms = Date.UTC(year2, month - 1, day2);
  return {
    iso: `${year2}-${String(month).padStart(2, "0")}-${String(day2).padStart(2, "0")}`,
    label: `${MONTHS[month - 1]} ${day2}, ${year2}`,
    ms
  };
}
function formatReleaseMonthYear(dateStr) {
  const s = String(dateStr || "").trim();
  const ym = /^(\d{4})-(\d{2})/.exec(s);
  if (ym) {
    const mon = Number(ym[2]);
    if (mon >= 1 && mon <= 12) return `${MONTHS[mon - 1]} ${ym[1]}`;
  }
  const y = /^(\d{4})/.exec(s);
  return y ? y[1] : "";
}
function extractSetlistSongs(setlist) {
  const sets = setlist?.sets?.set;
  if (!Array.isArray(sets)) return [];
  const songs = [];
  for (const s of sets) {
    if (!Array.isArray(s?.song)) continue;
    for (const item of s.song) {
      const name = cleanStr(item?.name, 120);
      if (name && !item?.tape) songs.push(name);
    }
  }
  return songs;
}
function computeSongStats(setlists, songName, { totalShowsKnown = 0, nowMs = Date.now() } = {}) {
  const target = normalizeSongName(songName);
  if (!target || !Array.isArray(setlists) || !setlists.length) {
    return {
      timesPlayed: 0,
      timesPlayed12m: 0,
      lastPlayed: "",
      debut: "",
      bustoutGap: null,
      showsChecked: 0,
      approximate: true
    };
  }
  const parsed = setlists.map((sl) => ({ sl, d: parseSetlistDate(sl?.eventDate), songs: extractSetlistSongs(sl) })).filter((x) => x.d).sort((a, b) => b.d.ms - a.d.ms);
  const twelveMonthsAgo = nowMs - 365 * 86400 * 1e3;
  const playIndices = [];
  let timesPlayed12m = 0;
  for (let i2 = 0; i2 < parsed.length; i2 += 1) {
    const matched = parsed[i2].songs.some((s) => normalizeSongName(s) === target);
    if (matched) {
      playIndices.push(i2);
      if (parsed[i2].d.ms >= twelveMonthsAgo && parsed[i2].d.ms <= nowMs + 86400 * 1e3) {
        timesPlayed12m += 1;
      }
    }
  }
  const timesPlayed = playIndices.length;
  const lastPlayed = timesPlayed ? parsed[playIndices[0]].d.label : "";
  const debut = timesPlayed ? parsed[playIndices[playIndices.length - 1]].d.label : "";
  let bustoutGap = null;
  if (timesPlayed >= 2 && playIndices[0] === 0) {
    bustoutGap = Math.max(0, playIndices[1] - 1);
  } else if (timesPlayed >= 1 && playIndices[0] > 0) {
    bustoutGap = playIndices[0];
  }
  const approximate = totalShowsKnown > parsed.length || parsed.length < 15;
  return {
    timesPlayed,
    timesPlayed12m,
    lastPlayed,
    debut,
    bustoutGap,
    showsChecked: parsed.length,
    approximate
  };
}
function parseMusicBrainzAlbum(mbJson, bandName = "") {
  const recs = Array.isArray(mbJson?.recordings) ? mbJson.recordings : [];
  const wantBand = normalizeSongName(bandName);
  const candidates = [];
  for (const rec of recs) {
    const credit = Array.isArray(rec["artist-credit"]) ? rec["artist-credit"].map((c) => c?.name || c?.artist?.name || "").join(" ") : "";
    const bandMatch = !wantBand || normalizeSongName(credit).includes(wantBand) || wantBand.includes(normalizeSongName(credit));
    const releases = Array.isArray(rec.releases) ? rec.releases : [];
    for (const rel of releases) {
      const title = cleanStr(rel?.title, 120);
      if (!title) continue;
      const rg = rel["release-group"] || {};
      const primaryType = String(rg["primary-type"] || "").toLowerCase();
      const secondaryTypes = Array.isArray(rg["secondary-types"]) ? rg["secondary-types"].map((x) => String(x).toLowerCase()) : [];
      const isStudioAlbum = primaryType === "album" && !secondaryTypes.includes("live") && !secondaryTypes.includes("compilation");
      const isOfficial = String(rel?.status || "").toLowerCase() === "official";
      const dateStr = String(rel?.date || "");
      const sortDate = dateStr ? dateStr.padEnd(10, "-99") : "9999-99-99";
      candidates.push({
        title,
        dateStr,
        releaseMonthYear: formatReleaseMonthYear(dateStr),
        score: (bandMatch ? 100 : 0) + (isStudioAlbum ? 50 : 0) + (isOfficial ? 20 : 0) + (dateStr ? 10 : 0),
        sortDate
      });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || a.sortDate.localeCompare(b.sortDate));
  const best = candidates[0];
  return {
    album: best.title,
    releaseDate: best.releaseMonthYear || best.dateStr || ""
  };
}
function createSongFactsService({
  dataDir,
  fetchImpl = fetch,
  setlistBase = SETLIST_BASE,
  mbBase = MB_BASE,
  mbMinIntervalMs = 1050,
  maxPages = 5
} = {}) {
  const keyFile = join6(dataDir, "setlist-key.json");
  const cacheFile = join6(dataDir, "songfacts-cache.json");
  const memCache = /* @__PURE__ */ new Map();
  let mbLastAt = 0;
  function loadDiskCache() {
    try {
      const raw = JSON.parse(readFileSync7(cacheFile, "utf8"));
      if (raw && typeof raw === "object") {
        const now = Date.now();
        for (const [k, v] of Object.entries(raw)) {
          if (v && typeof v === "object" && v.expiresAt > now) memCache.set(k, v);
        }
      }
    } catch {
    }
  }
  loadDiskCache();
  function saveDiskCache() {
    try {
      mkdirSync4(dataDir, { recursive: true });
      const now = Date.now();
      const obj = {};
      let count = 0;
      for (const [k, v] of memCache.entries()) {
        if (v.expiresAt > now && count < 200) {
          obj[k] = v;
          count += 1;
        }
      }
      const tmp = cacheFile + ".tmp";
      writeFileSync6(tmp, JSON.stringify(obj), { mode: 384 });
      renameSync6(tmp, cacheFile);
    } catch {
    }
  }
  function getCached(key) {
    const hit = memCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      memCache.delete(key);
      return null;
    }
    return hit.value;
  }
  function setCached(key, value, ttlMs) {
    memCache.set(key, { value, expiresAt: Date.now() + ttlMs });
    saveDiskCache();
  }
  function readApiKey() {
    try {
      const parsed = JSON.parse(readFileSync7(keyFile, "utf8"));
      return typeof parsed?.apiKey === "string" ? parsed.apiKey.trim() : "";
    } catch {
      return "";
    }
  }
  function keyStatus() {
    const k = readApiKey();
    if (!k) return { configured: false, last4: "" };
    return { configured: true, last4: k.length >= 4 ? k.slice(-4) : "****" };
  }
  function saveApiKey(rawKey) {
    const k = String(rawKey || "").trim();
    if (!k || k.length < 8 || k.length > 128 || /\s/.test(k)) {
      return { ok: false, error: "That does not look like a valid setlist.fm API key." };
    }
    mkdirSync4(dataDir, { recursive: true });
    const tmp = keyFile + ".tmp";
    writeFileSync6(tmp, JSON.stringify({ apiKey: k, savedAt: Date.now() }), { mode: 384 });
    chmodSync3(tmp, 384);
    renameSync6(tmp, keyFile);
    return { ok: true, ...keyStatus() };
  }
  function clearApiKey() {
    try {
      if (existsSync5(keyFile)) unlinkSync4(keyFile);
    } catch {
    }
    return { ok: true, configured: false, last4: "" };
  }
  async function mbFetchJson(url) {
    const wait = mbMinIntervalMs - (Date.now() - mbLastAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    mbLastAt = Date.now();
    const res = await fetchImpl(url, {
      headers: {
        "User-Agent": MB_USER_AGENT,
        "Accept": "application/json"
      }
    });
    if (!res.ok) return null;
    return res.json();
  }
  async function setlistFetchJson(pathAndQuery, apiKey) {
    const res = await fetchImpl(setlistBase + pathAndQuery, {
      headers: {
        "x-api-key": apiKey,
        "Accept": "application/json"
      }
    });
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error("Your setlist.fm API key was rejected. Check it in Settings."), { code: "BAD_KEY" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`setlist.fm returned HTTP ${res.status}`);
    return res.json();
  }
  async function fetchBandSetlists(bandName) {
    const band = cleanStr(bandName, 100);
    if (!band) return { ok: false, error: "Enter a band name first." };
    const apiKey = readApiKey();
    if (!apiKey) {
      return {
        ok: true,
        configured: false,
        needsKey: true,
        band,
        message: "Add a free setlist.fm API key in \u2630 \u203A Settings to pull live setlists and play counts.",
        latestSetlist: null,
        bandSongs: []
      };
    }
    const cacheKey = "band:" + normalizeSongName(band);
    const cached = getCached(cacheKey);
    if (cached) return cached;
    try {
      const search = await setlistFetchJson(`/search/artists?artistName=${encodeURIComponent(band)}&sort=relevance`, apiKey);
      const artists = Array.isArray(search?.artist) ? search.artist : [];
      if (!artists.length) {
        return { ok: true, configured: true, band, artist: null, latestSetlist: null, bandSongs: [], message: `Couldn't find "${band}" on setlist.fm.` };
      }
      const normBand = normalizeSongName(band);
      const artist = artists.find((a) => normalizeSongName(a.name) === normBand) || artists[0];
      const mbid = artist.mbid;
      const allSetlists = [];
      let totalShowsKnown = 0;
      for (let p = 1; p <= maxPages; p += 1) {
        const page = await setlistFetchJson(`/artist/${encodeURIComponent(mbid)}/setlists?p=${p}`, apiKey);
        if (!page || !Array.isArray(page.setlist) || !page.setlist.length) break;
        if (p === 1) totalShowsKnown = Number(page.total) || page.setlist.length;
        allSetlists.push(...page.setlist);
        if (allSetlists.length >= totalShowsKnown) break;
      }
      const songCounts = /* @__PURE__ */ new Map();
      let latestSetlist = null;
      for (const sl of allSetlists) {
        const songs = extractSetlistSongs(sl);
        if (!latestSetlist && songs.length) {
          const d = parseSetlistDate(sl.eventDate);
          latestSetlist = {
            date: d?.label || sl.eventDate || "",
            venue: cleanStr(sl.venue?.name, 100),
            city: cleanStr(sl.venue?.city?.name, 60),
            songs
          };
        }
        for (const s of songs) {
          const k = normalizeSongName(s);
          const prev = songCounts.get(k);
          if (prev) prev.count += 1;
          else songCounts.set(k, { name: s, count: 1 });
        }
      }
      const bandSongs = [...songCounts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).map((x) => x.name).slice(0, 150);
      const result = {
        ok: true,
        configured: true,
        band: artist.name || band,
        artist: { mbid, name: artist.name || band },
        latestSetlist,
        bandSongs,
        totalShowsKnown,
        _setlists: allSetlists
        // kept in server cache only; stripped before sending to client
      };
      setCached(cacheKey, result, 15 * 60 * 1e3);
      return result;
    } catch (err) {
      return { ok: false, configured: true, error: err?.message || "Could not reach setlist.fm right now." };
    }
  }
  async function getBandInfo(bandName) {
    const res = await fetchBandSetlists(bandName);
    if (!res || !res._setlists) return res;
    const { _setlists, ...publicRes } = res;
    return publicRes;
  }
  async function getSongFacts({ band: rawBand, song: rawSong } = {}) {
    const band = cleanStr(rawBand, 100);
    const song = cleanStr(rawSong, 120);
    if (!band || !song) return { ok: false, error: "Pick a band and a song first." };
    const factCacheKey = "facts:" + normalizeSongName(band) + "::" + normalizeSongName(song);
    const cached = getCached(factCacheKey);
    if (cached) return cached;
    let stats = null;
    let configured = Boolean(readApiKey());
    let setlistNote = "";
    if (configured) {
      const bandData = await fetchBandSetlists(band);
      if (bandData?.ok && Array.isArray(bandData._setlists)) {
        stats = computeSongStats(bandData._setlists, song, { totalShowsKnown: bandData.totalShowsKnown || 0 });
      } else if (bandData?.error) {
        setlistNote = bandData.error;
      }
    } else {
      setlistNote = "Add a free setlist.fm API key in \u2630 \u203A Settings for play counts, last played, debut, and bustout stats.";
    }
    let albumInfo = null;
    try {
      const q = `recording:"${song.replace(/"/g, "")}" AND artist:"${band.replace(/"/g, "")}"`;
      const mbJson = await mbFetchJson(`${mbBase}/recording/?query=${encodeURIComponent(q)}&fmt=json&limit=5`);
      albumInfo = parseMusicBrainzAlbum(mbJson, band);
    } catch {
    }
    const result = {
      ok: true,
      configured,
      band,
      song,
      album: albumInfo?.album || "",
      releaseDate: albumInfo?.releaseDate || "",
      stats,
      note: setlistNote
    };
    setCached(factCacheKey, result, 60 * 60 * 1e3);
    return result;
  }
  return {
    keyStatus,
    saveApiKey,
    clearApiKey,
    getBandInfo,
    getSongFacts
  };
}

// server/caretaker-core.mjs
import { existsSync as existsSync6, readFileSync as readFileSync8, renameSync as renameSync7, writeFileSync as writeFileSync7, chmodSync as chmodSync4 } from "node:fs";
import { join as join7 } from "node:path";
var MAX_INCIDENTS = 40;
var ALERT_GAP_MS = 30 * 60 * 1e3;
var ALERT_MAX_PER_DAY = 6;
function redact(text) {
  return String(text ?? "").replace(/\b(?:https?|wss?|rtmps?):\/\/\S+/gi, "[link removed]").replace(/\b(username|password|token|key|auth)=([^&\s]+)/gi, "$1=[removed]").replace(/\b[0-9a-f]{32,}\b/gi, "[removed]").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
}
function createCaretakerLog(dataDir, { now = () => Date.now() } = {}) {
  const file = join7(dataDir, "caretaker.json");
  let data = { v: 1, owner: "", incidents: [], alerts: [], needsYou: {} };
  try {
    if (existsSync6(file)) {
      const parsed = JSON.parse(readFileSync8(file, "utf8"));
      if (parsed && parsed.v === 1 && Array.isArray(parsed.incidents)) data = { ...data, ...parsed };
    }
  } catch {
  }
  function save() {
    try {
      const tmp = file + ".tmp";
      writeFileSync7(tmp, JSON.stringify(data), { mode: 384 });
      chmodSync4(tmp, 384);
      renameSync7(tmp, file);
    } catch {
    }
  }
  function add(kind, text, level = "fixed") {
    const item = { at: now(), kind: String(kind).slice(0, 40), text: redact(text), level };
    data.incidents.push(item);
    if (data.incidents.length > MAX_INCIDENTS) data.incidents.splice(0, data.incidents.length - MAX_INCIDENTS);
    save();
    return item;
  }
  function allowAlert(kind) {
    const t = now();
    data.alerts = data.alerts.filter((a) => t - a.at < 24 * 3600 * 1e3);
    if (data.alerts.length >= ALERT_MAX_PER_DAY) return false;
    const last = [...data.alerts].reverse().find((a) => a.kind === kind);
    if (last && t - last.at < ALERT_GAP_MS) return false;
    data.alerts.push({ at: t, kind });
    save();
    return true;
  }
  return {
    add,
    allowAlert,
    list: () => data.incidents.slice().reverse(),
    owner: () => data.owner || "",
    setOwner(pubkey) {
      if (!/^[0-9a-f]{64}$/.test(pubkey)) return false;
      if (data.owner && data.owner !== pubkey) return false;
      data.owner = pubkey;
      save();
      return true;
    },
    needsYou: () => ({ ...data.needsYou }),
    // 2.4.4: remember which parts are down on disk, so a restart of the helper doesn't lose
    // the "came back" entry or leave "Needs you" stuck after the part recovers.
    openDown: () => ({ ...data.openDown || {} }),
    setOpenDown(part, info) {
      data.openDown = { ...data.openDown || {} };
      if (info) data.openDown[part] = info;
      else delete data.openDown[part];
      save();
    },
    setNeedsYou(part, on) {
      if (on) data.needsYou[part] = now();
      else delete data.needsYou[part];
      save();
    },
    status() {
      if (Object.keys(data.needsYou).length) return "needs-you";
      const dayAgo = now() - 24 * 3600 * 1e3;
      if (data.incidents.some((i2) => i2.at >= dayAgo && i2.level === "fixed")) return "fixed";
      return "good";
    }
  };
}
function createHealthLoop({
  log,
  checkStream,
  checkRelay,
  sendAlert,
  intervalMs = 3e4,
  failThreshold = 2,
  now = () => Date.now()
}) {
  const parts = {
    stream: { name: "Live TV helper", check: checkStream, fails: 0, down: false, downSince: 0, selfHealed: false },
    relay: { name: "message relay", check: checkRelay, fails: 0, down: false, downSince: 0, selfHealed: false }
  };
  let timer = null;
  let running = false;
  let lastPushBeat = now();
  let pushStallNoted = false;
  async function alert(kind, text) {
    if (!log.owner()) return false;
    if (!log.allowAlert(kind)) return false;
    try {
      await sendAlert(log.owner(), text);
      return true;
    } catch {
      return false;
    }
  }
  async function checkPart(key) {
    const p = parts[key];
    let ok = false;
    try {
      ok = Boolean(await p.check());
    } catch {
      ok = false;
    }
    if (!p.restored) {
      p.restored = true;
      const saved = log.openDown()[key];
      const legacy = !saved && log.needsYou()[key] ? { since: Number(log.needsYou()[key]) || now() } : null;
      const resume = saved || legacy;
      if (resume && !p.down) {
        p.down = true;
        p.downSince = Number(resume.since) || now();
        p.selfHealed = Boolean(resume.selfHealed);
        p.alertFrom = now();
      }
    }
    if (!ok) {
      p.fails += 1;
      if (p.fails >= failThreshold && !p.down) {
        p.down = true;
        p.downSince = now();
        log.setOpenDown(key, { since: p.downSince, selfHealed: false });
        log.add(key + "-down", key === "stream" ? "Boy Band's Live TV helper stopped answering. I'm watching for it to come back." : "Boy Band's message relay stopped answering. Messages may be delayed until it comes back.", "problem");
      }
      if (p.down && now() - Math.max(p.downSince, p.alertFrom || 0) > 5 * 60 * 1e3) {
        const wasNeeded = Boolean(log.needsYou()[key]);
        log.setNeedsYou(key, true);
        if (!wasNeeded) {
          log.add(key + "-needs-you", key === "stream" ? "Boy Band's Live TV helper has not come back after 5 minutes. Live TV may not work until the app is restarted." : "Boy Band's message relay has not come back after 5 minutes. Messages may not arrive until the app is restarted.", "needs-you");
          await alert(key + "-needs-you", key === "stream" ? "Boy Band's Live TV helper stopped and hasn't come back. Please open Boy Band's Settings > Helper, or tell Grok." : "Boy Band's message relay stopped and hasn't come back. Please open Boy Band's Settings > Helper, or tell Grok.");
        }
      }
      return;
    }
    p.fails = 0;
    if (p.down) {
      p.down = false;
      const secs = Math.max(1, Math.round((now() - p.downSince) / 1e3));
      p.alertFrom = 0;
      log.setNeedsYou(key, false);
      const text = key === "stream" ? "Boy Band's Live TV helper stopped answering and came back on its own" + (p.selfHealed ? " after restarting itself" : "") + " (after about " + secs + " s). Everything's fine now." : "Boy Band's message relay stopped answering and came back (after about " + secs + " s). Everything's fine now.";
      log.add(key + "-back", text, "fixed");
      p.selfHealed = false;
      log.setOpenDown(key, null);
      await alert(key + "-back", text);
    }
  }
  async function tick() {
    if (running) return;
    running = true;
    try {
      const late = now() - lastPushBeat - intervalMs;
      if (late > 6e4 && !pushStallNoted) {
        pushStallNoted = true;
        log.add("push-slow", "The notification helper was busy or paused for about " + Math.round(late / 1e3) + " s.", "fixed");
      } else if (late <= 6e4) pushStallNoted = false;
      lastPushBeat = now();
      await checkPart("stream");
      await checkPart("relay");
    } finally {
      running = false;
    }
  }
  return {
    tick,
    noteSelfRestart(key) {
      if (!parts[key]) return;
      parts[key].selfHealed = true;
      const saved = log.openDown()[key];
      if (saved) log.setOpenDown(key, { ...saved, selfHealed: true });
    },
    start() {
      if (timer) return;
      timer = setInterval(() => {
        void tick();
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    parts
  };
}

// server/stuck-guard.mjs
import { Worker } from "node:worker_threads";
import { writeFileSync as writeFileSync8, existsSync as existsSync7, unlinkSync as unlinkSync5 } from "node:fs";
import { join as join8 } from "node:path";
var WORKER_CODE = [
  "const { parentPort, workerData } = require('node:worker_threads');",
  "const { writeFileSync } = require('node:fs');",
  "const { staleMs, marker } = workerData;",
  "let last = Date.now();",
  "parentPort.on('message', () => { last = Date.now(); });",
  "setInterval(() => {",
  "  if (Date.now() - last > staleMs) {",
  "    try { writeFileSync(marker, JSON.stringify({ at: Date.now() }), { mode: 0o600 }); } catch {}",
  "    process.kill(process.pid, 'SIGKILL');",
  "  }",
  "}, 5000);"
].join("\n");
function startStuckGuard({ dataDir, name, staleMs = 9e4, beatMs = 5e3 }) {
  const marker = join8(dataDir, "caretaker-" + name + "-restart.json");
  let worker;
  try {
    worker = new Worker(WORKER_CODE, { eval: true, workerData: { staleMs, marker } });
    worker.unref();
  } catch {
    return null;
  }
  const beat = setInterval(() => {
    try {
      worker.postMessage(1);
    } catch {
    }
  }, beatMs);
  beat.unref?.();
  if (process.env.EYES_TEST_FREEZE === "1") {
    process.on("SIGUSR2", () => {
      const end = Date.now() + Number(process.env.EYES_TEST_FREEZE_MS || 6e5);
      while (Date.now() < end) {
      }
    });
  }
  return {
    marker,
    /** Returns true once if the previous run was ended by the guard. */
    tookMarker() {
      try {
        if (!existsSync7(marker)) return false;
        unlinkSync5(marker);
        return true;
      } catch {
        return false;
      }
    },
    stop() {
      clearInterval(beat);
      void worker.terminate();
    },
    writeMarker() {
      try {
        writeFileSync8(marker, "{}");
      } catch {
      }
    }
  };
}

// server/push-core.mjs
import { createHash } from "node:crypto";

// ../../boyband-340/src/node_modules/@noble/hashes/utils.js
/*! noble-hashes - MIT License (c) 2022 Paul Miller (paulmillr.com) */
function isBytes(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array";
}
function anumber(n, title = "") {
  if (!Number.isSafeInteger(n) || n < 0) {
    const prefix = title && `"${title}" `;
    throw new Error(`${prefix}expected integer >= 0, got ${n}`);
  }
}
function abytes(value, length, title = "") {
  const bytes = isBytes(value);
  const len = value?.length;
  const needsLen = length !== void 0;
  if (!bytes || needsLen && len !== length) {
    const prefix = title && `"${title}" `;
    const ofLen = needsLen ? ` of length ${length}` : "";
    const got = bytes ? `length=${len}` : `type=${typeof value}`;
    throw new Error(prefix + "expected Uint8Array" + ofLen + ", got " + got);
  }
  return value;
}
function aexists(instance, checkFinished = true) {
  if (instance.destroyed)
    throw new Error("Hash instance has been destroyed");
  if (checkFinished && instance.finished)
    throw new Error("Hash#digest() has already been called");
}
function aoutput(out, instance) {
  abytes(out, void 0, "digestInto() output");
  const min = instance.outputLen;
  if (out.length < min) {
    throw new Error('"digestInto() output" expected to be of length >=' + min);
  }
}
function clean(...arrays) {
  for (let i2 = 0; i2 < arrays.length; i2++) {
    arrays[i2].fill(0);
  }
}
function createView(arr) {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}
function rotr(word, shift) {
  return word << 32 - shift | word >>> shift;
}
var hasHexBuiltin = /* @__PURE__ */ (() => (
  // @ts-ignore
  typeof Uint8Array.from([]).toHex === "function" && typeof Uint8Array.fromHex === "function"
))();
var hexes = /* @__PURE__ */ Array.from({ length: 256 }, (_, i2) => i2.toString(16).padStart(2, "0"));
function bytesToHex(bytes) {
  abytes(bytes);
  if (hasHexBuiltin)
    return bytes.toHex();
  let hex = "";
  for (let i2 = 0; i2 < bytes.length; i2++) {
    hex += hexes[bytes[i2]];
  }
  return hex;
}
var asciis = { _0: 48, _9: 57, A: 65, F: 70, a: 97, f: 102 };
function asciiToBase16(ch) {
  if (ch >= asciis._0 && ch <= asciis._9)
    return ch - asciis._0;
  if (ch >= asciis.A && ch <= asciis.F)
    return ch - (asciis.A - 10);
  if (ch >= asciis.a && ch <= asciis.f)
    return ch - (asciis.a - 10);
  return;
}
function hexToBytes(hex) {
  if (typeof hex !== "string")
    throw new Error("hex string expected, got " + typeof hex);
  if (hasHexBuiltin)
    return Uint8Array.fromHex(hex);
  const hl = hex.length;
  const al = hl / 2;
  if (hl % 2)
    throw new Error("hex string expected, got unpadded hex of length " + hl);
  const array = new Uint8Array(al);
  for (let ai = 0, hi = 0; ai < al; ai++, hi += 2) {
    const n1 = asciiToBase16(hex.charCodeAt(hi));
    const n2 = asciiToBase16(hex.charCodeAt(hi + 1));
    if (n1 === void 0 || n2 === void 0) {
      const char = hex[hi] + hex[hi + 1];
      throw new Error('hex string expected, got non-hex character "' + char + '" at index ' + hi);
    }
    array[ai] = n1 * 16 + n2;
  }
  return array;
}
function concatBytes(...arrays) {
  let sum = 0;
  for (let i2 = 0; i2 < arrays.length; i2++) {
    const a = arrays[i2];
    abytes(a);
    sum += a.length;
  }
  const res = new Uint8Array(sum);
  for (let i2 = 0, pad = 0; i2 < arrays.length; i2++) {
    const a = arrays[i2];
    res.set(a, pad);
    pad += a.length;
  }
  return res;
}
function createHasher(hashCons, info = {}) {
  const hashC = (msg, opts) => hashCons(opts).update(msg).digest();
  const tmp = hashCons(void 0);
  hashC.outputLen = tmp.outputLen;
  hashC.blockLen = tmp.blockLen;
  hashC.create = (opts) => hashCons(opts);
  Object.assign(hashC, info);
  return Object.freeze(hashC);
}
function randomBytes5(bytesLength = 32) {
  const cr = typeof globalThis === "object" ? globalThis.crypto : null;
  if (typeof cr?.getRandomValues !== "function")
    throw new Error("crypto.getRandomValues must be defined");
  return cr.getRandomValues(new Uint8Array(bytesLength));
}
var oidNist = (suffix) => ({
  oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, suffix])
});

// ../../boyband-340/src/node_modules/@noble/hashes/_md.js
function Chi(a, b, c) {
  return a & b ^ ~a & c;
}
function Maj(a, b, c) {
  return a & b ^ a & c ^ b & c;
}
var HashMD = class {
  blockLen;
  outputLen;
  padOffset;
  isLE;
  // For partial updates less than block size
  buffer;
  view;
  finished = false;
  length = 0;
  pos = 0;
  destroyed = false;
  constructor(blockLen, outputLen, padOffset, isLE) {
    this.blockLen = blockLen;
    this.outputLen = outputLen;
    this.padOffset = padOffset;
    this.isLE = isLE;
    this.buffer = new Uint8Array(blockLen);
    this.view = createView(this.buffer);
  }
  update(data) {
    aexists(this);
    abytes(data);
    const { view, buffer, blockLen } = this;
    const len = data.length;
    for (let pos = 0; pos < len; ) {
      const take = Math.min(blockLen - this.pos, len - pos);
      if (take === blockLen) {
        const dataView = createView(data);
        for (; blockLen <= len - pos; pos += blockLen)
          this.process(dataView, pos);
        continue;
      }
      buffer.set(data.subarray(pos, pos + take), this.pos);
      this.pos += take;
      pos += take;
      if (this.pos === blockLen) {
        this.process(view, 0);
        this.pos = 0;
      }
    }
    this.length += data.length;
    this.roundClean();
    return this;
  }
  digestInto(out) {
    aexists(this);
    aoutput(out, this);
    this.finished = true;
    const { buffer, view, blockLen, isLE } = this;
    let { pos } = this;
    buffer[pos++] = 128;
    clean(this.buffer.subarray(pos));
    if (this.padOffset > blockLen - pos) {
      this.process(view, 0);
      pos = 0;
    }
    for (let i2 = pos; i2 < blockLen; i2++)
      buffer[i2] = 0;
    view.setBigUint64(blockLen - 8, BigInt(this.length * 8), isLE);
    this.process(view, 0);
    const oview = createView(out);
    const len = this.outputLen;
    if (len % 4)
      throw new Error("_sha2: outputLen must be aligned to 32bit");
    const outLen = len / 4;
    const state = this.get();
    if (outLen > state.length)
      throw new Error("_sha2: outputLen bigger than state");
    for (let i2 = 0; i2 < outLen; i2++)
      oview.setUint32(4 * i2, state[i2], isLE);
  }
  digest() {
    const { buffer, outputLen } = this;
    this.digestInto(buffer);
    const res = buffer.slice(0, outputLen);
    this.destroy();
    return res;
  }
  _cloneInto(to) {
    to ||= new this.constructor();
    to.set(...this.get());
    const { blockLen, buffer, length, finished, destroyed, pos } = this;
    to.destroyed = destroyed;
    to.finished = finished;
    to.length = length;
    to.pos = pos;
    if (length % blockLen)
      to.buffer.set(buffer);
    return to;
  }
  clone() {
    return this._cloneInto();
  }
};
var SHA256_IV = /* @__PURE__ */ Uint32Array.from([
  1779033703,
  3144134277,
  1013904242,
  2773480762,
  1359893119,
  2600822924,
  528734635,
  1541459225
]);

// ../../boyband-340/src/node_modules/@noble/hashes/sha2.js
var SHA256_K = /* @__PURE__ */ Uint32Array.from([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);
var SHA256_W = /* @__PURE__ */ new Uint32Array(64);
var SHA2_32B = class extends HashMD {
  constructor(outputLen) {
    super(64, outputLen, 8, false);
  }
  get() {
    const { A, B, C, D, E, F, G, H } = this;
    return [A, B, C, D, E, F, G, H];
  }
  // prettier-ignore
  set(A, B, C, D, E, F, G, H) {
    this.A = A | 0;
    this.B = B | 0;
    this.C = C | 0;
    this.D = D | 0;
    this.E = E | 0;
    this.F = F | 0;
    this.G = G | 0;
    this.H = H | 0;
  }
  process(view, offset) {
    for (let i2 = 0; i2 < 16; i2++, offset += 4)
      SHA256_W[i2] = view.getUint32(offset, false);
    for (let i2 = 16; i2 < 64; i2++) {
      const W15 = SHA256_W[i2 - 15];
      const W2 = SHA256_W[i2 - 2];
      const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3;
      const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
      SHA256_W[i2] = s1 + SHA256_W[i2 - 7] + s0 + SHA256_W[i2 - 16] | 0;
    }
    let { A, B, C, D, E, F, G, H } = this;
    for (let i2 = 0; i2 < 64; i2++) {
      const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
      const T1 = H + sigma1 + Chi(E, F, G) + SHA256_K[i2] + SHA256_W[i2] | 0;
      const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
      const T2 = sigma0 + Maj(A, B, C) | 0;
      H = G;
      G = F;
      F = E;
      E = D + T1 | 0;
      D = C;
      C = B;
      B = A;
      A = T1 + T2 | 0;
    }
    A = A + this.A | 0;
    B = B + this.B | 0;
    C = C + this.C | 0;
    D = D + this.D | 0;
    E = E + this.E | 0;
    F = F + this.F | 0;
    G = G + this.G | 0;
    H = H + this.H | 0;
    this.set(A, B, C, D, E, F, G, H);
  }
  roundClean() {
    clean(SHA256_W);
  }
  destroy() {
    this.set(0, 0, 0, 0, 0, 0, 0, 0);
    clean(this.buffer);
  }
};
var _SHA256 = class extends SHA2_32B {
  // We cannot use array here since array allows indexing by variable
  // which means optimizer/compiler cannot use registers.
  A = SHA256_IV[0] | 0;
  B = SHA256_IV[1] | 0;
  C = SHA256_IV[2] | 0;
  D = SHA256_IV[3] | 0;
  E = SHA256_IV[4] | 0;
  F = SHA256_IV[5] | 0;
  G = SHA256_IV[6] | 0;
  H = SHA256_IV[7] | 0;
  constructor() {
    super(32);
  }
};
var sha256 = /* @__PURE__ */ createHasher(
  () => new _SHA256(),
  /* @__PURE__ */ oidNist(1)
);

// ../../boyband-340/src/node_modules/@noble/curves/utils.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var _0n = /* @__PURE__ */ BigInt(0);
var _1n = /* @__PURE__ */ BigInt(1);
function abool(value, title = "") {
  if (typeof value !== "boolean") {
    const prefix = title && `"${title}" `;
    throw new Error(prefix + "expected boolean, got type=" + typeof value);
  }
  return value;
}
function abignumber(n) {
  if (typeof n === "bigint") {
    if (!isPosBig(n))
      throw new Error("positive bigint expected, got " + n);
  } else
    anumber(n);
  return n;
}
function hexToNumber(hex) {
  if (typeof hex !== "string")
    throw new Error("hex string expected, got " + typeof hex);
  return hex === "" ? _0n : BigInt("0x" + hex);
}
function bytesToNumberBE(bytes) {
  return hexToNumber(bytesToHex(bytes));
}
function bytesToNumberLE(bytes) {
  return hexToNumber(bytesToHex(copyBytes(abytes(bytes)).reverse()));
}
function numberToBytesBE(n, len) {
  anumber(len);
  n = abignumber(n);
  const res = hexToBytes(n.toString(16).padStart(len * 2, "0"));
  if (res.length !== len)
    throw new Error("number too large");
  return res;
}
function numberToBytesLE(n, len) {
  return numberToBytesBE(n, len).reverse();
}
function copyBytes(bytes) {
  return Uint8Array.from(bytes);
}
function asciiToBytes(ascii) {
  return Uint8Array.from(ascii, (c, i2) => {
    const charCode = c.charCodeAt(0);
    if (c.length !== 1 || charCode > 127) {
      throw new Error(`string contains non-ASCII character "${ascii[i2]}" with code ${charCode} at position ${i2}`);
    }
    return charCode;
  });
}
var isPosBig = (n) => typeof n === "bigint" && _0n <= n;
function bitLen(n) {
  let len;
  for (len = 0; n > _0n; n >>= _1n, len += 1)
    ;
  return len;
}
var bitMask = (n) => (_1n << BigInt(n)) - _1n;
function validateObject(object, fields = {}, optFields = {}) {
  if (!object || typeof object !== "object")
    throw new Error("expected valid options object");
  function checkField(fieldName, expectedType, isOpt) {
    const val = object[fieldName];
    if (isOpt && val === void 0)
      return;
    const current = typeof val;
    if (current !== expectedType || val === null)
      throw new Error(`param "${fieldName}" is invalid: expected ${expectedType}, got ${current}`);
  }
  const iter = (f, isOpt) => Object.entries(f).forEach(([k, v]) => checkField(k, v, isOpt));
  iter(fields, false);
  iter(optFields, true);
}
function memoized(fn) {
  const map = /* @__PURE__ */ new WeakMap();
  return (arg, ...args) => {
    const val = map.get(arg);
    if (val !== void 0)
      return val;
    const computed = fn(arg, ...args);
    map.set(arg, computed);
    return computed;
  };
}

// ../../boyband-340/src/node_modules/@noble/curves/abstract/modular.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var _0n2 = /* @__PURE__ */ BigInt(0);
var _1n2 = /* @__PURE__ */ BigInt(1);
var _2n = /* @__PURE__ */ BigInt(2);
var _3n = /* @__PURE__ */ BigInt(3);
var _4n = /* @__PURE__ */ BigInt(4);
var _5n = /* @__PURE__ */ BigInt(5);
var _7n = /* @__PURE__ */ BigInt(7);
var _8n = /* @__PURE__ */ BigInt(8);
var _9n = /* @__PURE__ */ BigInt(9);
var _16n = /* @__PURE__ */ BigInt(16);
function mod(a, b) {
  const result = a % b;
  return result >= _0n2 ? result : b + result;
}
function pow2(x, power, modulo) {
  let res = x;
  while (power-- > _0n2) {
    res *= res;
    res %= modulo;
  }
  return res;
}
function invert(number, modulo) {
  if (number === _0n2)
    throw new Error("invert: expected non-zero number");
  if (modulo <= _0n2)
    throw new Error("invert: expected positive modulus, got " + modulo);
  let a = mod(number, modulo);
  let b = modulo;
  let x = _0n2, y = _1n2, u = _1n2, v = _0n2;
  while (a !== _0n2) {
    const q = b / a;
    const r = b % a;
    const m = x - u * q;
    const n = y - v * q;
    b = a, a = r, x = u, y = v, u = m, v = n;
  }
  const gcd = b;
  if (gcd !== _1n2)
    throw new Error("invert: does not exist");
  return mod(x, modulo);
}
function assertIsSquare(Fp, root, n) {
  if (!Fp.eql(Fp.sqr(root), n))
    throw new Error("Cannot find square root");
}
function sqrt3mod4(Fp, n) {
  const p1div4 = (Fp.ORDER + _1n2) / _4n;
  const root = Fp.pow(n, p1div4);
  assertIsSquare(Fp, root, n);
  return root;
}
function sqrt5mod8(Fp, n) {
  const p5div8 = (Fp.ORDER - _5n) / _8n;
  const n2 = Fp.mul(n, _2n);
  const v = Fp.pow(n2, p5div8);
  const nv = Fp.mul(n, v);
  const i2 = Fp.mul(Fp.mul(nv, _2n), v);
  const root = Fp.mul(nv, Fp.sub(i2, Fp.ONE));
  assertIsSquare(Fp, root, n);
  return root;
}
function sqrt9mod16(P) {
  const Fp_ = Field(P);
  const tn = tonelliShanks(P);
  const c1 = tn(Fp_, Fp_.neg(Fp_.ONE));
  const c2 = tn(Fp_, c1);
  const c3 = tn(Fp_, Fp_.neg(c1));
  const c4 = (P + _7n) / _16n;
  return (Fp, n) => {
    let tv1 = Fp.pow(n, c4);
    let tv2 = Fp.mul(tv1, c1);
    const tv3 = Fp.mul(tv1, c2);
    const tv4 = Fp.mul(tv1, c3);
    const e1 = Fp.eql(Fp.sqr(tv2), n);
    const e2 = Fp.eql(Fp.sqr(tv3), n);
    tv1 = Fp.cmov(tv1, tv2, e1);
    tv2 = Fp.cmov(tv4, tv3, e2);
    const e3 = Fp.eql(Fp.sqr(tv2), n);
    const root = Fp.cmov(tv1, tv2, e3);
    assertIsSquare(Fp, root, n);
    return root;
  };
}
function tonelliShanks(P) {
  if (P < _3n)
    throw new Error("sqrt is not defined for small field");
  let Q = P - _1n2;
  let S = 0;
  while (Q % _2n === _0n2) {
    Q /= _2n;
    S++;
  }
  let Z = _2n;
  const _Fp = Field(P);
  while (FpLegendre(_Fp, Z) === 1) {
    if (Z++ > 1e3)
      throw new Error("Cannot find square root: probably non-prime P");
  }
  if (S === 1)
    return sqrt3mod4;
  let cc = _Fp.pow(Z, Q);
  const Q1div2 = (Q + _1n2) / _2n;
  return function tonelliSlow(Fp, n) {
    if (Fp.is0(n))
      return n;
    if (FpLegendre(Fp, n) !== 1)
      throw new Error("Cannot find square root");
    let M = S;
    let c = Fp.mul(Fp.ONE, cc);
    let t = Fp.pow(n, Q);
    let R = Fp.pow(n, Q1div2);
    while (!Fp.eql(t, Fp.ONE)) {
      if (Fp.is0(t))
        return Fp.ZERO;
      let i2 = 1;
      let t_tmp = Fp.sqr(t);
      while (!Fp.eql(t_tmp, Fp.ONE)) {
        i2++;
        t_tmp = Fp.sqr(t_tmp);
        if (i2 === M)
          throw new Error("Cannot find square root");
      }
      const exponent = _1n2 << BigInt(M - i2 - 1);
      const b = Fp.pow(c, exponent);
      M = i2;
      c = Fp.sqr(b);
      t = Fp.mul(t, c);
      R = Fp.mul(R, b);
    }
    return R;
  };
}
function FpSqrt(P) {
  if (P % _4n === _3n)
    return sqrt3mod4;
  if (P % _8n === _5n)
    return sqrt5mod8;
  if (P % _16n === _9n)
    return sqrt9mod16(P);
  return tonelliShanks(P);
}
var FIELD_FIELDS = [
  "create",
  "isValid",
  "is0",
  "neg",
  "inv",
  "sqrt",
  "sqr",
  "eql",
  "add",
  "sub",
  "mul",
  "pow",
  "div",
  "addN",
  "subN",
  "mulN",
  "sqrN"
];
function validateField(field) {
  const initial = {
    ORDER: "bigint",
    BYTES: "number",
    BITS: "number"
  };
  const opts = FIELD_FIELDS.reduce((map, val) => {
    map[val] = "function";
    return map;
  }, initial);
  validateObject(field, opts);
  return field;
}
function FpPow(Fp, num2, power) {
  if (power < _0n2)
    throw new Error("invalid exponent, negatives unsupported");
  if (power === _0n2)
    return Fp.ONE;
  if (power === _1n2)
    return num2;
  let p = Fp.ONE;
  let d = num2;
  while (power > _0n2) {
    if (power & _1n2)
      p = Fp.mul(p, d);
    d = Fp.sqr(d);
    power >>= _1n2;
  }
  return p;
}
function FpInvertBatch(Fp, nums, passZero = false) {
  const inverted = new Array(nums.length).fill(passZero ? Fp.ZERO : void 0);
  const multipliedAcc = nums.reduce((acc, num2, i2) => {
    if (Fp.is0(num2))
      return acc;
    inverted[i2] = acc;
    return Fp.mul(acc, num2);
  }, Fp.ONE);
  const invertedAcc = Fp.inv(multipliedAcc);
  nums.reduceRight((acc, num2, i2) => {
    if (Fp.is0(num2))
      return acc;
    inverted[i2] = Fp.mul(acc, inverted[i2]);
    return Fp.mul(acc, num2);
  }, invertedAcc);
  return inverted;
}
function FpLegendre(Fp, n) {
  const p1mod2 = (Fp.ORDER - _1n2) / _2n;
  const powered = Fp.pow(n, p1mod2);
  const yes = Fp.eql(powered, Fp.ONE);
  const zero = Fp.eql(powered, Fp.ZERO);
  const no = Fp.eql(powered, Fp.neg(Fp.ONE));
  if (!yes && !zero && !no)
    throw new Error("invalid Legendre symbol result");
  return yes ? 1 : zero ? 0 : -1;
}
function nLength(n, nBitLength) {
  if (nBitLength !== void 0)
    anumber(nBitLength);
  const _nBitLength = nBitLength !== void 0 ? nBitLength : n.toString(2).length;
  const nByteLength = Math.ceil(_nBitLength / 8);
  return { nBitLength: _nBitLength, nByteLength };
}
var _Field = class {
  ORDER;
  BITS;
  BYTES;
  isLE;
  ZERO = _0n2;
  ONE = _1n2;
  _lengths;
  _sqrt;
  // cached sqrt
  _mod;
  constructor(ORDER, opts = {}) {
    if (ORDER <= _0n2)
      throw new Error("invalid field: expected ORDER > 0, got " + ORDER);
    let _nbitLength = void 0;
    this.isLE = false;
    if (opts != null && typeof opts === "object") {
      if (typeof opts.BITS === "number")
        _nbitLength = opts.BITS;
      if (typeof opts.sqrt === "function")
        this.sqrt = opts.sqrt;
      if (typeof opts.isLE === "boolean")
        this.isLE = opts.isLE;
      if (opts.allowedLengths)
        this._lengths = opts.allowedLengths?.slice();
      if (typeof opts.modFromBytes === "boolean")
        this._mod = opts.modFromBytes;
    }
    const { nBitLength, nByteLength } = nLength(ORDER, _nbitLength);
    if (nByteLength > 2048)
      throw new Error("invalid field: expected ORDER of <= 2048 bytes");
    this.ORDER = ORDER;
    this.BITS = nBitLength;
    this.BYTES = nByteLength;
    this._sqrt = void 0;
    Object.preventExtensions(this);
  }
  create(num2) {
    return mod(num2, this.ORDER);
  }
  isValid(num2) {
    if (typeof num2 !== "bigint")
      throw new Error("invalid field element: expected bigint, got " + typeof num2);
    return _0n2 <= num2 && num2 < this.ORDER;
  }
  is0(num2) {
    return num2 === _0n2;
  }
  // is valid and invertible
  isValidNot0(num2) {
    return !this.is0(num2) && this.isValid(num2);
  }
  isOdd(num2) {
    return (num2 & _1n2) === _1n2;
  }
  neg(num2) {
    return mod(-num2, this.ORDER);
  }
  eql(lhs, rhs) {
    return lhs === rhs;
  }
  sqr(num2) {
    return mod(num2 * num2, this.ORDER);
  }
  add(lhs, rhs) {
    return mod(lhs + rhs, this.ORDER);
  }
  sub(lhs, rhs) {
    return mod(lhs - rhs, this.ORDER);
  }
  mul(lhs, rhs) {
    return mod(lhs * rhs, this.ORDER);
  }
  pow(num2, power) {
    return FpPow(this, num2, power);
  }
  div(lhs, rhs) {
    return mod(lhs * invert(rhs, this.ORDER), this.ORDER);
  }
  // Same as above, but doesn't normalize
  sqrN(num2) {
    return num2 * num2;
  }
  addN(lhs, rhs) {
    return lhs + rhs;
  }
  subN(lhs, rhs) {
    return lhs - rhs;
  }
  mulN(lhs, rhs) {
    return lhs * rhs;
  }
  inv(num2) {
    return invert(num2, this.ORDER);
  }
  sqrt(num2) {
    if (!this._sqrt)
      this._sqrt = FpSqrt(this.ORDER);
    return this._sqrt(this, num2);
  }
  toBytes(num2) {
    return this.isLE ? numberToBytesLE(num2, this.BYTES) : numberToBytesBE(num2, this.BYTES);
  }
  fromBytes(bytes, skipValidation = false) {
    abytes(bytes);
    const { _lengths: allowedLengths, BYTES, isLE, ORDER, _mod: modFromBytes } = this;
    if (allowedLengths) {
      if (!allowedLengths.includes(bytes.length) || bytes.length > BYTES) {
        throw new Error("Field.fromBytes: expected " + allowedLengths + " bytes, got " + bytes.length);
      }
      const padded = new Uint8Array(BYTES);
      padded.set(bytes, isLE ? 0 : padded.length - bytes.length);
      bytes = padded;
    }
    if (bytes.length !== BYTES)
      throw new Error("Field.fromBytes: expected " + BYTES + " bytes, got " + bytes.length);
    let scalar = isLE ? bytesToNumberLE(bytes) : bytesToNumberBE(bytes);
    if (modFromBytes)
      scalar = mod(scalar, ORDER);
    if (!skipValidation) {
      if (!this.isValid(scalar))
        throw new Error("invalid field element: outside of range 0..ORDER");
    }
    return scalar;
  }
  // TODO: we don't need it here, move out to separate fn
  invertBatch(lst) {
    return FpInvertBatch(this, lst);
  }
  // We can't move this out because Fp6, Fp12 implement it
  // and it's unclear what to return in there.
  cmov(a, b, condition) {
    return condition ? b : a;
  }
};
function Field(ORDER, opts = {}) {
  return new _Field(ORDER, opts);
}
function getFieldBytesLength(fieldOrder) {
  if (typeof fieldOrder !== "bigint")
    throw new Error("field order must be bigint");
  const bitLength = fieldOrder.toString(2).length;
  return Math.ceil(bitLength / 8);
}
function getMinHashLength(fieldOrder) {
  const length = getFieldBytesLength(fieldOrder);
  return length + Math.ceil(length / 2);
}
function mapHashToField(key, fieldOrder, isLE = false) {
  abytes(key);
  const len = key.length;
  const fieldLen = getFieldBytesLength(fieldOrder);
  const minLen = getMinHashLength(fieldOrder);
  if (len < 16 || len < minLen || len > 1024)
    throw new Error("expected " + minLen + "-1024 bytes of input, got " + len);
  const num2 = isLE ? bytesToNumberLE(key) : bytesToNumberBE(key);
  const reduced = mod(num2, fieldOrder - _1n2) + _1n2;
  return isLE ? numberToBytesLE(reduced, fieldLen) : numberToBytesBE(reduced, fieldLen);
}

// ../../boyband-340/src/node_modules/@noble/curves/abstract/curve.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var _0n3 = /* @__PURE__ */ BigInt(0);
var _1n3 = /* @__PURE__ */ BigInt(1);
function negateCt(condition, item) {
  const neg = item.negate();
  return condition ? neg : item;
}
function normalizeZ(c, points) {
  const invertedZs = FpInvertBatch(c.Fp, points.map((p) => p.Z));
  return points.map((p, i2) => c.fromAffine(p.toAffine(invertedZs[i2])));
}
function validateW(W, bits) {
  if (!Number.isSafeInteger(W) || W <= 0 || W > bits)
    throw new Error("invalid window size, expected [1.." + bits + "], got W=" + W);
}
function calcWOpts(W, scalarBits) {
  validateW(W, scalarBits);
  const windows = Math.ceil(scalarBits / W) + 1;
  const windowSize = 2 ** (W - 1);
  const maxNumber = 2 ** W;
  const mask = bitMask(W);
  const shiftBy = BigInt(W);
  return { windows, windowSize, mask, maxNumber, shiftBy };
}
function calcOffsets(n, window, wOpts) {
  const { windowSize, mask, maxNumber, shiftBy } = wOpts;
  let wbits = Number(n & mask);
  let nextN = n >> shiftBy;
  if (wbits > windowSize) {
    wbits -= maxNumber;
    nextN += _1n3;
  }
  const offsetStart = window * windowSize;
  const offset = offsetStart + Math.abs(wbits) - 1;
  const isZero = wbits === 0;
  const isNeg = wbits < 0;
  const isNegF = window % 2 !== 0;
  const offsetF = offsetStart;
  return { nextN, offset, isZero, isNeg, isNegF, offsetF };
}
var pointPrecomputes = /* @__PURE__ */ new WeakMap();
var pointWindowSizes = /* @__PURE__ */ new WeakMap();
function getW(P) {
  return pointWindowSizes.get(P) || 1;
}
function assert0(n) {
  if (n !== _0n3)
    throw new Error("invalid wNAF");
}
var wNAF = class {
  BASE;
  ZERO;
  Fn;
  bits;
  // Parametrized with a given Point class (not individual point)
  constructor(Point, bits) {
    this.BASE = Point.BASE;
    this.ZERO = Point.ZERO;
    this.Fn = Point.Fn;
    this.bits = bits;
  }
  // non-const time multiplication ladder
  _unsafeLadder(elm, n, p = this.ZERO) {
    let d = elm;
    while (n > _0n3) {
      if (n & _1n3)
        p = p.add(d);
      d = d.double();
      n >>= _1n3;
    }
    return p;
  }
  /**
   * Creates a wNAF precomputation window. Used for caching.
   * Default window size is set by `utils.precompute()` and is equal to 8.
   * Number of precomputed points depends on the curve size:
   * 2^(𝑊−1) * (Math.ceil(𝑛 / 𝑊) + 1), where:
   * - 𝑊 is the window size
   * - 𝑛 is the bitlength of the curve order.
   * For a 256-bit curve and window size 8, the number of precomputed points is 128 * 33 = 4224.
   * @param point Point instance
   * @param W window size
   * @returns precomputed point tables flattened to a single array
   */
  precomputeWindow(point, W) {
    const { windows, windowSize } = calcWOpts(W, this.bits);
    const points = [];
    let p = point;
    let base = p;
    for (let window = 0; window < windows; window++) {
      base = p;
      points.push(base);
      for (let i2 = 1; i2 < windowSize; i2++) {
        base = base.add(p);
        points.push(base);
      }
      p = base.double();
    }
    return points;
  }
  /**
   * Implements ec multiplication using precomputed tables and w-ary non-adjacent form.
   * More compact implementation:
   * https://github.com/paulmillr/noble-secp256k1/blob/47cb1669b6e506ad66b35fe7d76132ae97465da2/index.ts#L502-L541
   * @returns real and fake (for const-time) points
   */
  wNAF(W, precomputes, n) {
    if (!this.Fn.isValid(n))
      throw new Error("invalid scalar");
    let p = this.ZERO;
    let f = this.BASE;
    const wo = calcWOpts(W, this.bits);
    for (let window = 0; window < wo.windows; window++) {
      const { nextN, offset, isZero, isNeg, isNegF, offsetF } = calcOffsets(n, window, wo);
      n = nextN;
      if (isZero) {
        f = f.add(negateCt(isNegF, precomputes[offsetF]));
      } else {
        p = p.add(negateCt(isNeg, precomputes[offset]));
      }
    }
    assert0(n);
    return { p, f };
  }
  /**
   * Implements ec unsafe (non const-time) multiplication using precomputed tables and w-ary non-adjacent form.
   * @param acc accumulator point to add result of multiplication
   * @returns point
   */
  wNAFUnsafe(W, precomputes, n, acc = this.ZERO) {
    const wo = calcWOpts(W, this.bits);
    for (let window = 0; window < wo.windows; window++) {
      if (n === _0n3)
        break;
      const { nextN, offset, isZero, isNeg } = calcOffsets(n, window, wo);
      n = nextN;
      if (isZero) {
        continue;
      } else {
        const item = precomputes[offset];
        acc = acc.add(isNeg ? item.negate() : item);
      }
    }
    assert0(n);
    return acc;
  }
  getPrecomputes(W, point, transform) {
    let comp = pointPrecomputes.get(point);
    if (!comp) {
      comp = this.precomputeWindow(point, W);
      if (W !== 1) {
        if (typeof transform === "function")
          comp = transform(comp);
        pointPrecomputes.set(point, comp);
      }
    }
    return comp;
  }
  cached(point, scalar, transform) {
    const W = getW(point);
    return this.wNAF(W, this.getPrecomputes(W, point, transform), scalar);
  }
  unsafe(point, scalar, transform, prev) {
    const W = getW(point);
    if (W === 1)
      return this._unsafeLadder(point, scalar, prev);
    return this.wNAFUnsafe(W, this.getPrecomputes(W, point, transform), scalar, prev);
  }
  // We calculate precomputes for elliptic curve point multiplication
  // using windowed method. This specifies window size and
  // stores precomputed values. Usually only base point would be precomputed.
  createCache(P, W) {
    validateW(W, this.bits);
    pointWindowSizes.set(P, W);
    pointPrecomputes.delete(P);
  }
  hasCache(elm) {
    return getW(elm) !== 1;
  }
};
function mulEndoUnsafe(Point, point, k1, k2) {
  let acc = point;
  let p1 = Point.ZERO;
  let p2 = Point.ZERO;
  while (k1 > _0n3 || k2 > _0n3) {
    if (k1 & _1n3)
      p1 = p1.add(acc);
    if (k2 & _1n3)
      p2 = p2.add(acc);
    acc = acc.double();
    k1 >>= _1n3;
    k2 >>= _1n3;
  }
  return { p1, p2 };
}
function createField(order, field, isLE) {
  if (field) {
    if (field.ORDER !== order)
      throw new Error("Field.ORDER must match order: Fp == p, Fn == n");
    validateField(field);
    return field;
  } else {
    return Field(order, { isLE });
  }
}
function createCurveFields(type, CURVE, curveOpts = {}, FpFnLE) {
  if (FpFnLE === void 0)
    FpFnLE = type === "edwards";
  if (!CURVE || typeof CURVE !== "object")
    throw new Error(`expected valid ${type} CURVE object`);
  for (const p of ["p", "n", "h"]) {
    const val = CURVE[p];
    if (!(typeof val === "bigint" && val > _0n3))
      throw new Error(`CURVE.${p} must be positive bigint`);
  }
  const Fp = createField(CURVE.p, curveOpts.Fp, FpFnLE);
  const Fn = createField(CURVE.n, curveOpts.Fn, FpFnLE);
  const _b = type === "weierstrass" ? "b" : "d";
  const params = ["Gx", "Gy", "a", _b];
  for (const p of params) {
    if (!Fp.isValid(CURVE[p]))
      throw new Error(`CURVE.${p} must be valid field element of CURVE.Fp`);
  }
  CURVE = Object.freeze(Object.assign({}, CURVE));
  return { CURVE, Fp, Fn };
}
function createKeygen(randomSecretKey, getPublicKey2) {
  return function keygen(seed) {
    const secretKey = randomSecretKey(seed);
    return { secretKey, publicKey: getPublicKey2(secretKey) };
  };
}

// ../../boyband-340/src/node_modules/@noble/curves/abstract/weierstrass.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var divNearest = (num2, den) => (num2 + (num2 >= 0 ? den : -den) / _2n2) / den;
function _splitEndoScalar(k, basis, n) {
  const [[a1, b1], [a2, b2]] = basis;
  const c1 = divNearest(b2 * k, n);
  const c2 = divNearest(-b1 * k, n);
  let k1 = k - c1 * a1 - c2 * a2;
  let k2 = -c1 * b1 - c2 * b2;
  const k1neg = k1 < _0n4;
  const k2neg = k2 < _0n4;
  if (k1neg)
    k1 = -k1;
  if (k2neg)
    k2 = -k2;
  const MAX_NUM = bitMask(Math.ceil(bitLen(n) / 2)) + _1n4;
  if (k1 < _0n4 || k1 >= MAX_NUM || k2 < _0n4 || k2 >= MAX_NUM) {
    throw new Error("splitScalar (endomorphism): failed, k=" + k);
  }
  return { k1neg, k1, k2neg, k2 };
}
var _0n4 = BigInt(0);
var _1n4 = BigInt(1);
var _2n2 = BigInt(2);
var _3n2 = BigInt(3);
var _4n2 = BigInt(4);
function weierstrass(params, extraOpts = {}) {
  const validated = createCurveFields("weierstrass", params, extraOpts);
  const { Fp, Fn } = validated;
  let CURVE = validated.CURVE;
  const { h: cofactor, n: CURVE_ORDER } = CURVE;
  validateObject(extraOpts, {}, {
    allowInfinityPoint: "boolean",
    clearCofactor: "function",
    isTorsionFree: "function",
    fromBytes: "function",
    toBytes: "function",
    endo: "object"
  });
  const { endo } = extraOpts;
  if (endo) {
    if (!Fp.is0(CURVE.a) || typeof endo.beta !== "bigint" || !Array.isArray(endo.basises)) {
      throw new Error('invalid endo: expected "beta": bigint and "basises": array');
    }
  }
  const lengths = getWLengths(Fp, Fn);
  function assertCompressionIsSupported() {
    if (!Fp.isOdd)
      throw new Error("compression is not supported: Field does not have .isOdd()");
  }
  function pointToBytes2(_c, point, isCompressed) {
    const { x, y } = point.toAffine();
    const bx = Fp.toBytes(x);
    abool(isCompressed, "isCompressed");
    if (isCompressed) {
      assertCompressionIsSupported();
      const hasEvenY = !Fp.isOdd(y);
      return concatBytes(pprefix(hasEvenY), bx);
    } else {
      return concatBytes(Uint8Array.of(4), bx, Fp.toBytes(y));
    }
  }
  function pointFromBytes(bytes) {
    abytes(bytes, void 0, "Point");
    const { publicKey: comp, publicKeyUncompressed: uncomp } = lengths;
    const length = bytes.length;
    const head = bytes[0];
    const tail = bytes.subarray(1);
    if (length === comp && (head === 2 || head === 3)) {
      const x = Fp.fromBytes(tail);
      if (!Fp.isValid(x))
        throw new Error("bad point: is not on curve, wrong x");
      const y2 = weierstrassEquation(x);
      let y;
      try {
        y = Fp.sqrt(y2);
      } catch (sqrtError) {
        const err = sqrtError instanceof Error ? ": " + sqrtError.message : "";
        throw new Error("bad point: is not on curve, sqrt error" + err);
      }
      assertCompressionIsSupported();
      const evenY = Fp.isOdd(y);
      const evenH = (head & 1) === 1;
      if (evenH !== evenY)
        y = Fp.neg(y);
      return { x, y };
    } else if (length === uncomp && head === 4) {
      const L = Fp.BYTES;
      const x = Fp.fromBytes(tail.subarray(0, L));
      const y = Fp.fromBytes(tail.subarray(L, L * 2));
      if (!isValidXY(x, y))
        throw new Error("bad point: is not on curve");
      return { x, y };
    } else {
      throw new Error(`bad point: got length ${length}, expected compressed=${comp} or uncompressed=${uncomp}`);
    }
  }
  const encodePoint = extraOpts.toBytes || pointToBytes2;
  const decodePoint = extraOpts.fromBytes || pointFromBytes;
  function weierstrassEquation(x) {
    const x2 = Fp.sqr(x);
    const x3 = Fp.mul(x2, x);
    return Fp.add(Fp.add(x3, Fp.mul(x, CURVE.a)), CURVE.b);
  }
  function isValidXY(x, y) {
    const left = Fp.sqr(y);
    const right = weierstrassEquation(x);
    return Fp.eql(left, right);
  }
  if (!isValidXY(CURVE.Gx, CURVE.Gy))
    throw new Error("bad curve params: generator point");
  const _4a3 = Fp.mul(Fp.pow(CURVE.a, _3n2), _4n2);
  const _27b2 = Fp.mul(Fp.sqr(CURVE.b), BigInt(27));
  if (Fp.is0(Fp.add(_4a3, _27b2)))
    throw new Error("bad curve params: a or b");
  function acoord(title, n, banZero = false) {
    if (!Fp.isValid(n) || banZero && Fp.is0(n))
      throw new Error(`bad point coordinate ${title}`);
    return n;
  }
  function aprjpoint(other) {
    if (!(other instanceof Point))
      throw new Error("Weierstrass Point expected");
  }
  function splitEndoScalarN(k) {
    if (!endo || !endo.basises)
      throw new Error("no endo");
    return _splitEndoScalar(k, endo.basises, Fn.ORDER);
  }
  const toAffineMemo = memoized((p, iz) => {
    const { X, Y, Z } = p;
    if (Fp.eql(Z, Fp.ONE))
      return { x: X, y: Y };
    const is0 = p.is0();
    if (iz == null)
      iz = is0 ? Fp.ONE : Fp.inv(Z);
    const x = Fp.mul(X, iz);
    const y = Fp.mul(Y, iz);
    const zz = Fp.mul(Z, iz);
    if (is0)
      return { x: Fp.ZERO, y: Fp.ZERO };
    if (!Fp.eql(zz, Fp.ONE))
      throw new Error("invZ was invalid");
    return { x, y };
  });
  const assertValidMemo = memoized((p) => {
    if (p.is0()) {
      if (extraOpts.allowInfinityPoint && !Fp.is0(p.Y))
        return;
      throw new Error("bad point: ZERO");
    }
    const { x, y } = p.toAffine();
    if (!Fp.isValid(x) || !Fp.isValid(y))
      throw new Error("bad point: x or y not field elements");
    if (!isValidXY(x, y))
      throw new Error("bad point: equation left != right");
    if (!p.isTorsionFree())
      throw new Error("bad point: not in prime-order subgroup");
    return true;
  });
  function finishEndo(endoBeta, k1p, k2p, k1neg, k2neg) {
    k2p = new Point(Fp.mul(k2p.X, endoBeta), k2p.Y, k2p.Z);
    k1p = negateCt(k1neg, k1p);
    k2p = negateCt(k2neg, k2p);
    return k1p.add(k2p);
  }
  class Point {
    // base / generator point
    static BASE = new Point(CURVE.Gx, CURVE.Gy, Fp.ONE);
    // zero / infinity / identity point
    static ZERO = new Point(Fp.ZERO, Fp.ONE, Fp.ZERO);
    // 0, 1, 0
    // math field
    static Fp = Fp;
    // scalar field
    static Fn = Fn;
    X;
    Y;
    Z;
    /** Does NOT validate if the point is valid. Use `.assertValidity()`. */
    constructor(X, Y, Z) {
      this.X = acoord("x", X);
      this.Y = acoord("y", Y, true);
      this.Z = acoord("z", Z);
      Object.freeze(this);
    }
    static CURVE() {
      return CURVE;
    }
    /** Does NOT validate if the point is valid. Use `.assertValidity()`. */
    static fromAffine(p) {
      const { x, y } = p || {};
      if (!p || !Fp.isValid(x) || !Fp.isValid(y))
        throw new Error("invalid affine point");
      if (p instanceof Point)
        throw new Error("projective point not allowed");
      if (Fp.is0(x) && Fp.is0(y))
        return Point.ZERO;
      return new Point(x, y, Fp.ONE);
    }
    static fromBytes(bytes) {
      const P = Point.fromAffine(decodePoint(abytes(bytes, void 0, "point")));
      P.assertValidity();
      return P;
    }
    static fromHex(hex) {
      return Point.fromBytes(hexToBytes(hex));
    }
    get x() {
      return this.toAffine().x;
    }
    get y() {
      return this.toAffine().y;
    }
    /**
     *
     * @param windowSize
     * @param isLazy true will defer table computation until the first multiplication
     * @returns
     */
    precompute(windowSize = 8, isLazy = true) {
      wnaf.createCache(this, windowSize);
      if (!isLazy)
        this.multiply(_3n2);
      return this;
    }
    // TODO: return `this`
    /** A point on curve is valid if it conforms to equation. */
    assertValidity() {
      assertValidMemo(this);
    }
    hasEvenY() {
      const { y } = this.toAffine();
      if (!Fp.isOdd)
        throw new Error("Field doesn't support isOdd");
      return !Fp.isOdd(y);
    }
    /** Compare one point to another. */
    equals(other) {
      aprjpoint(other);
      const { X: X1, Y: Y1, Z: Z1 } = this;
      const { X: X2, Y: Y2, Z: Z2 } = other;
      const U1 = Fp.eql(Fp.mul(X1, Z2), Fp.mul(X2, Z1));
      const U2 = Fp.eql(Fp.mul(Y1, Z2), Fp.mul(Y2, Z1));
      return U1 && U2;
    }
    /** Flips point to one corresponding to (x, -y) in Affine coordinates. */
    negate() {
      return new Point(this.X, Fp.neg(this.Y), this.Z);
    }
    // Renes-Costello-Batina exception-free doubling formula.
    // There is 30% faster Jacobian formula, but it is not complete.
    // https://eprint.iacr.org/2015/1060, algorithm 3
    // Cost: 8M + 3S + 3*a + 2*b3 + 15add.
    double() {
      const { a, b } = CURVE;
      const b3 = Fp.mul(b, _3n2);
      const { X: X1, Y: Y1, Z: Z1 } = this;
      let X3 = Fp.ZERO, Y3 = Fp.ZERO, Z3 = Fp.ZERO;
      let t0 = Fp.mul(X1, X1);
      let t1 = Fp.mul(Y1, Y1);
      let t2 = Fp.mul(Z1, Z1);
      let t3 = Fp.mul(X1, Y1);
      t3 = Fp.add(t3, t3);
      Z3 = Fp.mul(X1, Z1);
      Z3 = Fp.add(Z3, Z3);
      X3 = Fp.mul(a, Z3);
      Y3 = Fp.mul(b3, t2);
      Y3 = Fp.add(X3, Y3);
      X3 = Fp.sub(t1, Y3);
      Y3 = Fp.add(t1, Y3);
      Y3 = Fp.mul(X3, Y3);
      X3 = Fp.mul(t3, X3);
      Z3 = Fp.mul(b3, Z3);
      t2 = Fp.mul(a, t2);
      t3 = Fp.sub(t0, t2);
      t3 = Fp.mul(a, t3);
      t3 = Fp.add(t3, Z3);
      Z3 = Fp.add(t0, t0);
      t0 = Fp.add(Z3, t0);
      t0 = Fp.add(t0, t2);
      t0 = Fp.mul(t0, t3);
      Y3 = Fp.add(Y3, t0);
      t2 = Fp.mul(Y1, Z1);
      t2 = Fp.add(t2, t2);
      t0 = Fp.mul(t2, t3);
      X3 = Fp.sub(X3, t0);
      Z3 = Fp.mul(t2, t1);
      Z3 = Fp.add(Z3, Z3);
      Z3 = Fp.add(Z3, Z3);
      return new Point(X3, Y3, Z3);
    }
    // Renes-Costello-Batina exception-free addition formula.
    // There is 30% faster Jacobian formula, but it is not complete.
    // https://eprint.iacr.org/2015/1060, algorithm 1
    // Cost: 12M + 0S + 3*a + 3*b3 + 23add.
    add(other) {
      aprjpoint(other);
      const { X: X1, Y: Y1, Z: Z1 } = this;
      const { X: X2, Y: Y2, Z: Z2 } = other;
      let X3 = Fp.ZERO, Y3 = Fp.ZERO, Z3 = Fp.ZERO;
      const a = CURVE.a;
      const b3 = Fp.mul(CURVE.b, _3n2);
      let t0 = Fp.mul(X1, X2);
      let t1 = Fp.mul(Y1, Y2);
      let t2 = Fp.mul(Z1, Z2);
      let t3 = Fp.add(X1, Y1);
      let t4 = Fp.add(X2, Y2);
      t3 = Fp.mul(t3, t4);
      t4 = Fp.add(t0, t1);
      t3 = Fp.sub(t3, t4);
      t4 = Fp.add(X1, Z1);
      let t5 = Fp.add(X2, Z2);
      t4 = Fp.mul(t4, t5);
      t5 = Fp.add(t0, t2);
      t4 = Fp.sub(t4, t5);
      t5 = Fp.add(Y1, Z1);
      X3 = Fp.add(Y2, Z2);
      t5 = Fp.mul(t5, X3);
      X3 = Fp.add(t1, t2);
      t5 = Fp.sub(t5, X3);
      Z3 = Fp.mul(a, t4);
      X3 = Fp.mul(b3, t2);
      Z3 = Fp.add(X3, Z3);
      X3 = Fp.sub(t1, Z3);
      Z3 = Fp.add(t1, Z3);
      Y3 = Fp.mul(X3, Z3);
      t1 = Fp.add(t0, t0);
      t1 = Fp.add(t1, t0);
      t2 = Fp.mul(a, t2);
      t4 = Fp.mul(b3, t4);
      t1 = Fp.add(t1, t2);
      t2 = Fp.sub(t0, t2);
      t2 = Fp.mul(a, t2);
      t4 = Fp.add(t4, t2);
      t0 = Fp.mul(t1, t4);
      Y3 = Fp.add(Y3, t0);
      t0 = Fp.mul(t5, t4);
      X3 = Fp.mul(t3, X3);
      X3 = Fp.sub(X3, t0);
      t0 = Fp.mul(t3, t1);
      Z3 = Fp.mul(t5, Z3);
      Z3 = Fp.add(Z3, t0);
      return new Point(X3, Y3, Z3);
    }
    subtract(other) {
      return this.add(other.negate());
    }
    is0() {
      return this.equals(Point.ZERO);
    }
    /**
     * Constant time multiplication.
     * Uses wNAF method. Windowed method may be 10% faster,
     * but takes 2x longer to generate and consumes 2x memory.
     * Uses precomputes when available.
     * Uses endomorphism for Koblitz curves.
     * @param scalar by which the point would be multiplied
     * @returns New point
     */
    multiply(scalar) {
      const { endo: endo2 } = extraOpts;
      if (!Fn.isValidNot0(scalar))
        throw new Error("invalid scalar: out of range");
      let point, fake;
      const mul = (n) => wnaf.cached(this, n, (p) => normalizeZ(Point, p));
      if (endo2) {
        const { k1neg, k1, k2neg, k2 } = splitEndoScalarN(scalar);
        const { p: k1p, f: k1f } = mul(k1);
        const { p: k2p, f: k2f } = mul(k2);
        fake = k1f.add(k2f);
        point = finishEndo(endo2.beta, k1p, k2p, k1neg, k2neg);
      } else {
        const { p, f } = mul(scalar);
        point = p;
        fake = f;
      }
      return normalizeZ(Point, [point, fake])[0];
    }
    /**
     * Non-constant-time multiplication. Uses double-and-add algorithm.
     * It's faster, but should only be used when you don't care about
     * an exposed secret key e.g. sig verification, which works over *public* keys.
     */
    multiplyUnsafe(sc) {
      const { endo: endo2 } = extraOpts;
      const p = this;
      if (!Fn.isValid(sc))
        throw new Error("invalid scalar: out of range");
      if (sc === _0n4 || p.is0())
        return Point.ZERO;
      if (sc === _1n4)
        return p;
      if (wnaf.hasCache(this))
        return this.multiply(sc);
      if (endo2) {
        const { k1neg, k1, k2neg, k2 } = splitEndoScalarN(sc);
        const { p1, p2 } = mulEndoUnsafe(Point, p, k1, k2);
        return finishEndo(endo2.beta, p1, p2, k1neg, k2neg);
      } else {
        return wnaf.unsafe(p, sc);
      }
    }
    /**
     * Converts Projective point to affine (x, y) coordinates.
     * @param invertedZ Z^-1 (inverted zero) - optional, precomputation is useful for invertBatch
     */
    toAffine(invertedZ) {
      return toAffineMemo(this, invertedZ);
    }
    /**
     * Checks whether Point is free of torsion elements (is in prime subgroup).
     * Always torsion-free for cofactor=1 curves.
     */
    isTorsionFree() {
      const { isTorsionFree } = extraOpts;
      if (cofactor === _1n4)
        return true;
      if (isTorsionFree)
        return isTorsionFree(Point, this);
      return wnaf.unsafe(this, CURVE_ORDER).is0();
    }
    clearCofactor() {
      const { clearCofactor } = extraOpts;
      if (cofactor === _1n4)
        return this;
      if (clearCofactor)
        return clearCofactor(Point, this);
      return this.multiplyUnsafe(cofactor);
    }
    isSmallOrder() {
      return this.multiplyUnsafe(cofactor).is0();
    }
    toBytes(isCompressed = true) {
      abool(isCompressed, "isCompressed");
      this.assertValidity();
      return encodePoint(Point, this, isCompressed);
    }
    toHex(isCompressed = true) {
      return bytesToHex(this.toBytes(isCompressed));
    }
    toString() {
      return `<Point ${this.is0() ? "ZERO" : this.toHex()}>`;
    }
  }
  const bits = Fn.BITS;
  const wnaf = new wNAF(Point, extraOpts.endo ? Math.ceil(bits / 2) : bits);
  Point.BASE.precompute(8);
  return Point;
}
function pprefix(hasEvenY) {
  return Uint8Array.of(hasEvenY ? 2 : 3);
}
function getWLengths(Fp, Fn) {
  return {
    secretKey: Fn.BYTES,
    publicKey: 1 + Fp.BYTES,
    publicKeyUncompressed: 1 + 2 * Fp.BYTES,
    publicKeyHasPrefix: true,
    signature: 2 * Fn.BYTES
  };
}

// ../../boyband-340/src/node_modules/@noble/curves/secp256k1.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var secp256k1_CURVE = {
  p: BigInt("0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f"),
  n: BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"),
  h: BigInt(1),
  a: BigInt(0),
  b: BigInt(7),
  Gx: BigInt("0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"),
  Gy: BigInt("0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8")
};
var secp256k1_ENDO = {
  beta: BigInt("0x7ae96a2b657c07106e64479eac3434e99cf0497512f58995c1396c28719501ee"),
  basises: [
    [BigInt("0x3086d221a7d46bcde86c90e49284eb15"), -BigInt("0xe4437ed6010e88286f547fa90abfe4c3")],
    [BigInt("0x114ca50f7a8e2f3f657c1108d9d44cfd8"), BigInt("0x3086d221a7d46bcde86c90e49284eb15")]
  ]
};
var _0n5 = /* @__PURE__ */ BigInt(0);
var _2n3 = /* @__PURE__ */ BigInt(2);
function sqrtMod(y) {
  const P = secp256k1_CURVE.p;
  const _3n3 = BigInt(3), _6n = BigInt(6), _11n = BigInt(11), _22n = BigInt(22);
  const _23n = BigInt(23), _44n = BigInt(44), _88n = BigInt(88);
  const b2 = y * y * y % P;
  const b3 = b2 * b2 * y % P;
  const b6 = pow2(b3, _3n3, P) * b3 % P;
  const b9 = pow2(b6, _3n3, P) * b3 % P;
  const b11 = pow2(b9, _2n3, P) * b2 % P;
  const b22 = pow2(b11, _11n, P) * b11 % P;
  const b44 = pow2(b22, _22n, P) * b22 % P;
  const b88 = pow2(b44, _44n, P) * b44 % P;
  const b176 = pow2(b88, _88n, P) * b88 % P;
  const b220 = pow2(b176, _44n, P) * b44 % P;
  const b223 = pow2(b220, _3n3, P) * b3 % P;
  const t1 = pow2(b223, _23n, P) * b22 % P;
  const t2 = pow2(t1, _6n, P) * b2 % P;
  const root = pow2(t2, _2n3, P);
  if (!Fpk1.eql(Fpk1.sqr(root), y))
    throw new Error("Cannot find square root");
  return root;
}
var Fpk1 = Field(secp256k1_CURVE.p, { sqrt: sqrtMod });
var Pointk1 = /* @__PURE__ */ weierstrass(secp256k1_CURVE, {
  Fp: Fpk1,
  endo: secp256k1_ENDO
});
var TAGGED_HASH_PREFIXES = {};
function taggedHash(tag, ...messages) {
  let tagP = TAGGED_HASH_PREFIXES[tag];
  if (tagP === void 0) {
    const tagH = sha256(asciiToBytes(tag));
    tagP = concatBytes(tagH, tagH);
    TAGGED_HASH_PREFIXES[tag] = tagP;
  }
  return sha256(concatBytes(tagP, ...messages));
}
var pointToBytes = (point) => point.toBytes(true).slice(1);
var hasEven = (y) => y % _2n3 === _0n5;
function schnorrGetExtPubKey(priv) {
  const { Fn, BASE } = Pointk1;
  const d_ = Fn.fromBytes(priv);
  const p = BASE.multiply(d_);
  const scalar = hasEven(p.y) ? d_ : Fn.neg(d_);
  return { scalar, bytes: pointToBytes(p) };
}
function lift_x(x) {
  const Fp = Fpk1;
  if (!Fp.isValidNot0(x))
    throw new Error("invalid x: Fail if x \u2265 p");
  const xx = Fp.create(x * x);
  const c = Fp.create(xx * x + BigInt(7));
  let y = Fp.sqrt(c);
  if (!hasEven(y))
    y = Fp.neg(y);
  const p = Pointk1.fromAffine({ x, y });
  p.assertValidity();
  return p;
}
var num = bytesToNumberBE;
function challenge(...args) {
  return Pointk1.Fn.create(num(taggedHash("BIP0340/challenge", ...args)));
}
function schnorrGetPublicKey(secretKey) {
  return schnorrGetExtPubKey(secretKey).bytes;
}
function schnorrSign(message, secretKey, auxRand = randomBytes5(32)) {
  const { Fn } = Pointk1;
  const m = abytes(message, void 0, "message");
  const { bytes: px, scalar: d } = schnorrGetExtPubKey(secretKey);
  const a = abytes(auxRand, 32, "auxRand");
  const t = Fn.toBytes(d ^ num(taggedHash("BIP0340/aux", a)));
  const rand = taggedHash("BIP0340/nonce", t, px, m);
  const { bytes: rx, scalar: k } = schnorrGetExtPubKey(rand);
  const e = challenge(rx, px, m);
  const sig = new Uint8Array(64);
  sig.set(rx, 0);
  sig.set(Fn.toBytes(Fn.create(k + e * d)), 32);
  if (!schnorrVerify(sig, m, px))
    throw new Error("sign: Invalid signature produced");
  return sig;
}
function schnorrVerify(signature, message, publicKey) {
  const { Fp, Fn, BASE } = Pointk1;
  const sig = abytes(signature, 64, "signature");
  const m = abytes(message, void 0, "message");
  const pub = abytes(publicKey, 32, "publicKey");
  try {
    const P = lift_x(num(pub));
    const r = num(sig.subarray(0, 32));
    if (!Fp.isValidNot0(r))
      return false;
    const s = num(sig.subarray(32, 64));
    if (!Fn.isValidNot0(s))
      return false;
    const e = challenge(Fn.toBytes(r), pointToBytes(P), m);
    const R = BASE.multiplyUnsafe(s).add(P.multiplyUnsafe(Fn.neg(e)));
    const { x, y } = R.toAffine();
    if (R.is0() || !hasEven(y) || x !== r)
      return false;
    return true;
  } catch (error) {
    return false;
  }
}
var schnorr = /* @__PURE__ */ (() => {
  const size = 32;
  const seedLength = 48;
  const randomSecretKey = (seed = randomBytes5(seedLength)) => {
    return mapHashToField(seed, secp256k1_CURVE.n);
  };
  return {
    keygen: createKeygen(randomSecretKey, schnorrGetPublicKey),
    getPublicKey: schnorrGetPublicKey,
    sign: schnorrSign,
    verify: schnorrVerify,
    Point: Pointk1,
    utils: {
      randomSecretKey,
      taggedHash,
      lift_x,
      pointToBytes
    },
    lengths: {
      secretKey: size,
      publicKey: size,
      publicKeyHasPrefix: false,
      signature: size * 2,
      seed: seedLength
    }
  };
})();

// ../../boyband-340/src/node_modules/nostr-tools/lib/esm/pure.js
var utf8Decoder = new TextDecoder("utf-8");
var utf8Encoder = new TextEncoder();
function isHex32(input) {
  if (input.length !== 64)
    return false;
  for (let i2 = 0; i2 < 64; i2++) {
    let cc = input.charCodeAt(i2);
    if (isNaN(cc) || cc < 48 || cc > 102 || cc > 57 && cc < 97) {
      return false;
    }
  }
  return true;
}
var verifiedSymbol = Symbol("verified");
var isRecord = (obj) => obj instanceof Object;
function validateEvent(event) {
  if (!isRecord(event))
    return false;
  if (typeof event.kind !== "number")
    return false;
  if (typeof event.content !== "string")
    return false;
  if (typeof event.created_at !== "number")
    return false;
  if (typeof event.pubkey !== "string")
    return false;
  if (!isHex32(event.pubkey))
    return false;
  if (!Array.isArray(event.tags))
    return false;
  for (let i2 = 0; i2 < event.tags.length; i2++) {
    let tag = event.tags[i2];
    if (!Array.isArray(tag))
      return false;
    for (let j = 0; j < tag.length; j++) {
      if (typeof tag[j] !== "string")
        return false;
    }
  }
  return true;
}
var JS = class {
  generateSecretKey() {
    return schnorr.utils.randomSecretKey();
  }
  getPublicKey(secretKey) {
    return bytesToHex(schnorr.getPublicKey(secretKey));
  }
  finalizeEvent(t, secretKey) {
    const event = t;
    event.pubkey = bytesToHex(schnorr.getPublicKey(secretKey));
    event.id = getEventHash(event);
    event.sig = bytesToHex(schnorr.sign(hexToBytes(getEventHash(event)), secretKey));
    event[verifiedSymbol] = true;
    return event;
  }
  verifyEvent(event) {
    if (typeof event[verifiedSymbol] === "boolean")
      return event[verifiedSymbol];
    try {
      const hash = getEventHash(event);
      if (hash !== event.id) {
        event[verifiedSymbol] = false;
        return false;
      }
      const valid = schnorr.verify(hexToBytes(event.sig), hexToBytes(hash), hexToBytes(event.pubkey));
      event[verifiedSymbol] = valid;
      return valid;
    } catch (err) {
      event[verifiedSymbol] = false;
      return false;
    }
  }
};
function serializeEvent(evt) {
  if (!validateEvent(evt))
    throw new Error("can't serialize event with wrong or missing properties");
  return JSON.stringify([0, evt.pubkey, evt.created_at, evt.kind, evt.tags, evt.content]);
}
function getEventHash(event) {
  let eventHash = sha256(utf8Encoder.encode(serializeEvent(event)));
  return bytesToHex(eventHash);
}
var i = new JS();
var generateSecretKey = i.generateSecretKey;
var getPublicKey = i.getPublicKey;
var finalizeEvent = i.finalizeEvent;
var verifyEvent = i.verifyEvent;

// server/push-core.mjs
var AUTH_KIND = 27235;
var HEX64 = /^[0-9a-f]{64}$/;
var MAX_SKEW_SECONDS = 120;
var MAX_SUBS_PER_KEY = 5;
var MAX_KEYS = 20;
var PRESENCE_MS = 3e4;
var TYPES2 = /* @__PURE__ */ new Set(["message", "video", "call"]);
var THROTTLE_MS = { message: 3e3, video: 1e4, call: 1e4 };
function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}
var AuthError = class extends Error {
};
function verifyAuth(header, { path, body, nowSeconds = Math.floor(Date.now() / 1e3), replay }) {
  if (typeof header !== "string" || !header.startsWith("Nostr ")) throw new AuthError("missing signature");
  let event;
  try {
    event = JSON.parse(Buffer.from(header.slice(6).trim(), "base64").toString("utf8"));
  } catch {
    throw new AuthError("unreadable signature");
  }
  if (!event || event.kind !== AUTH_KIND || !HEX64.test(event.pubkey || "")) throw new AuthError("wrong signature kind");
  const tag = (name) => Array.isArray(event.tags) ? event.tags.find((item) => Array.isArray(item) && item[0] === name)?.[1] : void 0;
  if (tag("u") !== path) throw new AuthError("signature is for another path");
  if (tag("method") !== "POST") throw new AuthError("signature is for another method");
  if (tag("payload") !== sha256Hex(body)) throw new AuthError("signature does not match the body");
  if (!Number.isInteger(event.created_at) || Math.abs(event.created_at - nowSeconds) > MAX_SKEW_SECONDS) {
    throw new AuthError("signature is too old or the phone clock is off");
  }
  let valid = false;
  try {
    valid = verifyEvent({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig
    });
  } catch {
    valid = false;
  }
  if (!valid) throw new AuthError("bad signature");
  if (replay) {
    if (replay.has(event.id)) throw new AuthError("signature already used");
    replay.set(event.id, nowSeconds);
    for (const [id, at] of replay) {
      if (at < nowSeconds - MAX_SKEW_SECONDS * 2) replay.delete(id);
      else break;
    }
  }
  return event.pubkey;
}
function cleanSubscription(value, testHosts) {
  if (!value || typeof value !== "object") return null;
  const endpoint = value.endpoint;
  const p256dh = value.keys?.p256dh;
  const auth = value.keys?.auth;
  if (typeof endpoint !== "string" || endpoint.length > 1e3 || !endpointAllowed(endpoint, testHosts)) return null;
  if (typeof p256dh !== "string" || !/^[A-Za-z0-9_-]{80,100}={0,2}$/.test(p256dh)) return null;
  if (typeof auth !== "string" || !/^[A-Za-z0-9_-]{16,32}={0,2}$/.test(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}
function emptyState() {
  return { v: 1, subs: {} };
}
function addSubscription(state, recipient, subscription, allow, now = Date.now()) {
  const senders = [...new Set((allow || []).filter((key) => HEX64.test(key) && key !== recipient))].slice(0, 8);
  if (!senders.length) return { ok: false, error: "add your friend first" };
  if (!state.subs[recipient] && Object.keys(state.subs).length >= MAX_KEYS) return { ok: false, error: "too many people" };
  const list = (state.subs[recipient] || []).filter((item) => item.endpoint !== subscription.endpoint);
  list.push({ ...subscription, allow: senders, added: now });
  while (list.length > MAX_SUBS_PER_KEY) list.shift();
  state.subs[recipient] = list;
  return { ok: true };
}
function removeSubscription(state, recipient, endpoint) {
  const list = state.subs[recipient] || [];
  const next = endpoint ? list.filter((item) => item.endpoint !== endpoint) : [];
  if (next.length) state.subs[recipient] = next;
  else delete state.subs[recipient];
  return list.length - next.length;
}
function canNotify(state, friend, sender) {
  return (state.subs[friend] || []).some((item) => item.allow.includes(sender));
}
function createGate() {
  const presence = /* @__PURE__ */ new Map();
  const last = /* @__PURE__ */ new Map();
  return {
    setPresence(who, peer, active, now = Date.now()) {
      if (active && HEX64.test(peer || "")) presence.set(who, { peer, until: now + PRESENCE_MS });
      else presence.delete(who);
    },
    isLooking(who, peer, now = Date.now()) {
      const row = presence.get(who);
      return Boolean(row && row.peer === peer && row.until > now);
    },
    /** Decide whether a notify request should wake the phone. */
    plan(state, { from, to, type }, now = Date.now()) {
      if (!TYPES2.has(type)) return { send: false, reason: "unknown type" };
      if (!HEX64.test(to || "") || to === from) return { send: false, reason: "bad recipient" };
      const targets = (state.subs[to] || []).filter((item) => item.allow.includes(from));
      if (!targets.length) return { send: false, reason: "not subscribed" };
      if (this.isLooking(to, from, now)) return { send: false, reason: "already looking" };
      const wanted = targets;
      const key = `${to}|${from}|${type}`;
      if (now - (last.get(key) || 0) < THROTTLE_MS[type]) return { send: false, reason: "throttled" };
      last.set(key, now);
      if (last.size > 500) last.delete(last.keys().next().value);
      return { send: true, targets: wanted, payload: { t: type, f: from, at: now } };
    }
  };
}

// server/push-server.mjs
var MAX_BODY = 8192;
function startPushServer({
  dataDir = process.env.EYES_PUSH_DATA || "/data",
  port = Number(process.env.EYES_PUSH_PORT || 8090),
  host = process.env.EYES_PUSH_HOST || "0.0.0.0",
  subject = process.env.EYES_PUSH_SUBJECT || "https://github.com/yourdadyourmom8013/Party-App",
  testHosts = (process.env.EYES_PUSH_TEST_HOSTS || "").split(",").map((item) => item.trim()).filter(Boolean),
  fetchImpl = fetch,
  rumbleOembed = process.env.EYES_PUSH_TEST_RUMBLE_OEMBED || RUMBLE_OEMBED,
  searchBase = process.env.EYES_PUSH_TEST_SEARCH_BASE || "",
  mediaOptions = {},
  photoOptions = {},
  fileOptions = {},
  songFactsOptions = {},
  caretakerOptions = {},
  log = (line) => console.log(`[eyes-push] ${line}`)
} = {}) {
  let writable = true;
  const searchBases = {};
  if (searchBase) for (const source of SOURCES) searchBases[source.id] = searchBase + "/" + source.id;
  const media = createMediaStore(dataDir, mediaOptions);
  const photoExpiryDays = Number(process.env.EYES_PHOTO_EXPIRY_DAYS || 0);
  const photos = createPhotoStore(dataDir, { maxAgeMs: photoExpiryDays > 0 ? photoExpiryDays * 86400 * 1e3 : 0, ...photoOptions });
  const fileExpiryDays = Number(process.env.EYES_FILE_EXPIRY_DAYS || 0);
  const files = createFileStore(dataDir, { maxAgeMs: fileExpiryDays > 0 ? fileExpiryDays * 86400 * 1e3 : 0, ...fileOptions });
  const songFacts = createSongFactsService({ dataDir, fetchImpl, ...songFactsOptions });
  const runSweep = () => {
    try {
      const r = media.sweep();
      if (r.removed) log("removed " + r.removed + " old shared file(s)");
    } catch {
    }
  };
  runSweep();
  const sweepTimer = setInterval(runSweep, mediaOptions.sweepEveryMs || SWEEP_EVERY_MS);
  sweepTimer.unref?.();
  const searchSent = /* @__PURE__ */ new Map();
  const memory = createMemory(dataDir);
  function readJsonKey(name) {
    try {
      const parsed = JSON.parse(readFileSync9(join9(dataDir, name), "utf8"));
      return typeof parsed?.apiKey === "string" ? parsed.apiKey.trim() : "";
    } catch {
      return "";
    }
  }
  function phishKeyStatus() {
    const k = readJsonKey("phish-key.json");
    if (!k) return { configured: false, last4: "" };
    return { configured: true, last4: k.length >= 4 ? k.slice(-4) : "****" };
  }
  function savePhishKey(raw) {
    const k = String(raw || "").trim();
    if (!k || k.length < 8 || k.length > 128 || /\s/.test(k)) return { ok: false, error: "That does not look like a valid phish.net API key." };
    mkdirSync5(dataDir, { recursive: true });
    const file = join9(dataDir, "phish-key.json");
    const tmp = file + ".tmp";
    writeFileSync9(tmp, JSON.stringify({ apiKey: k, savedAt: Date.now() }), { mode: 384 });
    chmodSync5(tmp, 384);
    renameSync8(tmp, file);
    return { ok: true, ...phishKeyStatus() };
  }
  function clearPhishKey() {
    try {
      writeFileSync9(join9(dataDir, "phish-key.json"), "{}", { mode: 384 });
    } catch {
    }
    return { ok: true, ...phishKeyStatus() };
  }
  const tyroneSettingsFile = join9(dataDir, "tyrone-settings.json");
  function readTyroneSettings() {
    try {
      const parsed = JSON.parse(readFileSync9(tyroneSettingsFile, "utf8"));
      return {
        smarter: parsed?.smarter === true,
        wikipedia: parsed?.wikipedia !== false,
        kiwixUrl: cleanKiwixUrl(parsed?.kiwixUrl || "")
      };
    } catch {
      return { smarter: false, wikipedia: true, kiwixUrl: "" };
    }
  }
  function saveTyroneSettings(patch) {
    const prev = readTyroneSettings();
    const next = {
      smarter: typeof patch?.smarter === "boolean" ? patch.smarter : prev.smarter,
      wikipedia: typeof patch?.wikipedia === "boolean" ? patch.wikipedia : prev.wikipedia,
      kiwixUrl: typeof patch?.kiwixUrl === "string" ? cleanKiwixUrl(patch.kiwixUrl) : prev.kiwixUrl
    };
    const tmp = tyroneSettingsFile + ".tmp";
    writeFileSync9(tmp, JSON.stringify(next), { mode: 384 });
    chmodSync5(tmp, 384);
    renameSync8(tmp, tyroneSettingsFile);
    return next;
  }
  const tyrone = createTyrone({
    memory,
    getSettings: readTyroneSettings,
    lookup: (question, notesText) => lookupSetlist(question, {
      notesText: typeof notesText === "string" ? notesText : "",
      setlistKey: readJsonKey("setlist-key.json"),
      phishKey: readJsonKey("phish-key.json")
    }),
    kiwixLookup: (question, settings) => lookupKiwix(question, { configuredUrl: settings?.kiwixUrl || "" }),
    kiwixCheck: (settings) => detectKiwix({ configuredUrl: settings?.kiwixUrl || "" })
  });
  const notes = createNotes(dataDir, { onNightlyCleanup: () => memory.cleanup(50) });
  notes.start();
  const guardTimer = setInterval(() => {
    void tyrone.checkMemoryPressure();
  }, 3e4);
  guardTimer.unref?.();
  const keyFile = join9(dataDir, "vapid.json");
  let subsLocked = false;
  const subsFile = join9(dataDir, "subscriptions.json");
  function save(file, value) {
    if (file === subsFile && subsLocked) return false;
    try {
      mkdirSync5(dataDir, { recursive: true });
      const temp = `${file}.tmp`;
      writeFileSync9(temp, JSON.stringify(value), { mode: 384 });
      chmodSync5(temp, 384);
      renameSync8(temp, file);
      writable = true;
      return true;
    } catch {
      if (writable) log("warning: cannot write to the push data folder; settings will not survive a restart");
      writable = false;
      return false;
    }
  }
  function load(file) {
    let text;
    try {
      text = readFileSync9(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { missing: true };
      return { unreadable: true };
    }
    try {
      return { value: JSON.parse(text) };
    } catch {
      return { unreadable: true };
    }
  }
  const keyLoad = load(keyFile);
  let jwk = keyLoad.value;
  if (keyLoad.unreadable) {
    jwk = generateVapidKeys();
    writable = false;
    log("warning: the saved notification key exists but could not be read; using a temporary key and NOT changing the saved file");
  } else if (jwk && jwk.crv === "P-256" && jwk.d) {
    try {
      chmodSync5(keyFile, 384);
    } catch {
    }
  } else if (!keyLoad.missing) {
    jwk = generateVapidKeys();
    writable = false;
    log("warning: the saved notification key file is not a usable key; using a temporary key and NOT changing the saved file");
  } else {
    jwk = generateVapidKeys();
    save(keyFile, jwk);
    log("made a new notification key (kept private in the app data folder)");
  }
  const publicKey = vapidPublicKey(jwk);
  const subsLoad = load(subsFile);
  let state = subsLoad.value;
  subsLocked = Boolean(subsLoad.unreadable);
  if (subsLocked) log("warning: the saved notification list exists but could not be read; leaving it untouched");
  if (!subsLocked && !subsLoad.missing && (!state || state.v !== 1 || typeof state.subs !== "object")) {
    subsLocked = true;
    log("warning: the saved notification list is not readable as a list; leaving it untouched");
  }
  if (!state || state.v !== 1 || typeof state.subs !== "object") state = emptyState();
  const gate = createGate();
  const replay = /* @__PURE__ */ new Map();
  const lastResult = /* @__PURE__ */ new Map();
  const testSent = /* @__PURE__ */ new Map();
  const caretaker = createCaretakerLog(dataDir);
  const pushGuard = caretakerOptions.guard === false ? null : startStuckGuard({ dataDir, name: "push", staleMs: Number(process.env.EYES_GUARD_STALE_MS || 9e4) });
  if (pushGuard?.tookMarker()) caretaker.add("push-restart", "The notification helper froze and restarted itself. Everything's fine now.", "fixed");
  const streamHealthUrl = caretakerOptions.streamHealthUrl || process.env.EYES_CARETAKER_STREAM_URL || "http://home-tools-eyes_stream_1:8091/stream/health";
  const relayWsUrl = caretakerOptions.relayWsUrl || process.env.EYES_CARETAKER_RELAY_URL || "ws://home-tools-eyes_relay_1:8080";
  const checkTimeout = caretakerOptions.timeoutMs || 5e3;
  let streamGuardSeen = false;
  async function checkStream() {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), checkTimeout);
    try {
      const r = await fetchImpl(streamHealthUrl, { signal: ctl.signal });
      if (!r.ok) return false;
      const j = await r.json().catch(() => ({}));
      if (j.guardRestarted && !streamGuardSeen) {
        streamGuardSeen = true;
        health.noteSelfRestart("stream");
      }
      if (!j.guardRestarted) streamGuardSeen = false;
      return Boolean(j.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(t);
    }
  }
  function checkRelay() {
    return new Promise((resolve) => {
      let ws;
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        try {
          ws?.close();
        } catch {
        }
        resolve(ok);
      };
      const t = setTimeout(() => finish(false), checkTimeout);
      try {
        ws = new WebSocket(relayWsUrl);
        ws.addEventListener("open", () => {
          try {
            ws.send(JSON.stringify(["REQ", "caretaker", { limit: 1 }]));
          } catch {
            finish(false);
          }
        });
        ws.addEventListener("message", (ev) => {
          const s = String(ev.data);
          if (s.includes("EOSE") || s.includes("NOTICE") || s.includes("EVENT")) finish(true);
        });
        ws.addEventListener("error", () => finish(false));
        ws.addEventListener("close", () => finish(false));
      } catch {
        finish(false);
      }
    });
  }
  async function sendCaretakerAlert(owner, text) {
    const targets = state.subs[owner] || [];
    if (!targets.length) return;
    await deliver({ targets, recipient: owner, payload: { t: "helper", f: owner, at: Date.now(), body: redact(text).slice(0, 180) } });
  }
  const health = createHealthLoop({
    log: caretaker,
    checkStream,
    checkRelay,
    sendAlert: sendCaretakerAlert,
    intervalMs: caretakerOptions.intervalMs || Number(process.env.EYES_CARETAKER_INTERVAL_MS || 3e4)
  });
  if (caretakerOptions.enabled !== false && process.env.EYES_CARETAKER !== "off") health.start();
  function reply(res, status, value) {
    const text = JSON.stringify(value);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(text);
  }
  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new Error("too big");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  async function deliver(plan) {
    let sent = 0;
    let changed = false;
    for (const target of plan.targets) {
      const status = await sendPush(target, plan.payload, {
        jwk,
        subject,
        fetchImpl,
        ttl: plan.payload.t === "message" ? 86400 : 600
      });
      if (plan.recipient) lastResult.set(plan.recipient, { status, at: Date.now(), type: plan.payload.t });
      if (status >= 200 && status < 300) sent += 1;
      else if (status === 404 || status === 410) {
        for (const [who, list] of Object.entries(state.subs)) {
          const next = list.filter((item) => item.endpoint !== target.endpoint);
          if (next.length !== list.length) {
            changed = true;
            if (next.length) state.subs[who] = next;
            else delete state.subs[who];
          }
        }
      }
      if (!(status >= 200 && status < 300)) log(`push service answered ${status || "nothing"}`);
    }
    if (changed) save(subsFile, state);
    return sent;
  }
  const server = createServer(async (req, res) => {
    const path = new URL(req.url || "/", "http://local").pathname;
    try {
      const photoMatch = /^\/push\/photo\/([0-9a-f]{32})$/.exec(path);
      if ((req.method === "GET" || req.method === "HEAD") && photoMatch) {
        photos.serve(photoMatch[1], req, res);
        return;
      }
      const photoUploadMatch = /^\/push\/photo-upload\/([0-9a-f]{32})$/.exec(path);
      if (req.method === "PUT" && photoUploadMatch) {
        const result = await photos.receive(photoUploadMatch[1], req);
        reply(res, result.ok ? 200 : result.status, result.ok ? { ok: true, id: result.id } : { error: result.error });
        return;
      }
      const fileMatch = /^\/push\/file\/([0-9a-f]{32})$/.exec(path);
      if ((req.method === "GET" || req.method === "HEAD") && fileMatch) {
        files.serve(fileMatch[1], req, res);
        return;
      }
      const fileUploadMatch = /^\/push\/file-upload\/([0-9a-f]{32})$/.exec(path);
      if (req.method === "PUT" && fileUploadMatch) {
        const result = await files.receive(fileUploadMatch[1], req);
        reply(res, result.ok ? 200 : result.status, result.ok ? { ok: true, id: result.id } : { error: result.error });
        return;
      }
      const mediaMatch = /^\/push\/media\/([0-9a-f]{32})$/.exec(path);
      if ((req.method === "GET" || req.method === "HEAD") && mediaMatch) {
        media.serve(mediaMatch[1], req, res);
        return;
      }
      const uploadMatch = /^\/push\/upload\/([0-9a-f]{32})$/.exec(path);
      if (req.method === "PUT" && uploadMatch) {
        const result = await media.receive(uploadMatch[1], req);
        reply(res, result.ok ? 200 : result.status, result.ok ? { ok: true, id: result.id } : { error: result.error });
        return;
      }
      if (req.method === "GET" && path === "/push/key") {
        reply(res, 200, { publicKey });
        return;
      }
      if (req.method === "GET" && path === "/push/health") {
        reply(res, 200, { ok: true, storage: writable ? "ok" : "not-writable" });
        return;
      }
      if (req.method !== "POST") {
        reply(res, 404, { error: "not found" });
        return;
      }
      if (path !== "/push/caretaker" && path !== "/push/caretaker-owner") {
        if (!["/push/subscribe", "/push/unsubscribe", "/push/notify", "/push/presence", "/push/test", "/push/status", "/push/rumble-id", "/push/search", "/push/archive-files", "/push/tyrone", "/push/tyrone-status", "/push/tyrone-result", "/push/tyrone-warm", "/push/tyrone-settings", "/push/tyrone-notes", "/push/tyrone-notes-refresh", "/push/tyrone-memory", "/push/tyrone-memory-delete", "/push/tyrone-memory-clear", "/push/tyrone-memory-auto", "/push/phish-key", "/push/upload-ticket", "/push/uploads", "/push/upload-delete", "/push/upload-clear", "/push/photo-ticket", "/push/file-ticket", "/push/setlist-key", "/push/songfacts-band", "/push/songfacts-facts"].includes(path)) {
          reply(res, 404, { error: "not found" });
          return;
        }
      }
      let body;
      try {
        body = await readBody(req);
      } catch {
        reply(res, 413, { error: "too big" });
        return;
      }
      const me = verifyAuth(req.headers.authorization, { path, body, replay });
      let input;
      try {
        input = JSON.parse(body || "{}");
      } catch {
        input = null;
      }
      if (!input || typeof input !== "object") {
        reply(res, 400, { error: "bad request" });
        return;
      }
      if (path === "/push/caretaker" || path === "/push/caretaker-owner") {
        if (path === "/push/caretaker-owner" && !caretaker.owner()) caretaker.setOwner(me);
        const owner = caretaker.owner();
        reply(res, 200, {
          ok: true,
          isOwner: Boolean(owner) && owner === me,
          ownerSet: Boolean(owner),
          status: caretaker.status(),
          needsYou: Object.keys(caretaker.needsYou()),
          incidents: caretaker.list().slice(0, 20),
          checks: { stream: health.parts.stream.down ? "down" : "ok", relay: health.parts.relay.down ? "down" : "ok" }
        });
        return;
      }
      if (path === "/push/subscribe") {
        const subscription = cleanSubscription(input.subscription, testHosts);
        if (!subscription) {
          reply(res, 400, { error: "that notification address is not one Jam Band Boy Band uses" });
          return;
        }
        const result = addSubscription(state, me, subscription, input.allow, Date.now());
        if (!result.ok) {
          reply(res, 400, { error: result.error });
          return;
        }
        save(subsFile, state);
        reply(res, 200, { ok: true });
        return;
      }
      if (path === "/push/unsubscribe") {
        const removed = removeSubscription(state, me, typeof input.endpoint === "string" ? input.endpoint : "");
        save(subsFile, state);
        reply(res, 200, { ok: true, removed });
        return;
      }
      if (path === "/push/rumble-id") {
        const result = await resolveRumbleEmbed(typeof input.url === "string" ? input.url : "", { fetchImpl, base: rumbleOembed });
        reply(res, result.ok ? 200 : 400, result.ok ? { id: result.id } : { error: result.error });
        return;
      }
      if (path === "/push/tyrone-warm") {
        reply(res, 200, await tyrone.warm());
        return;
      }
      if (path === "/push/tyrone-settings") {
        if (input.action === "set") {
          const saved = saveTyroneSettings(input);
          reply(res, 200, { ok: true, settings: saved, ...await tyrone.status() });
        } else {
          reply(res, 200, { ok: true, settings: readTyroneSettings(), ...await tyrone.status() });
        }
        return;
      }
      if (path === "/push/tyrone-result") {
        reply(res, 200, tyrone.jobResult(typeof input.job === "string" ? input.job : ""));
        return;
      }
      if (path === "/push/tyrone-notes" || path === "/push/tyrone-notes-refresh") {
        const bands = Array.isArray(input.bands) ? input.bands : [];
        if (bands.length) notes.setBands(bands);
        if (path === "/push/tyrone-notes-refresh") await notes.refresh();
        reply(res, 200, notes.summary());
        return;
      }
      if (path === "/push/tyrone" || path === "/push/tyrone-status") {
        if (path === "/push/tyrone-status") {
          reply(res, 200, await tyrone.status());
          return;
        }
        const askInput = { question: typeof input.question === "string" ? input.question : "", context: input.context, mouth: input.mouth === "clean" ? "clean" : "salty", notes: notes.forQuestion(typeof input.question === "string" ? input.question : "") };
        if (input.async === true) {
          reply(res, 200, tyrone.startJob(typeof input.id === "string" ? input.id : "", askInput));
          return;
        }
        const result = await tyrone.ask(askInput);
        reply(res, 200, result);
        return;
      }
      if (path === "/push/search") {
        const now = Date.now();
        if (now - (searchSent.get(me) || 0) < 1e3) {
          reply(res, 429, { error: "one search at a time" });
          return;
        }
        searchSent.set(me, now);
        const result = await runSearch(input, { fetchImpl, bases: searchBases });
        try {
          notes.bumpSearch(typeof input?.text === "string" ? input.text : input?.band || "");
        } catch {
        }
        reply(res, result.ok ? 200 : 400, result);
        return;
      }
      if (path === "/push/archive-files") {
        try {
          const result = await archiveFiles(typeof input.id === "string" ? input.id : "", { fetchImpl, base: searchBases.archive });
          reply(res, result.ok ? 200 : 400, result);
        } catch {
          reply(res, 502, { error: "Could not reach the Live Music Archive" });
        }
        return;
      }
      if (path === "/push/photo-ticket") {
        const result = photos.ticket(me, input);
        reply(res, result.ok ? 200 : 400, result);
        return;
      }
      if (path === "/push/file-ticket") {
        const result = files.ticket(me, input);
        reply(res, result.ok ? 200 : 400, result);
        return;
      }
      if (path === "/push/tyrone-memory" || path === "/push/tyrone-memory-delete" || path === "/push/tyrone-memory-clear" || path === "/push/tyrone-memory-auto") {
        if (path === "/push/tyrone-memory-delete") reply(res, 200, memory.removeId(typeof input.id === "string" ? input.id : ""));
        else if (path === "/push/tyrone-memory-clear") reply(res, 200, memory.clear());
        else if (path === "/push/tyrone-memory-auto") reply(res, 200, memory.setAuto(input.on !== false));
        else reply(res, 200, memory.summary());
        return;
      }
      if (path === "/push/phish-key") {
        const owner = caretaker.owner();
        if (owner && owner !== me) {
          reply(res, 403, { ok: false, error: "Only the owner can change this key." });
          return;
        }
        const act = typeof input.action === "string" ? input.action : "status";
        if (act === "set") {
          const result = savePhishKey(input.apiKey);
          reply(res, result.ok ? 200 : 400, result);
        } else if (act === "clear") reply(res, 200, clearPhishKey());
        else reply(res, 200, { ok: true, ...phishKeyStatus() });
        return;
      }
      if (path === "/push/setlist-key") {
        {
          const owner = caretaker.owner();
          const act0 = typeof input.action === "string" ? input.action : "status";
          if ((act0 === "set" || act0 === "clear") && owner && owner !== me) {
            reply(res, 403, { ok: false, error: "Only the owner can change this key." });
            return;
          }
        }
        const act = typeof input.action === "string" ? input.action : "status";
        if (act === "set") {
          const result = songFacts.saveApiKey(input.apiKey);
          reply(res, result.ok ? 200 : 400, result);
        } else if (act === "clear") {
          reply(res, 200, songFacts.clearApiKey());
        } else {
          reply(res, 200, { ok: true, ...songFacts.keyStatus() });
        }
        return;
      }
      if (path === "/push/songfacts-band") {
        const result = await songFacts.getBandInfo(typeof input.band === "string" ? input.band : "");
        reply(res, result.ok ? 200 : 400, result);
        return;
      }
      if (path === "/push/songfacts-facts") {
        const result = await songFacts.getSongFacts({
          band: typeof input.band === "string" ? input.band : "",
          song: typeof input.song === "string" ? input.song : ""
        });
        reply(res, result.ok ? 200 : 400, result);
        return;
      }
      if (path === "/push/upload-ticket") {
        const result = media.ticket(me, input);
        reply(res, result.ok ? 200 : 400, result);
        return;
      }
      if (path === "/push/uploads") {
        reply(res, 200, { ok: true, uploads: media.list(me) });
        return;
      }
      if (path === "/push/upload-delete") {
        const result = media.remove(me, typeof input.id === "string" ? input.id : "");
        reply(res, result.ok ? 200 : result.status, result.ok ? { ok: true } : { error: result.error });
        return;
      }
      if (path === "/push/upload-clear") {
        const keep = typeof input.keep === "string" && /^[0-9a-f]{32}$/.test(input.keep) ? input.keep : "";
        reply(res, 200, media.removeAllFor(me, keep));
        return;
      }
      if (path === "/push/presence") {
        gate.setPresence(me, input.peer, Boolean(input.active));
        reply(res, 200, { ok: true });
        return;
      }
      if (path === "/push/status") {
        const mine = state.subs[me] || [];
        const friend = typeof input.friend === "string" ? input.friend : "";
        const last = lastResult.get(me) || null;
        reply(res, 200, {
          ok: true,
          devices: mine.length,
          friendAllowed: Boolean(friend) && mine.some((item) => item.allow.includes(friend)),
          // Kept for older app versions that read it: every phone is now left alone while open.
          suppressWhenOpen: true,
          skipsWhileOpen: true,
          friendCanBeNotified: /^[0-9a-f]{64}$/.test(friend) ? canNotify(state, friend, me) : false,
          last: last && { status: last.status, at: last.at, type: last.type }
        });
        return;
      }
      if (path === "/push/test") {
        const now = Date.now();
        if (now - (testSent.get(me) || 0) < 4e3) {
          reply(res, 200, { ok: true, sent: 0, reason: "throttled" });
          return;
        }
        testSent.set(me, now);
        const targets = state.subs[me] || [];
        if (!targets.length) {
          reply(res, 200, { ok: true, sent: 0, reason: "not subscribed" });
          return;
        }
        const sent2 = await deliver({ targets, recipient: me, payload: { t: "test", f: me, at: now } });
        reply(res, 200, { ok: true, sent: sent2, last: lastResult.get(me) || null });
        return;
      }
      const plan = gate.plan(state, { from: me, to: input.to, type: input.type });
      if (!plan.send) {
        reply(res, 200, { ok: true, sent: 0, reason: plan.reason });
        return;
      }
      plan.recipient = input.to;
      const sent = await deliver(plan);
      reply(res, 200, { ok: true, sent });
    } catch (error) {
      if (error instanceof AuthError) reply(res, 401, { error: error.message });
      else {
        log("request failed");
        reply(res, 500, { error: "server error" });
      }
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 1e4;
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      log(`ready on port ${server.address().port}`);
      resolve({
        port: server.address().port,
        publicKey,
        state: () => state,
        caretaker,
        health,
        close: () => {
          health.stop();
          pushGuard?.stop();
          return new Promise((done) => server.close(() => done()));
        }
      });
    });
  });
}
function dropPrivileges(dataDir, runAs = process.env.EYES_PUSH_RUN_AS || "1000:1000", log = (line) => console.log(`[eyes-push] ${line}`)) {
  const warn = (text) => {
    log(`note: ${text}`);
  };
  const attempt = (what, fn) => {
    try {
      fn();
      return true;
    } catch (error) {
      warn(`could not ${what} (${error.code || "error"}); carrying on`);
      return false;
    }
  };
  const owned = (path) => {
    try {
      const info = lstatSync2(path);
      return { uid: info.uid, gid: info.gid, link: info.isSymbolicLink() };
    } catch {
      return null;
    }
  };
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  let uid = null;
  let gid = null;
  if (isRoot) {
    [uid, gid] = runAs.split(":").map(Number);
    if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid === 0) throw new Error("EYES_PUSH_RUN_AS must be a non-root uid:gid");
    attempt("create the data folder", () => mkdirSync5(dataDir, { recursive: true }));
    for (const path of [dataDir, ...["vapid.json", "subscriptions.json"].map((name) => join9(dataDir, name))]) {
      const info = owned(path);
      if (!info || info.link) continue;
      if (info.uid !== uid || info.gid !== gid) attempt(`give ${path === dataDir ? "the data folder" : "a data file"} to uid ${uid}`, () => lchownSync(path, uid, gid));
    }
    attempt("clear extra groups", () => process.setgroups?.([gid]));
    attempt("switch group", () => process.setgid(gid));
    attempt("switch user", () => process.setuid(uid));
    if (process.getuid() === 0) warn("still running as root");
  }
  const me = typeof process.getuid === "function" ? process.getuid() : null;
  for (const [path, mode] of [[dataDir, 448], ...["vapid.json", "subscriptions.json"].map((name) => [join9(dataDir, name), 384])]) {
    const info = owned(path);
    if (!info || info.link) continue;
    if (me !== null && info.uid !== me) {
      warn("a data file belongs to another user; leaving its permissions alone");
      continue;
    }
    attempt("set private permissions", () => chmodSync5(path, mode));
  }
  if (!isRoot) return "not-root";
  return process.getuid() === 0 ? "root" : "dropped";
}
if (process.argv[1] && /push-server(\.bundle)?\.mjs$/.test(process.argv[1]) && !process.env.VITEST) {
  const stop = () => process.exit(0);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const dataDir = process.env.EYES_PUSH_DATA || "/data";
  const how = dropPrivileges(dataDir);
  console.log(`[eyes-push] running as uid ${process.getuid?.()} (${how})`);
  await startPushServer({ dataDir });
}
export {
  dropPrivileges,
  startPushServer
};
