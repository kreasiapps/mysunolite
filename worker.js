/**
 * Suno Player Lite — versi Cloudflare Workers.
 *
 * Padanan server.js (Node) untuk runtime Workers:
 *   - Halaman statis (index.html, admin.html, screenshots) disajikan
 *     Workers Static Assets ([assets] di wrangler.toml).
 *   - API di handler fetch di bawah: /api/config, /api/playlist,
 *     /api/audio/<id> (streaming + dekripsi AES-CTR via WebCrypto),
 *     /api/download/<id> (hanya M4A — Workers tidak punya ffmpeg),
 *     dan /api/admin/* untuk kurasi playlist.
 *   - Playlist disimpan di KV (binding PLAYLIST_KV). Bila KV kosong,
 *     seed diambil dari /playlist.json (aset statis), jadi deploy
 *     pertama langsung berfungsi; edit admin setelahnya masuk KV.
 *   - Sesi admin adalah cookie bertanda tangan HMAC (stateless).
 *
 * Env/secret: ADMIN_PIN (default 123456), SUNO_TOKEN (opsional),
 * SESSION_SECRET (disarankan), APP_NAME, THEME_COLOR.
 */

const ADMIN_PATH = '/nugaduhna';
const SESSION_COOKIE = 'sp_admin';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const CLIP_BASE = 'https://studio-api.prod.suno.com/api/clip';
const RIGHTS_URL = 'https://studio-api.prod.suno.com/api/mango/rights';
const CLIP_TTL = 10 * 60 * 1000;
const RIGHTS_TTL = 20 * 60 * 1000;
const KV_KEY = 'playlist';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const enc = new TextEncoder();
const clipCache = new Map();
const rightsCache = new Map();

/* ---------- Util ---------- */

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function textResponse(status, text) {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function readJsonBody(req, limit = 65536) {
  const txt = await req.text();
  if (txt.length > limit) throw httpError(413, 'Data terlalu besar.');
  try {
    return JSON.parse(txt || '{}');
  } catch {
    throw httpError(400, 'Body tidak valid.');
  }
}

function timingSafeEqual(a, b) {
  const ba = enc.encode(String(a));
  const bb = enc.encode(String(b));
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function bytesToB64Url(bytes) {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64UrlToBytes(str) {
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return base64ToBytes(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
}

// Cache KV opsional: metadata clip & kunci rights dibagi antar-isolate,
// sehingga request audio lanjutan tidak mengulang fetch yang sama.
async function kvGetJson(env, key) {
  if (!env.PLAYLIST_KV) return null;
  try {
    const value = await env.PLAYLIST_KV.get(key);
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

async function kvPutJson(env, key, value, ttlSeconds) {
  if (!env.PLAYLIST_KV) return;
  try {
    await env.PLAYLIST_KV.put(key, JSON.stringify(value), { expirationTtl: ttlSeconds });
  } catch {
    /* cache bersifat best-effort */
  }
}

/* ---------- Pengunjung ---------- */

const VISITOR_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const ONLINE_WINDOW_MS = 300 * 1000; // selaras throttle tulis KV 5 menit per pengunjung
const memoryVisitors = new Map();

async function hashClientId(clientId) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(clientId));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Data visitors di-cache di memori isolate 60 detik: heartbeat tidak membaca
// KV setiap 30 detik. Memori lokal (heartbeat isolate ini) selalu digabung di atasnya.
let visitorsCache = { data: null, loadedAt: 0 };

async function loadVisitors(env) {
  const now = Date.now();
  if (!visitorsCache.data || now - visitorsCache.loadedAt >= 60000) {
    const saved = await kvGetJson(env, 'visitors');
    const data = {};
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [hash, seenAt] of Object.entries(saved)) {
        const ts = Number(seenAt);
        if (/^[0-9a-f]{64}$/.test(hash) && Number.isFinite(ts)) data[hash] = ts;
      }
    }
    visitorsCache = { data, loadedAt: now };
  }
  const visitors = visitorsCache.data;
  for (const [hash, ts] of memoryVisitors) {
    if (!visitors[hash] || visitors[hash] < ts) visitors[hash] = ts;
  }
  return visitors;
}

// KHEMAT KUOTA KV: heartbeat memperbarui memori tiap saat, tetapi menulis ke
// KV hanya untuk pengunjung baru atau maksimal tiap 5 menit per pengunjung.
// Tanpa throttle ini, 1 tab terbuka = 2.880 write/hari (limit gratis: 1.000).
async function persistVisitors(env, visitors, hash, prevSeenAt, now) {
  memoryVisitors.set(hash, now);
  const isNew = !prevSeenAt;
  if (env.PLAYLIST_KV && (isNew || now - prevSeenAt > 300000)) {
    await kvPutJson(env, 'visitors', visitors, 60 * 60 * 24 * 365);
  }
}

function visitorStats(visitors, now = Date.now()) {
  let onlineNow = 0;
  for (const seenAt of Object.values(visitors)) {
    if (now - seenAt < ONLINE_WINDOW_MS) onlineNow++;
  }
  return { totalVisitors: Object.keys(visitors).length, onlineNow };
}

async function handlePresence(req, env) {
  if (req.method !== 'POST') return jsonResponse(405, { error: 'Method not allowed.' });
  let body;
  try {
    body = await readJsonBody(req, 4096);
  } catch (err) {
    return jsonResponse(err.status || 400, { error: err.message || 'Body tidak valid.' });
  }
  const clientId = body?.clientId;
  if (typeof clientId !== 'string' || !UUID_RE.test(clientId)) {
    return jsonResponse(400, { error: 'ID pengunjung tidak valid.' });
  }
  const now = Date.now();
  const visitors = await loadVisitors(env);
  const hash = await hashClientId(clientId);
  const prevSeenAt = visitors[hash] || 0;
  visitors[hash] = now;
  for (const [h, seenAt] of Object.entries(visitors)) {
    if (now - seenAt > VISITOR_RETENTION_MS) {
      delete visitors[h];
      memoryVisitors.delete(h);
    }
  }
  await persistVisitors(env, visitors, hash, prevSeenAt, now);
  return jsonResponse(200, visitorStats(visitors, now));
}

async function sha256Bytes(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function hmacBytes(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

/* ---------- Konfigurasi & sesi ---------- */

function readConfig(env) {
  return {
    appName: typeof env.APP_NAME === 'string' && env.APP_NAME.trim() ? env.APP_NAME : 'My Suno',
    themeColor: /^#[0-9a-f]{6}$/i.test(env.THEME_COLOR || '') ? env.THEME_COLOR : '#00a347',
    ffmpegAvailable: false, // Workers tidak bisa menjalankan ffmpeg
  };
}

function adminPin(env) {
  return env.ADMIN_PIN || '123456';
}

const PIN_ITERATIONS = 10000;

async function pbkdf2Hash(pin, saltBytes, iterations = PIN_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    key,
    256
  );
  return new Uint8Array(bits);
}

// PIN override (hasil ganti PIN dari panel) tersimpan sebagai hash PBKDF2 di KV.
async function verifyAdminPin(env, candidate) {
  if (typeof candidate !== 'string') return false;
  const record = await kvGetJson(env, 'adminPin');
  if (record?.salt && record?.hash) {
    try {
      const derived = await pbkdf2Hash(candidate, b64UrlToBytes(record.salt), Number(record.iter) || PIN_ITERATIONS);
      return timingSafeEqual(bytesToB64Url(derived), record.hash);
    } catch {
      return false;
    }
  }
  return timingSafeEqual(candidate, adminPin(env));
}

function sessionSecret(env) {
  return env.SESSION_SECRET || env.ADMIN_PIN || '123456';
}

async function makeSessionValue(env) {
  const payload = String(Date.now() + SESSION_TTL);
  const sig = bytesToB64Url(await hmacBytes(sessionSecret(env), payload));
  return `${payload}.${sig}`;
}

async function isAdmin(req, env) {
  const cookie = req.headers.get('cookie') || '';
  const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
  if (!match) return false;
  const [payload, sig] = match[1].split('.');
  if (!payload || !sig || Number(payload) < Date.now()) return false;
  const expected = bytesToB64Url(await hmacBytes(sessionSecret(env), payload));
  return timingSafeEqual(sig, expected);
}

/* ---------- Playlist (KV + seed aset) ---------- */

async function readPlaylist(env, origin) {
  let raw = null;
  if (env.PLAYLIST_KV) {
    try {
      raw = await env.PLAYLIST_KV.get(KV_KEY);
    } catch {
      raw = null;
    }
  }
  if (!raw && env.ASSETS && origin) {
    try {
      const res = await env.ASSETS.fetch(new Request(`${origin}/playlist.json`));
      if (res.ok) raw = await res.text();
    } catch {
      raw = null;
    }
  }
  if (!raw) return null;
  let playlist;
  try {
    playlist = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!playlist || typeof playlist !== 'object' || Array.isArray(playlist)) return null;
  const tracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
  return {
    name: typeof playlist.name === 'string' && playlist.name.trim() ? playlist.name : 'Playlist',
    description: typeof playlist.description === 'string' ? playlist.description : '',
    image: typeof playlist.image === 'string' ? playlist.image : '',
    tracks,
    totalDuration: tracks.reduce((sum, t) => sum + (Number(t.duration) || 0), 0),
  };
}

async function writePlaylist(env, playlist) {
  if (!env.PLAYLIST_KV) throw httpError(501, 'Penyimpanan KV belum dikonfigurasi di server ini.');
  const { name, description, image, tracks } = playlist;
  await env.PLAYLIST_KV.put(KV_KEY, JSON.stringify({ name, description, image, tracks }));
}

/* ---------- Suno: parsing URL & metadata ---------- */

function sunoHeaders(env, extra = {}) {
  const headers = {
    accept: 'application/json',
    'accept-language': 'en-US,en;q=0.9',
    'user-agent': UA,
    origin: 'https://suno.com',
    referer: 'https://suno.com/',
    ...extra,
  };
  if (env.SUNO_TOKEN) headers.authorization = `Bearer ${env.SUNO_TOKEN}`;
  return headers;
}

function extractTrackId(input) {
  if (!input) return null;
  const raw = String(input).trim();
  if (!raw) return null;
  if (/^[0-9a-f-]{36}$/i.test(raw)) {
    const m = raw.match(UUID_RE);
    return m ? m[0].toLowerCase() : null;
  }
  let url;
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (!/(^|\.)suno\.com$/i.test(url.hostname)) return null;
  const match = url.pathname.match(/\/song\/([^/?#]+)/i);
  if (!match) return null;
  const id = match[1].match(UUID_RE);
  return id ? id[0].toLowerCase() : null;
}

function extractShortCode(input) {
  if (!input) return null;
  const raw = String(input).trim();
  const match = raw.match(/suno\.com\/s\/([A-Za-z0-9_-]+)/i);
  if (match) return match[1];
  if (/^[A-Za-z0-9_-]{8,32}$/.test(raw)) return raw; // kode pendek tanpa domain
  return null;
}

// Tautan pendek suno.com/s/<kode> di-resolve mengikuti redirect Suno ke
// halaman lagunya, lalu ditulis ulang menjadi URL kanonis /song/<uuid>?sh=<kode>.
async function resolveShortTrack(input, env) {
  const code = extractShortCode(input);
  if (!code) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const shortUrl = `https://suno.com/s/${encodeURIComponent(code)}`;
    const headers = sunoHeaders(env, { accept: 'text/html,*/*' });
    const uuidFrom = (value) =>
      ((value || '').match(/\/song\/([^/?#]+)/i)?.[1] || '').match(UUID_RE)?.[0] || null;

    // HEAD dulu: cukup untuk mengikuti redirect tanpa badan respons.
    let res = await fetch(shortUrl, { method: 'HEAD', headers, redirect: 'follow', signal: controller.signal });
    let uuid = uuidFrom(res.url);
    if (!uuid) {
      res = await fetch(shortUrl, { headers, redirect: 'follow', signal: controller.signal });
      uuid = uuidFrom(res.url);
      if (res.ok) {
        // Badan dibaca sampai habis; cari tautan lagunya di HTML bila URL akhir bukan halaman lagu.
        const html = await res.text();
        if (!uuid) uuid = (html.match(/\/song\/([0-9a-f-]{36})/i)?.[1] || '').match(UUID_RE)?.[0] || null;
      }
    }
    if (!uuid) return null;
    const id = uuid.toLowerCase();
    return { id, code, canonical: `https://suno.com/song/${id}?sh=${code}` };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Genre pendek dari teks gaya Suno: segmen awal sebelum koma/titik koma dibatasi panjangnya.
function genreFromTags(tags) {
  const parts = String(tags || '').split(/[;,]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  let genre = parts[0];
  for (let i = 1; i < Math.min(parts.length, 3); i++) {
    if (parts[i].length <= 24 && genre.length + 2 + parts[i].length <= 40) genre += ', ' + parts[i];
    else break;
  }
  return genre;
}

function normalizeTrack(clip) {
  const meta = clip.metadata || {};
  const duration = Number(meta.duration);
  const artist = clip.display_name || (clip.handle ? `@${clip.handle}` : 'Unknown artist');
  return {
    id: clip.id,
    title: clip.title || 'Untitled',
    artist,
    genre: genreFromTags(meta.tags) || artist,
    image: clip.image_large_url || clip.image_url || '',
    audio: `/api/audio/${clip.id}`,
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    songUrl: `https://suno.com/song/${clip.id}`,
    addedAt: new Date().toISOString(),
  };
}

async function getClip(id, env) {
  const cached = clipCache.get(id);
  if (cached && cached.expires > Date.now()) return cached.data;

  const savedClip = await kvGetJson(env, `clip:${id}`);
  if (savedClip && savedClip.id) {
    clipCache.set(id, { data: savedClip, expires: Date.now() + CLIP_TTL });
    return savedClip;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`${CLIP_BASE}/${encodeURIComponent(id)}`, {
      headers: sunoHeaders(env),
      signal: controller.signal,
    });
    if (response.status === 404) throw httpError(404, 'Lagu tersebut tidak lagi ada di Suno.');
    if (response.status === 401 || response.status === 403) {
      throw httpError(403, 'Lagu ini privat. Atur SUNO_TOKEN di server untuk memutarnya.');
    }
    if (!response.ok) throw httpError(502, `Suno mengembalikan error (${response.status}) untuk lagu ini.`);
    const clip = await response.json();
    if (!clip || !clip.id) throw httpError(502, 'Respons lagu dari Suno tidak terduga.');
    clipCache.set(id, { data: clip, expires: Date.now() + CLIP_TTL });
    await kvPutJson(env, `clip:${id}`, clip, CLIP_TTL / 1000);
    return clip;
  } catch (err) {
    if (err?.name === 'AbortError') throw httpError(504, 'Suno terlalu lama membalas untuk lagu ini.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Suno: dekripsi audio (WebCrypto) ---------- */

// Audio Suno baru disimpan sebagai m4a/opus terenkripsi AES-128-CTR.
// Kunci & IV dibungkus AES-256-GCM dengan SHA-256(token glt) sebagai kunci.
async function unwrapRightsBlob(blob, glt, id) {
  const buf = base64ToBytes(blob);
  if (buf.length < 28) throw new Error('Payload rights terlalu pendek.');
  const wrapping = await crypto.subtle.importKey('raw', await sha256Bytes(glt), { name: 'AES-GCM' }, false, [
    'decrypt',
  ]);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf.slice(0, 12), additionalData: enc.encode(id) },
    wrapping,
    buf.slice(12)
  );
  return new Uint8Array(plain);
}

async function getRights(id, env) {
  const cached = rightsCache.get(id);
  if (cached && cached.expires > Date.now()) return cached;

  const savedRights = await kvGetJson(env, `rights:${id}`);
  if (savedRights?.key && savedRights?.iv) {
    try {
      const iv = b64UrlToBytes(savedRights.iv);
      if (iv.length === 16) {
        const key = await crypto.subtle.importKey('raw', b64UrlToBytes(savedRights.key), { name: 'AES-CTR' }, false, [
          'decrypt',
        ]);
        const entry = { key, iv, expires: Date.now() + RIGHTS_TTL };
        rightsCache.set(id, entry);
        return entry;
      }
    } catch {
      /* jatuh ke pengambilan baru di bawah */
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(RIGHTS_URL, {
      method: 'POST',
      headers: sunoHeaders(env, { 'content-type': 'application/json' }),
      body: JSON.stringify({ content_params: { content_id: id, content_type: 'clip' } }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data?.key || !data?.iv || !data?.glt) return null;
    const keyBytes = await unwrapRightsBlob(data.key, data.glt, id);
    const iv = await unwrapRightsBlob(data.iv, data.glt, id);
    if (iv.length !== 16) return null;
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CTR' }, false, ['decrypt']);
    const entry = { key, iv, expires: Date.now() + RIGHTS_TTL };
    rightsCache.set(id, entry);
    await kvPutJson(env, `rights:${id}`, { key: bytesToB64Url(keyBytes), iv: bytesToB64Url(iv) }, RIGHTS_TTL / 1000);
    return entry;
  } catch (err) {
    if (err?.name === 'AbortError') return null;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// AES-CTR menganggap IV sebagai penghitung blok 128-bit big-endian.
// Untuk mendekripsi rentang di tengah file, majukan penghitung per blok penuh.
function addToCounter(iv, blocks) {
  const max = (1n << 128n) - 1n;
  let value = BigInt(`0x${[...iv].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
  value = (value + BigInt(blocks)) & max;
  const hex = value.toString(16).padStart(32, '0');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// `encrypted` dimulai di batas blok (blockStart) yang sama atau sebelum `start`.
async function decryptSegment(rights, start, end, encrypted) {
  const blockStart = start - (start % 16);
  const counter = addToCounter(rights.iv, blockStart / 16);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CTR', counter, length: 128 }, rights.key, encrypted);
  return new Uint8Array(plain).slice(start - blockStart, end - blockStart + 1);
}

function audioScore(media) {
  const type = String(media.content_type || '').toLowerCase();
  let score = 0;
  if (media.delivery === 'progressive') score += 10;
  if (type.includes('m4a') || type.includes('mp4') || type.includes('aac')) score += 6;
  if (type.includes('mp3')) score += 7;
  if (type.includes('wav')) score += 2;
  return score;
}

function pickMedia(clip) {
  const media = Array.isArray(clip.media_urls) ? clip.media_urls.filter((m) => m && m.url) : [];
  if (media.length) {
    const best = [...media].sort((a, b) => audioScore(b) - audioScore(a))[0];
    if (best?.url) return best;
  }
  const direct = typeof clip.audio_url === 'string' ? clip.audio_url : '';
  if (direct && !direct.includes('/api/forbidden')) {
    return { url: direct, content_type: direct.split('?')[0].split('.').pop() || '' };
  }
  return null;
}

function audioContentType(media, upstreamType) {
  const type = String(media.content_type || '').toLowerCase();
  if (type.includes('opus') || type.includes('mp4') || type.includes('m4a')) return 'audio/mp4';
  if (type.includes('webm')) return 'audio/webm';
  if (type.includes('mpeg') || type.includes('mp3')) return 'audio/mpeg';
  if (type.includes('wav')) return 'audio/wav';
  const upstream = String(upstreamType || '').toLowerCase();
  if (upstream.startsWith('audio/')) return upstream;
  return 'audio/mp4';
}

function parseRequestRange(value) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(value || '').trim());
  if (!match) return null;
  const start = match[1] === '' ? null : Number(match[1]);
  const end = match[2] === '' ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start !== null && end !== null && end < start) return 'invalid';
  return { start, end };
}

function downloadDisposition(title, ext) {
  const cleanTitle = String(title || 'audio').replace(/[\u0000-\u001f\u007f"\\/]/g, '_').slice(0, 120) || 'audio';
  const filename = `${cleanTitle}.${ext}`;
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/* ---------- Audio: streaming dengan dekripsi per rentang ---------- */

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value || '').trim());
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]), total: match[3] === '*' ? null : Number(match[3]) };
}

async function serveAudio(req, id, env, { download = false } = {}) {
  if (!UUID_RE.test(id)) return jsonResponse(400, { error: 'ID lagu tidak valid.' });

  const clip = await getClip(id, env);
  const media = pickMedia(clip);
  if (!media) throw httpError(404, 'Lagu ini tidak memiliki audio yang tersedia.');
  const downloadHeaders = download ? { 'content-disposition': downloadDisposition(clip.title, 'm4a') } : {};
  const cdnHeaders = { 'user-agent': UA, referer: 'https://suno.com/' };

  const rights = await getRights(id, env);
  if (!rights) {
    // Lagu lama yang tidak terenkripsi: alihkan langsung ke CDN Suno,
    // kecuali untuk unduhan — file harus diteruskan dengan disposition.
    const looksEncrypted = /opus|m4a|mp4/i.test(String(media.content_type || ''));
    if (looksEncrypted) {
      throw httpError(502, 'Suno tidak memberikan kunci pemutaran untuk lagu ini. Coba lagi sebentar.');
    }
    if (!download) {
      return new Response(null, { status: 302, headers: { location: media.url, 'cache-control': 'no-store' } });
    }
    const upstream = await fetch(media.url, { method: req.method, headers: cdnHeaders });
    if (!upstream.ok && upstream.status !== 206) {
      throw httpError(502, `CDN audio Suno mengembalikan error (${upstream.status}).`);
    }
    return new Response(req.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: {
        'cache-control': 'no-store',
        ...downloadHeaders,
        'content-type': audioContentType(media, upstream.headers.get('content-type')),
      },
    });
  }

  const range416 = (total) =>
    new Response(null, {
      status: 416,
      headers: { 'content-range': total ? `bytes */${total}` : 'bytes */*', 'accept-ranges': 'bytes' },
    });

  // HEAD: cukup ambil total ukuran (fallback rentang 0-0 bila HEAD tidak menjawab panjang).
  if (req.method === 'HEAD') {
    let total = null;
    let type = '';
    const head = await fetch(media.url, { method: 'HEAD', headers: cdnHeaders }).catch(() => null);
    if (head?.ok) {
      total = Number(head.headers.get('content-length')) || null;
      type = audioContentType(media, head.headers.get('content-type'));
    }
    if (!total) {
      const probe = await fetch(media.url, { headers: { ...cdnHeaders, range: 'bytes=0-0' } }).catch(() => null);
      const cr = probe ? parseContentRange(probe.headers.get('content-range')) : null;
      if (cr?.total) {
        total = cr.total;
        type = audioContentType(media, probe.headers.get('content-type'));
      }
    }
    if (!total) throw httpError(502, 'Suno mengembalikan audio tanpa panjang.');
    return new Response(null, {
      status: 200,
      headers: {
        'content-type': type,
        'content-length': String(total),
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
        ...downloadHeaders,
      },
    });
  }

  const parsed = parseRequestRange(req.headers.get('range'));
  if (parsed === 'invalid') return range416(null);

  // Rentang suffix ("bytes=-N") butuh total lebih dulu (langka); jalur umum cukup satu fetch.
  let knownTotal = null;
  if (parsed && parsed.start === null) {
    const head = await fetch(media.url, { method: 'HEAD', headers: cdnHeaders }).catch(() => null);
    knownTotal = head?.ok ? Number(head.headers.get('content-length')) || null : null;
    if (!knownTotal) throw httpError(502, 'Suno mengembalikan audio tanpa panjang.');
  }

  const wantStart = parsed ? (parsed.start === null ? Math.max(0, knownTotal - parsed.end) : parsed.start) : 0;
  const reqEnd = parsed && parsed.start !== null ? parsed.end : null; // suffix: minta terbuka sampai akhir
  const blockStart = wantStart - (wantStart % 16);

  const upstream = await fetch(media.url, {
    headers: {
      ...cdnHeaders,
      ...(parsed || blockStart > 0 ? { range: `bytes=${blockStart}-${reqEnd ?? ''}` } : {}),
    },
  });
  if (upstream.status === 416) {
    const cr = parseContentRange(upstream.headers.get('content-range'));
    return range416(cr?.total || knownTotal);
  }
  if (!upstream.ok && upstream.status !== 206) {
    throw httpError(502, `CDN audio Suno mengembalikan error (${upstream.status}).`);
  }

  const buf = new Uint8Array(await upstream.arrayBuffer());
  const headers = {
    'content-type': audioContentType(media, upstream.headers.get('content-type')),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...downloadHeaders,
  };

  let total;
  let end;
  let encrypted;
  if (upstream.status === 206) {
    const cr = parseContentRange(upstream.headers.get('content-range'));
    if (!cr || cr.total === null) throw httpError(502, 'Suno mengembalikan rentang audio yang tidak valid.');
    if (cr.start !== blockStart) throw httpError(502, 'Suno mengembalikan rentang audio yang tidak selaras.');
    total = cr.total;
    end = reqEnd === null ? cr.end : Math.min(reqEnd, cr.end);
    if (wantStart >= total || end < wantStart) return range416(total);
    encrypted = buf;
  } else {
    // CDN mengabaikan Range: buffer utuh dipotong lokal ke rentang yang diminta.
    total = buf.length;
    end = reqEnd === null ? total - 1 : Math.min(reqEnd, total - 1);
    if (parsed && (wantStart >= total || end < wantStart)) return range416(total);
    encrypted = buf.slice(blockStart, end + 1);
  }

  const plain = await decryptSegment(rights, wantStart, end, encrypted);
  if (parsed) headers['content-range'] = `bytes ${wantStart}-${end}/${total}`;
  headers['content-length'] = String(plain.byteLength);
  return new Response(plain, { status: parsed ? 206 : 200, headers });
}
/* ---------- Unduhan (M4A saja; tanpa ffmpeg) ---------- */

const DOWNLOAD_FORMATS = ['m4a', 'mp3', 'wav', 'flac'];

async function handleDownload(req, url, id, env) {
  const format = (url.searchParams.get('format') || 'm4a').toLowerCase();
  if (!DOWNLOAD_FORMATS.includes(format)) {
    return jsonResponse(400, { error: 'Format tidak dikenal. Pilih m4a, mp3, wav, atau flac.' });
  }
  if (!UUID_RE.test(id)) return jsonResponse(400, { error: 'ID lagu tidak valid.' });
  if (format === 'm4a') return serveAudio(req, id, env, { download: true });
  if (req.method !== 'GET') return jsonResponse(405, { error: 'Method not allowed.' });
  return jsonResponse(501, { error: 'Konversi format ini membutuhkan ffmpeg di server.' });
}

/* ---------- Admin API ---------- */

async function handleAdminApi(req, url, env) {
  const segments = url.pathname.slice('/api/admin/'.length).split('/').filter(Boolean);
  const [resource, id] = segments;
  const origin = url.origin;

  if (req.method === 'GET' && resource === 'playlist') {
    const playlist = await readPlaylist(env, origin);
    if (!playlist) return jsonResponse(404, { error: 'Playlist tidak ditemukan atau tidak valid.' });
    return jsonResponse(200, playlist);
  }

  if (req.method === 'PUT' && resource === 'playlist') {
    const body = await readJsonBody(req);
    const playlist = await readPlaylist(env, origin);
    if (!playlist) return jsonResponse(404, { error: 'Playlist tidak ditemukan atau tidak valid.' });
    if (typeof body.name === 'string' && body.name.trim()) playlist.name = body.name.trim().slice(0, 120);
    if (typeof body.description === 'string') playlist.description = body.description.slice(0, 500);
    await writePlaylist(env, playlist);
    return jsonResponse(200, await readPlaylist(env, origin));
  }

  if (req.method === 'POST' && resource === 'pins') {
    const body = await readJsonBody(req);
    const pin = body?.adminPin;
    if (typeof pin !== 'string' || !/^[0-9]{4,10}$/.test(pin)) {
      return jsonResponse(400, { error: 'PIN harus terdiri dari 4 sampai 10 digit angka.' });
    }
    if (!env.PLAYLIST_KV) {
      return jsonResponse(501, { error: 'Penyimpanan KV belum dikonfigurasi di server ini.' });
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await pbkdf2Hash(pin, salt);
    await env.PLAYLIST_KV.put(
      'adminPin',
      JSON.stringify({ salt: bytesToB64Url(salt), hash: bytesToB64Url(hash), iter: PIN_ITERATIONS })
    );
    return jsonResponse(200, { ok: true });
  }

  if (req.method === 'POST' && resource === 'playlist' && id === 'tracks') {
    const body = await readJsonBody(req);
    const input = body.suno || body.sunoUrl || body.url || '';
    let sunoId = extractTrackId(input);
    let canonicalSongUrl = '';
    if (!sunoId) {
      const resolved = await resolveShortTrack(input, env);
      if (resolved) {
        sunoId = resolved.id;
        canonicalSongUrl = resolved.canonical;
      }
    }
    if (!sunoId) {
      return jsonResponse(400, {
        error: 'Tempel URL lagu Suno, misalnya https://suno.com/song/… atau https://suno.com/s/…',
      });
    }
    const playlist = await readPlaylist(env, origin);
    if (!playlist) return jsonResponse(404, { error: 'Playlist tidak ditemukan atau tidak valid.' });
    if (playlist.tracks.some((t) => String(t.id).toLowerCase() === sunoId)) {
      return jsonResponse(409, { error: 'Lagu ini sudah ada di playlist.' });
    }
    const track = normalizeTrack(await getClip(sunoId, env));
    // Kode pendek palsu di-redirect Suno ke lagu error "Page Not Found" — jangan tambahkan.
    if (canonicalSongUrl && track.title === 'Page Not Found') {
      return jsonResponse(400, { error: 'Tautan pendek tidak mengarah ke lagu yang valid.' });
    }
    if (canonicalSongUrl) track.songUrl = canonicalSongUrl;
    playlist.tracks.unshift(track);
    if (!playlist.image) playlist.image = track.image || '';
    await writePlaylist(env, playlist);
    clipCache.delete(sunoId);
    return jsonResponse(201, track);
  }

  if (req.method === 'DELETE' && resource === 'playlist' && id === 'tracks' && segments[2]) {
    const playlist = await readPlaylist(env, origin);
    if (!playlist) return jsonResponse(404, { error: 'Playlist tidak ditemukan atau tidak valid.' });
    const trackId = decodeURIComponent(segments[2]).toLowerCase();
    playlist.tracks = playlist.tracks.filter((t) => String(t.id).toLowerCase() !== trackId);
    await writePlaylist(env, playlist);
    return jsonResponse(200, { ok: true });
  }

  return jsonResponse(404, { error: 'Endpoint tidak diketahui.' });
}

async function handleAdminLogin(req, env) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return jsonResponse(400, { error: 'Body tidak valid.' });
  }
  if (body && (await verifyAdminPin(env, body.pin))) {
    const value = await makeSessionValue(env);
    return jsonResponse(
      200,
      { ok: true },
      { 'set-cookie': `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax` }
    );
  }
  return jsonResponse(401, { error: 'PIN salah.' });
}

function handleAdminLogout() {
  return jsonResponse(
    200,
    { ok: true },
    { 'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` }
  );
}

function serveAdminAsset(req, env) {
  if (env.ASSETS) return env.ASSETS.fetch(new Request(new URL('/admin.html', req.url)));
  return textResponse(404, 'admin.html tidak tersedia di deploy ini.');
}

/* ---------- Router ---------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method;
    try {
      if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(method)) {
        return jsonResponse(405, { error: 'Method not allowed.' });
      }

      if (url.pathname === '/api/health') return jsonResponse(200, { ok: true });

      if (url.pathname === '/api/config') {
        if (method !== 'GET') return jsonResponse(405, { error: 'Method not allowed.' });
        return jsonResponse(200, readConfig(env));
      }

      if (url.pathname === '/api/playlist') {
        if (method !== 'GET') return jsonResponse(405, { error: 'Method not allowed.' });
        const playlist = await readPlaylist(env, url.origin);
        if (!playlist) return jsonResponse(404, { error: 'Playlist tidak ditemukan.' });
        return jsonResponse(200, playlist);
      }

      if (url.pathname === '/api/presence') return await handlePresence(request, env);

      if (url.pathname === '/api/stats') {
        if (method !== 'GET') return jsonResponse(405, { error: 'Method not allowed.' });
        return jsonResponse(200, visitorStats(await loadVisitors(env)));
      }

      if (url.pathname.startsWith('/api/audio/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/audio/'.length)).replace(/\.\w+$/, '');
        return await serveAudio(request, id, env);
      }

      if (url.pathname.startsWith('/api/download/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/download/'.length)).replace(/\.\w+$/, '');
        return await handleDownload(request, url, id, env);
      }

      // ---------- Admin: halaman di /nugaduhna (alias /admin.html) ----------
      if (
        url.pathname === ADMIN_PATH ||
        url.pathname.startsWith(`${ADMIN_PATH}/`) ||
        url.pathname === '/admin.html'
      ) {
        if (method === 'POST' && url.pathname === `${ADMIN_PATH}/login`) return await handleAdminLogin(request, env);
        if (method === 'POST' && url.pathname === `${ADMIN_PATH}/logout`) return handleAdminLogout();
        if (url.pathname === `${ADMIN_PATH}/login`) return serveAdminAsset(request, env);
        if (!(await isAdmin(request, env))) {
          return Response.redirect(new URL(`${ADMIN_PATH}/login`, request.url), 302);
        }
        return serveAdminAsset(request, env);
      }

      if (url.pathname.startsWith('/api/admin/')) {
        if (!(await isAdmin(request, env))) return jsonResponse(401, { error: 'Login admin diperlukan.' });
        return await handleAdminApi(request, url, env);
      }

      if (env.ASSETS) return env.ASSETS.fetch(request);
      return jsonResponse(404, { error: 'Not found.' });
    } catch (err) {
      const status = err?.status || 500;
      if (status === 500) console.error(err);
      const message =
        status === 500 ? 'Terjadi kesalahan di server. Periksa log untuk detailnya.' : err.message;
      return jsonResponse(status, { error: message });
    }
  },
};
