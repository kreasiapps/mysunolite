#!/usr/bin/env node
'use strict';

/**
 * Suno Player Lite — pemutar audio dengan satu playlist utama.
 *
 * Server hanya melayani:
 *   - halaman pemutar (index.html) dan halaman admin minimal (/nugaduhna)
 *   - GET /api/playlist            satu playlist utama dari playlist.json
 *   - GET /api/audio/<clipId>      streaming audio Suno (dengan dekripsi)
 *   - GET /api/download/<clipId>   unduhan: m4a langsung, mp3/wav/flac via ffmpeg
 *   - API admin untuk mengkurasi playlist (tambah/hapus lagu, ubah nama)
 *
 * Audio Suno baru terenkripsi AES-128-CTR; kunci & IV-nya dibungkus
 * AES-256-GCM. Server meminta kunci ke endpoint rights Suno, membuka
 * bungkusnya, lalu mendekripsi audio saat streaming (dengan dukungan
 * HTTP Range agar seek berfungsi). Audio TIDAK disimpan ke disk dan
 * tidak ada cache offline di browser.
 */

const http = require('node:http');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = __dirname;
const INDEX = path.join(ROOT, 'public', 'index.html');
const ADMIN_HTML = path.join(ROOT, 'public', 'admin.html');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const PLAYLIST_FILE = path.join(ROOT, 'public', 'playlist.json');
const VISITORS_FILE = path.join(ROOT, 'visitors.json');
// Override PIN admin lama (admin-pins.json) tetap dibaca agar PIN yang
// pernah diganti dari panel lama tidak terkunci setelah upgrade ke Lite.
const PIN_OVERRIDES_FILE = path.join(ROOT, 'admin-pins.json');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const SUNO_TOKEN = process.env.SUNO_TOKEN || '';
const CLIP_BASE = 'https://studio-api.prod.suno.com/api/clip';
const RIGHTS_URL = 'https://studio-api.prod.suno.com/api/mango/rights';
const CLIP_TTL = 10 * 60 * 1000;
const RIGHTS_TTL = 20 * 60 * 1000; // kunci hak hanya di memori server
const ADMIN_PATH = '/nugaduhna';
const SESSION_COOKIE = 'sp_admin';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_ADMIN_PIN = process.env.ADMIN_PIN || '123456';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// ffmpeg hanya dipakai untuk konversi unduhan mp3/wav/flac; m4a tidak membutuhkannya.
const ffmpegAvailable = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
})();

const defaultConfig = { appName: 'Suno Player', themeColor: '#ea580c' };
const sessions = new Map(); // sessionId -> { at }
const clipCache = new Map();
const rightsCache = new Map();

/* ---------- File JSON ---------- */

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fsSync.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readAppConfig() {
  const config = readJsonFile(CONFIG_FILE, {});
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('config.json harus berisi objek.');
  }
  const merged = { ...defaultConfig, ...config };
  if (typeof merged.appName !== 'string' || !merged.appName.trim()) merged.appName = defaultConfig.appName;
  if (!/^#[0-9a-f]{6}$/i.test(merged.themeColor || '')) merged.themeColor = defaultConfig.themeColor;
  return { appName: merged.appName, themeColor: merged.themeColor, ffmpegAvailable };
}

function writeJsonFile(file, value) {
  fsSync.writeFileSync(file, JSON.stringify(value, null, 2));
}

/* ---------- Pengunjung ---------- */

const VISITOR_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const ONLINE_WINDOW_MS = 90 * 1000;

function hashClientId(clientId) {
  return crypto.createHash('sha256').update(clientId).digest('hex');
}

function readVisitors() {
  const data = readJsonFile(VISITORS_FILE, {});
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const visitors = {};
  for (const [hash, seenAt] of Object.entries(data)) {
    const ts = Number(seenAt);
    if (/^[0-9a-f]{64}$/.test(hash) && Number.isFinite(ts)) visitors[hash] = ts;
  }
  return visitors;
}

function visitorStats(visitors, now = Date.now()) {
  let onlineNow = 0;
  for (const seenAt of Object.values(visitors)) {
    if (now - seenAt < ONLINE_WINDOW_MS) onlineNow++;
  }
  return { totalVisitors: Object.keys(visitors).length, onlineNow };
}

function readPlaylist() {
  const playlist = readJsonFile(PLAYLIST_FILE, null);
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

/* ---------- Admin: PIN & sesi ---------- */

function readPinOverrides() {
  try {
    const overrides = JSON.parse(fsSync.readFileSync(PIN_OVERRIDES_FILE, 'utf8'));
    const record = overrides && overrides.adminPin;
    if (record && /^[0-9a-f]{32}$/i.test(record.salt || '') && /^[0-9a-f]{128}$/i.test(record.hash || '')) {
      return { adminPin: record };
    }
  } catch {
    /* file tidak ada / tidak valid: pakai PIN dari environment */
  }
  return {};
}

let pinOverrides = readPinOverrides();

function adminPinMatches(candidate) {
  if (typeof candidate !== 'string') return false;
  if (pinOverrides.adminPin) {
    const salt = Buffer.from(pinOverrides.adminPin.salt, 'hex');
    const expected = Buffer.from(pinOverrides.adminPin.hash, 'hex');
    const actual = crypto.scryptSync(candidate, salt, expected.length);
    return crypto.timingSafeEqual(actual, expected);
  }
  const provided = Buffer.from(candidate);
  const configured = Buffer.from(DEFAULT_ADMIN_PIN);
  return provided.length === configured.length && crypto.timingSafeEqual(provided, configured);
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  return {
    salt: salt.toString('hex'),
    hash: crypto.scryptSync(pin, salt, 64).toString('hex'),
  };
}

function writePrivateJsonFile(file, value) {
  const temporaryFile = `${file}.${process.pid}.tmp`;
  try {
    fsSync.writeFileSync(temporaryFile, JSON.stringify(value, null, 2), { mode: 0o600 });
    fsSync.chmodSync(temporaryFile, 0o600);
    fsSync.renameSync(temporaryFile, file);
  } catch (error) {
    try {
      fsSync.unlinkSync(temporaryFile);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') console.error('Gagal membersihkan berkas PIN sementara:', cleanupError);
    }
    throw error;
  }
}

function sessionIdOf(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
  return match ? match[1] : null;
}

function isAdmin(req) {
  const id = sessionIdOf(req);
  return Boolean(id && sessions.has(id));
}

function makeSession() {
  const id = crypto.randomBytes(16).toString('hex');
  sessions.set(id, { at: Date.now() });
  return id;
}

function setSessionCookie(res, sessionId, clear = false) {
  res.setHeader(
    'set-cookie',
    clear
      ? `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`
      : `${SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; SameSite=Lax`
  );
}

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of sessions) {
    if (now - entry.at > SESSION_TTL) sessions.delete(id);
  }
  for (const store of [clipCache, rightsCache]) {
    for (const [key, value] of store) {
      if (value.expires <= now) store.delete(key);
    }
  }
}, 10 * 60 * 1000).unref();

/* ---------- HTTP helpers ---------- */

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function serveFile(req, res, filePath, contentType) {
  try {
    const content = await fs.readFile(filePath);
    res.writeHead(200, {
      'content-type': contentType,
      'cache-control': 'no-cache',
      'content-length': content.length,
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  } catch {
    sendText(res, 404, 'File not found.');
  }
}

async function readJsonBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      else if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, 'Data terlalu besar.'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(httpError(400, 'Body tidak valid.'));
      }
    });
    req.on('error', reject);
  });
}

/* ---------- Suno: metadata lagu ---------- */

function sunoHeaders(extra = {}) {
  const headers = {
    accept: 'application/json',
    'accept-language': 'en-US,en;q=0.9',
    'user-agent': UA,
    origin: 'https://suno.com',
    referer: 'https://suno.com/',
    ...extra,
  };
  if (SUNO_TOKEN) headers.authorization = `Bearer ${SUNO_TOKEN}`;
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
async function resolveShortTrack(input) {
  const code = extractShortCode(input);
  if (!code) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const shortUrl = `https://suno.com/s/${encodeURIComponent(code)}`;
    const headers = sunoHeaders({ accept: 'text/html,*/*' });
    const uuidFrom = (value) =>
      ((value || '').match(/\/song\/([^/?#]+)/i)?.[1] || '').match(UUID_RE)?.[0] || null;

    // HEAD dulu: cukup untuk mengikuti redirect tanpa badan respons.
    // (Jangan body.cancel(): undici Node 18 crash saat stream dibatalkan di tengah.)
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
    addedAt: new Date().toISOString(), // ditimpa pemanggil bila perlu
  };
}

async function getClip(id) {
  const cached = clipCache.get(id);
  if (cached && cached.expires > Date.now()) return cached.data;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`${CLIP_BASE}/${encodeURIComponent(id)}`, {
      headers: sunoHeaders(),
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
    return clip;
  } catch (err) {
    if (err.name === 'AbortError') throw httpError(504, 'Suno terlalu lama membalas untuk lagu ini.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Suno: dekripsi audio ---------- */

// Audio Suno baru disimpan sebagai m4a/opus terenkripsi AES-128-CTR.
// Kunci & IV dibungkus AES-256-GCM dengan SHA-256(token glt) sebagai kunci.
function unwrapRightsBlob(blob, glt, id) {
  const buf = Buffer.from(blob, 'base64');
  if (buf.length < 28) throw new Error('Payload rights terlalu pendek.');
  const wrappingKey = crypto.createHash('sha256').update(glt).digest();
  const decipher = crypto.createDecipheriv('aes-256-gcm', wrappingKey, buf.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]);
}

function ctrAlgorithm(key) {
  if (key.length === 16) return 'aes-128-ctr';
  if (key.length === 24) return 'aes-192-ctr';
  if (key.length === 32) return 'aes-256-ctr';
  throw new Error(`Panjang kunci tidak didukung: ${key.length}`);
}

// AES-CTR menganggap IV sebagai penghitung blok 128-bit big-endian.
// Untuk mendekripsi rentang di tengah file, majukan penghitung per blok.
function addToCounter(iv, blocks) {
  const max = (1n << 128n) - 1n;
  let value = BigInt(`0x${iv.toString('hex')}`);
  value = (value + BigInt(blocks)) & max;
  return Buffer.from(value.toString(16).padStart(32, '0'), 'hex');
}

function createStreamDecipher(key, iv, start) {
  const block = Math.floor(start / 16);
  return crypto.createDecipheriv(ctrAlgorithm(key), key, addToCounter(iv, block));
}

function decryptBuffer(key, iv, start, end, encrypted) {
  const blockStart = start - (start % 16);
  const decipher = createStreamDecipher(key, iv, blockStart);
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return plain.subarray(start - blockStart, end - blockStart + 1);
}

async function getRights(id) {
  const cached = rightsCache.get(id);
  if (cached && cached.expires > Date.now()) return cached;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(RIGHTS_URL, {
      method: 'POST',
      headers: sunoHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ content_params: { content_id: id, content_type: 'clip' } }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || !data.key || !data.iv || !data.glt) return null;
    const key = unwrapRightsBlob(data.key, data.glt, id);
    const iv = unwrapRightsBlob(data.iv, data.glt, id);
    if (iv.length !== 16) return null;
    const entry = { key, iv, expires: Date.now() + RIGHTS_TTL };
    rightsCache.set(id, entry);
    return entry;
  } catch (err) {
    if (err.name === 'AbortError') return null;
    throw err;
  } finally {
    clearTimeout(timer);
  }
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

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value || '').trim());
  if (!match) return null;
  const total = match[3] === '*' ? null : Number(match[3]);
  return { start: Number(match[1]), end: Number(match[2]), total };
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

async function streamDecrypted(req, res, upstream, key, iv, start, end, total, contentType, extraHeaders = {}) {
  const length = end - start + 1;
  const partial = Boolean(req.headers.range);
  const headers = {
    'content-type': contentType,
    'content-length': length,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...extraHeaders,
  };
  if (partial) headers['content-range'] = `bytes ${start}-${end}/${total}`;

  if (req.method === 'HEAD') {
    res.writeHead(partial ? 206 : 200, headers);
    res.end();
    return;
  }

  res.writeHead(partial ? 206 : 200, headers);

  const decipher = createStreamDecipher(key, iv, start);
  const skip = start % 16;
  try {
    if (skip > 0) decipher.update(Buffer.alloc(skip)); // bakar keystream awal
    for await (const chunk of Readable.fromWeb(upstream.body)) {
      const out = decipher.update(chunk);
      if (out.length && !res.write(out)) await once(res, 'drain');
    }
    const tail = decipher.final();
    if (tail.length) res.end(tail);
    else res.end();
  } catch (err) {
    if (!res.headersSent) sendJson(res, 502, { error: 'Lagu ini gagal didekripsi.' });
    else res.destroy(err);
  }
}

async function serveAudio(req, res, id, { download = false } = {}) {
  if (!UUID_RE.test(id)) {
    sendJson(res, 400, { error: 'ID lagu tidak valid.' });
    return;
  }

  const clip = await getClip(id);
  const media = pickMedia(clip);
  if (!media) throw httpError(404, 'Lagu ini tidak memiliki audio yang tersedia.');
  const downloadHeaders = download
    ? { 'content-disposition': downloadDisposition(clip.title, 'm4a'), 'cache-control': 'no-store' }
    : {};

  const rights = await getRights(id);
  if (!rights) {
    // Lagu lama yang tidak terenkripsi: alihkan langsung ke CDN Suno,
    // kecuali untuk unduhan — file harus diteruskan dengan disposition.
    const looksEncrypted = /opus|m4a|mp4/i.test(String(media.content_type || ''));
    if (looksEncrypted) {
      throw httpError(502, 'Suno tidak memberikan kunci pemutaran untuk lagu ini. Coba lagi sebentar.');
    }
    if (!download) {
      res.writeHead(302, { location: media.url, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    const upstream = await fetch(media.url, {
      headers: { 'user-agent': UA, referer: 'https://suno.com/' },
    });
    if (!upstream.ok) throw httpError(502, `CDN audio Suno mengembalikan error (${upstream.status}).`);
    res.writeHead(200, {
      ...downloadHeaders,
      'content-type': audioContentType(media, upstream.headers.get('content-type')),
    });
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return;
    }
    const body = Readable.fromWeb(upstream.body);
    body.on('error', (err) => {
      if (res.headersSent) res.destroy(err);
      else sendJson(res, 502, { error: 'Audio gagal diteruskan.' });
    });
    body.pipe(res);
    return;
  }

  if (req.method === 'HEAD') {
    const head = await fetch(media.url, {
      method: 'HEAD',
      headers: { 'user-agent': UA, referer: 'https://suno.com/' },
    });
    const total = Number(head.headers.get('content-length'));
    const headers = {
      'content-type': audioContentType(media, head.headers.get('content-type')),
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      ...downloadHeaders,
    };
    if (Number.isFinite(total) && total > 0) headers['content-length'] = total;
    res.writeHead(head.ok ? 200 : 502, headers);
    res.end();
    return;
  }

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  const headers = {
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
    'user-agent': UA,
    referer: 'https://suno.com/',
  };
  const requested = parseRequestRange(req.headers.range);
  if (requested === 'invalid') {
    res.writeHead(416, { 'content-range': 'bytes */*' });
    res.end();
    return;
  }
  if (requested && req.headers.range) headers.range = req.headers.range;

  const upstream = await fetch(media.url, { headers, signal: controller.signal });

  if (upstream.status === 416) {
    res.writeHead(416, {
      'content-range': upstream.headers.get('content-range') || 'bytes */*',
      'accept-ranges': 'bytes',
    });
    res.end();
    return;
  }
  if (!upstream.ok && upstream.status !== 206) {
    throw httpError(502, `CDN audio Suno mengembalikan error (${upstream.status}).`);
  }

  const contentType = audioContentType(media, upstream.headers.get('content-type'));

  if (upstream.status === 206) {
    const range = parseContentRange(upstream.headers.get('content-range'));
    if (!range || range.total === null) throw httpError(502, 'Suno mengembalikan rentang audio yang tidak valid.');
    await streamDecrypted(req, res, upstream, rights.key, rights.iv, range.start, range.end, range.total, contentType, downloadHeaders);
    return;
  }

  // CDN mengabaikan Range (langka). Buffer keseluruhan lalu potong lokal.
  const total = Number(upstream.headers.get('content-length'));
  if (!Number.isFinite(total) || total <= 0) throw httpError(502, 'Suno mengembalikan audio tanpa panjang.');

  if (requested) {
    const start = requested.start === null ? Math.max(0, total - Number(requested.end)) : requested.start;
    const end = requested.start === null ? total - 1 : Math.min(requested.end ?? total - 1, total - 1);
    if (start >= total || end < start) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      res.end();
      return;
    }
    const whole = Buffer.from(await upstream.arrayBuffer());
    if (whole.length !== total) throw httpError(502, 'Audio Suno terpotong saat diterima.');
    const blockStart = start - (start % 16);
    const plain = decryptBuffer(rights.key, rights.iv, start, end, whole.subarray(blockStart, end + 1));
    res.writeHead(206, {
      'content-type': contentType,
      'content-length': plain.length,
      'content-range': `bytes ${start}-${end}/${total}`,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      ...downloadHeaders,
    });
    res.end(req.method === 'HEAD' ? undefined : plain);
    return;
  }

  await streamDecrypted(req, res, upstream, rights.key, rights.iv, 0, total - 1, total, contentType, downloadHeaders);
}

/* ---------- Unduhan ---------- */

const DOWNLOAD_FORMATS = {
  m4a: { type: 'audio/mp4', ext: 'm4a' },
  mp3: { type: 'audio/mpeg', ext: 'mp3', args: ['-codec:a', 'libmp3lame', '-b:a', '192k'] },
  wav: { type: 'audio/wav', ext: 'wav', args: ['-codec:a', 'pcm_s16le'] },
  flac: { type: 'audio/flac', ext: 'flac', args: ['-codec:a', 'flac'] },
};

async function handleDownload(req, res, url, id) {
  const format = (url.searchParams.get('format') || 'm4a').toLowerCase();
  const spec = DOWNLOAD_FORMATS[format];
  if (!spec) {
    sendJson(res, 400, { error: 'Format tidak dikenal. Pilih m4a, mp3, wav, atau flac.' });
    return;
  }
  if (!UUID_RE.test(id)) {
    sendJson(res, 400, { error: 'ID lagu tidak valid.' });
    return;
  }
  if (format === 'm4a') {
    await serveAudio(req, res, id, { download: true });
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }
  if (!ffmpegAvailable) {
    sendJson(res, 501, { error: 'Konversi format ini membutuhkan ffmpeg di server.' });
    return;
  }

  const clip = await getClip(id);
  // Ambil audio yang sudah didekripsi lewat endpoint streaming sendiri (loopback),
  // lalu konversi sambil mengalir — tidak ada file perantara di disk.
  const upstream = await fetch(`http://127.0.0.1:${PORT}/api/audio/${encodeURIComponent(id)}`);
  if (!upstream.ok || !upstream.body) throw httpError(502, 'Audio sumber gagal diambil untuk dikonversi.');

  res.writeHead(200, {
    'content-type': spec.type,
    'content-disposition': downloadDisposition(clip.title, spec.ext),
    'cache-control': 'no-store',
  });

  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn',
    ...spec.args, '-f', spec.ext, 'pipe:1',
  ]);
  let killed = false;
  const kill = () => {
    if (!killed) {
      killed = true;
      try { ffmpeg.kill('SIGKILL'); } catch { /* sudah berakhir */ }
    }
  };
  const source = Readable.fromWeb(upstream.body);
  source.on('error', (err) => {
    console.error('Stream audio sumber gagal:', err.message);
    kill();
    if (!res.writableEnded) res.destroy(err);
  });
  res.on('close', () => {
    kill();
    source.destroy();
  });
  ffmpeg.on('error', (err) => {
    console.error('ffmpeg gagal:', err.message);
    kill();
    if (!res.writableEnded) res.destroy(err);
  });
  ffmpeg.on('close', (code) => {
    if (code !== 0 && !res.writableEnded) res.destroy(new Error(`ffmpeg keluar dengan kode ${code}`));
  });
  ffmpeg.stdin.on('error', () => kill());
  ffmpeg.stdout.on('error', (err) => {
    if (!res.writableEnded) res.destroy(err);
  });
  ffmpeg.stdout.pipe(res);
  source.pipe(ffmpeg.stdin);
}

/* ---------- Admin API ---------- */

async function handleAdminApi(req, res, url) {
  const segments = url.pathname.slice('/api/admin/'.length).split('/').filter(Boolean);
  const [resource, id] = segments;

  if (req.method === 'GET' && resource === 'playlist') {
    const playlist = readPlaylist();
    if (!playlist) {
      sendJson(res, 404, { error: 'playlist.json tidak ditemukan atau tidak valid.' });
      return;
    }
    sendJson(res, 200, playlist);
    return;
  }

  if (req.method === 'PUT' && resource === 'playlist') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message || 'Body tidak valid.' });
      return;
    }
    const playlist = readPlaylist();
    if (!playlist) {
      sendJson(res, 404, { error: 'playlist.json tidak ditemukan atau tidak valid.' });
      return;
    }
    if (typeof body.name === 'string' && body.name.trim()) playlist.name = body.name.trim().slice(0, 120);
    if (typeof body.description === 'string') playlist.description = body.description.slice(0, 500);
    writeJsonFile(PLAYLIST_FILE, playlist);
    sendJson(res, 200, playlist);
    return;
  }

  if (req.method === 'POST' && resource === 'pins') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message || 'Body tidak valid.' });
      return;
    }
    const pin = body && body.adminPin;
    if (typeof pin !== 'string' || !/^[0-9]{4,10}$/.test(pin)) {
      sendJson(res, 400, { error: 'PIN harus terdiri dari 4 sampai 10 digit angka.' });
      return;
    }
    const next = { ...pinOverrides, adminPin: hashPin(pin) };
    writePrivateJsonFile(PIN_OVERRIDES_FILE, next);
    pinOverrides = next;
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && resource === 'playlist' && id === 'tracks') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message || 'Body tidak valid.' });
      return;
    }
    const input = body.suno || body.sunoUrl || body.url || '';
    let sunoId = extractTrackId(input);
    let canonicalSongUrl = '';
    if (!sunoId) {
      const resolved = await resolveShortTrack(input);
      if (resolved) {
        sunoId = resolved.id;
        canonicalSongUrl = resolved.canonical;
      }
    }
    if (!sunoId) {
      sendJson(res, 400, { error: 'Tempel URL lagu Suno, misalnya https://suno.com/song/… atau https://suno.com/s/…' });
      return;
    }
    const playlist = readPlaylist();
    if (!playlist) {
      sendJson(res, 404, { error: 'playlist.json tidak ditemukan atau tidak valid.' });
      return;
    }
    if (playlist.tracks.some((t) => String(t.id).toLowerCase() === sunoId)) {
      sendJson(res, 409, { error: 'Lagu ini sudah ada di playlist.' });
      return;
    }
    let track;
    try {
      track = normalizeTrack(await getClip(sunoId));
    } catch (err) {
      sendJson(res, err.status || 502, { error: err.message || 'Gagal mengambil lagu dari Suno.' });
      return;
    }
    // Kode pendek palsu di-redirect Suno ke lagu error "Page Not Found" — jangan tambahkan.
    if (canonicalSongUrl && track.title === 'Page Not Found') {
      sendJson(res, 400, { error: 'Tautan pendek tidak mengarah ke lagu yang valid.' });
      return;
    }
    if (canonicalSongUrl) track.songUrl = canonicalSongUrl;
    // Lagu baru ditaruh di paling atas (terbaru dulu).
    playlist.tracks.unshift(track);
    if (!playlist.image) playlist.image = track.image || '';
    writeJsonFile(PLAYLIST_FILE, playlist);
    clipCache.delete(sunoId);
    sendJson(res, 201, track);
    return;
  }

  if (req.method === 'DELETE' && resource === 'playlist' && id === 'tracks' && segments[2]) {
    const playlist = readPlaylist();
    if (!playlist) {
      sendJson(res, 404, { error: 'playlist.json tidak ditemukan atau tidak valid.' });
      return;
    }
    const trackId = decodeURIComponent(segments[2]).toLowerCase();
    playlist.tracks = playlist.tracks.filter((t) => String(t.id).toLowerCase() !== trackId);
    writeJsonFile(PLAYLIST_FILE, playlist);
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: 'Endpoint tidak diketahui.' });
}

async function handleAdminLogin(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: 'Body tidak valid.' });
    return;
  }
  if (body && adminPinMatches(body.pin)) {
    setSessionCookie(res, makeSession());
    sendJson(res, 200, { ok: true });
  } else {
    sendJson(res, 401, { error: 'PIN salah.' });
  }
}

async function handleAdminLogout(req, res) {
  const sessionId = sessionIdOf(req);
  if (sessionId) sessions.delete(sessionId);
  setSessionCookie(res, null, true);
  sendJson(res, 200, { ok: true });
}

/* ---------- Router ---------- */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendText(res, 400, 'Bad request.');
    return;
  }

  if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(req.method)) {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      await serveFile(req, res, INDEX, 'text/html; charset=utf-8');
      return;
    }

    if (url.pathname === '/api/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === '/api/config') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
      sendJson(res, 200, readAppConfig());
      return;
    }

    if (url.pathname === '/api/playlist') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
      const playlist = readPlaylist();
      if (!playlist) {
        sendJson(res, 404, { error: 'Playlist tidak ditemukan.' });
        return;
      }
      sendJson(res, 200, playlist);
      return;
    }

    if (url.pathname === '/api/presence') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req, 4096);
      } catch (err) {
        sendJson(res, err.status || 400, { error: err.message || 'Body tidak valid.' });
        return;
      }
      const clientId = body && body.clientId;
      if (typeof clientId !== 'string' || !UUID_RE.test(clientId)) {
        sendJson(res, 400, { error: 'ID pengunjung tidak valid.' });
        return;
      }
      const now = Date.now();
      const visitors = readVisitors();
      visitors[hashClientId(clientId)] = now;
      for (const [hash, seenAt] of Object.entries(visitors)) {
        if (now - seenAt > VISITOR_RETENTION_MS) delete visitors[hash];
      }
      writeJsonFile(VISITORS_FILE, visitors);
      sendJson(res, 200, visitorStats(visitors, now));
      return;
    }

    if (url.pathname === '/api/stats') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }
      sendJson(res, 200, visitorStats(readVisitors()));
      return;
    }

    if (url.pathname.startsWith('/api/audio/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/audio/'.length)).replace(/\.\w+$/, '');
      await serveAudio(req, res, id);
      return;
    }

    if (url.pathname.startsWith('/api/download/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/download/'.length)).replace(/\.\w+$/, '');
      await handleDownload(req, res, url, id);
      return;
    }

    // ---------- Admin: halaman di /nugaduhna ----------
    if (url.pathname === ADMIN_PATH || url.pathname.startsWith(`${ADMIN_PATH}/`) || url.pathname === '/admin.html') {
      if (req.method === 'POST' && url.pathname === `${ADMIN_PATH}/login`) {
        await handleAdminLogin(req, res);
        return;
      }
      if (req.method === 'POST' && url.pathname === `${ADMIN_PATH}/logout`) {
        await handleAdminLogout(req, res);
        return;
      }
      if (url.pathname === `${ADMIN_PATH}/login`) {
        await serveFile(req, res, ADMIN_HTML, 'text/html; charset=utf-8');
        return;
      }
      if (!isAdmin(req)) {
        res.writeHead(302, { location: `${ADMIN_PATH}/login`, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      await serveFile(req, res, ADMIN_HTML, 'text/html; charset=utf-8');
      return;
    }

    if (url.pathname.startsWith('/api/admin/')) {
      if (!isAdmin(req)) {
        sendJson(res, 401, { error: 'Login admin diperlukan.' });
        return;
      }
      await handleAdminApi(req, res, url);
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  } catch (err) {
    const status = err.status || 500;
    const message = status === 500 ? 'Terjadi kesalahan di server. Periksa terminal untuk detailnya.' : err.message;
    if (status === 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: message });
    else res.destroy(err);
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Suno Player Lite is running');
  console.log(`  → http://localhost:${PORT}`);
  console.log(`  → Admin: http://localhost:${PORT}${ADMIN_PATH}`);
  console.log('');
  console.log(`  Private tracks: ${SUNO_TOKEN ? 'SUNO_TOKEN set' : 'no SUNO_TOKEN set (public tracks only)'}`);
  console.log(`  Download MP3/WAV/FLAC: ${ffmpegAvailable ? 'ffmpeg tersedia' : 'ffmpeg tidak ditemukan (hanya M4A)'}`);
  console.log('');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try: PORT=3001 npm start`);
    process.exit(1);
  }
  throw err;
});
