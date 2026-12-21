// Load .env before anything else: ./data-dir reads DATA_DIR and ./auth reads
// DRIVE_PASSWORD / DRIVE_SECRET at require time, so a later call would be too
// late to matter. dotenv was already a declared dependency but never loaded,
// which is why a .env file used to be silently ignored.
require('dotenv').config();

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const archiver = require('archiver');
const { TelegramClient, Api } = require('telegram');
const bigInt = require('big-integer');
const { StringSession } = require('telegram/sessions');
const { ProxyNetSockets } = require('./proxy-socket'); // MTProto via HTTP CONNECT (TCP mentah diblokir sandbox)
const { computeCheck } = require('telegram/Password');
// Must be required before ./database — that module opens SQLite at require
// time, so the legacy-file migration has to have already finished.
const { dataDir } = require('./data-dir');
const db = require('./database');
const auth = require('./auth');
// Normalisation of the two media shapes a channel history returns. Kept in its
// own module so it can be unit-tested without standing up a server or a
// Telegram client — see the header there for why photos used to be skipped.
const { describeSyncMedia, floodWaitSeconds } = require('./sync-media');
const { pruneCacheDirectories } = require('./cache-policy');
// Throwaway mailbox (mail.tm). Own module for the same reason as sync-media:
// the shaping is pure and unit-testable without standing up a server.
const tempmail = require('./tempmail');

// Try to load Sharp for image compression
let sharp = null;
if (process.env.DISABLE_SHARP !== '1') {
  try {
    sharp = require('sharp');
    sharp.concurrency(1);
    sharp.cache({ memory: 16, files: 0, items: 10 });
    console.log('Sharp image processor loaded successfully.');
  } catch (err) {
    console.log('Sharp not available — image previews will serve original files. Install sharp for compression.');
  }
} else {
  console.log('Sharp disabled by configuration to reduce memory use.');
}

// null = belum diperiksa. Diisi sekali saat thumbnail video pertama diminta.
let ffmpegAvailable = null;

const app = express();
const PORT = process.env.SERVER_PORT || process.env.PORT || 3000;
const TRANSFER_WORKERS = Math.max(1, Number(process.env.TRANSFER_WORKERS) || 1);
const CACHE_MAX_BYTES = Math.max(1024 * 1024, Number(process.env.CACHE_MAX_BYTES) || 32 * 1024 * 1024);
const CACHE_MAX_AGE_MS = Math.max(60_000, Number(process.env.CACHE_MAX_AGE_MS) || 30 * 60 * 1000);
// Thumbnails are a few KB each and are what the grid needs on every visit.
// Sharing the original-file budget meant one 20 MB photo evicted 500 thumbs,
// so the next visit re-downloaded the whole grid from Telegram. On a 1 GB VPS
// 48 MB of thumbs is cheap and lasts a week.
const THUMB_MAX_BYTES = Math.max(4 * 1024 * 1024, Number(process.env.THUMB_MAX_BYTES) || 48 * 1024 * 1024);
const THUMB_MAX_AGE_MS = Math.max(60 * 60 * 1000, Number(process.env.THUMB_MAX_AGE_MS) || 7 * 24 * 60 * 60 * 1000);
// Batas 1 file = batas Telegram untuk sesi user biasa: 2 GiB
// (permintaan bolo 2026-12-21). File sebesar itu TIDAK bisa sekali kirim
// lewat jalur publik (Cloudflare free membatasi body per request dan relay
// punya timeout), jadi jalur resminya upload chunked paralel di bawah;
// endpoint sekali-kirim tetap ada untuk file kecil.
const MAX_UPLOAD_BYTES = Math.max(1024 * 1024, Number(process.env.MAX_UPLOAD_BYTES) || 2 * 1024 * 1024 * 1024);
// Potongan 2 MiB: head respons tiap potongan harus tiba sebelum timeout
// DO relay 25 dtk; 4 MiB di bawah beban paralel menembus batas itu dan
// menjadi 502 (teramati 2026-12-21). 2 MiB x paralel 4 tetap cepat.
const UPLOAD_CHUNK_BYTES = Math.max(256 * 1024, Number(process.env.UPLOAD_CHUNK_BYTES) || 2 * 1024 * 1024);

// dataDir is resolved once in ./data-dir (imported above) and defaults to
// ./data, matching the setup docs and the wizard. Set DATA_DIR to point it at a
// mounted volume instead.

// Middleware
// The hosting edge terminates TLS, so honour X-Forwarded-For for
// per-IP login throttling and Secure cookies.
app.set('trust proxy', 1);
app.use(express.json());

// Static shell files are compressed once in memory instead of pulling in a
// dependency. Brotli when the browser speaks it, gzip otherwise. Only the
// shell files are worth it — API JSON is small and media is already compact.
const staticDir = path.join(__dirname, 'public');
const gzipCache = new Map();
const GZIP_STATIC = new Set(['/index.html', '/css/nexus.css', '/js/app.js', '/favicon.svg', '/sw.js']);
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};
app.use((req, res, next) => {
  const rel = req.path === '/' ? '/index.html' : req.path;
  if (req.method !== 'GET' || !GZIP_STATIC.has(rel)) return next();
  const accept = req.headers['accept-encoding'] || '';
  const enc = /\bbr\b/i.test(accept) ? 'br' : /\bgzip\b/i.test(accept) ? 'gzip' : null;
  if (!enc) return next();
  const file = path.join(staticDir, rel);
  let stat;
  try { stat = fs.statSync(file); } catch { return next(); }
  const cacheKey = rel + ':' + enc;
  let entry = gzipCache.get(cacheKey);
  if (!entry || entry.mtime !== stat.mtimeMs) {
    const raw = fs.readFileSync(file);
    const body = enc === 'br'
      ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
      : zlib.gzipSync(raw, { level: 6 });
    entry = { mtime: stat.mtimeMs, body };
    gzipCache.set(cacheKey, entry);
  }
  res.setHeader('Content-Type', STATIC_TYPES[path.extname(rel)] || 'application/octet-stream');
  res.setHeader('Content-Encoding', enc);
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('Cache-Control',
    rel === '/index.html' || rel === '/sw.js' ? 'no-cache' : 'public, max-age=31536000, immutable');
  res.end(entry.body);
});

app.use(express.static(staticDir, {
  setHeaders(res, filePath) {
    res.setHeader('Cache-Control', /\.html$|\/sw\.js$/.test(filePath)
      ? 'no-cache'
      : /\.(css|js|svg|woff2?)$/.test(filePath)
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600');
  },
}));

// Public design system: readable page + the markdown it describes.
app.get('/design', (req, res) => res.sendFile(path.join(staticDir, 'design.html')));
app.get('/design.md', (req, res) => {
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'DESIGN.md'));
});

// Public API docs: cara upload (web / URL / API) + direct link buat bot/AI.
app.get('/api-docs', (req, res) => res.sendFile(path.join(staticDir, 'api-docs.html')));

// Halaman lihat API key: shell-nya publik, datanya dari endpoint
// terautentikasi di bawah gate, jadi key hanya tampil setelah login web.
app.get('/api-key', (req, res) => res.sendFile(path.join(staticDir, 'api-key.html')));

// ── Auth routes (must be registered before the /api gate) ──
app.post('/api/auth/login', auth.loginHandler);
app.post('/api/auth/logout', auth.logoutHandler);
app.get('/api/auth/status', auth.statusHandler);

// Settings status (read-only, used by the unauthenticated setup wizard to
// decide whether to show login or the Telegram setup flow — must not sit
// behind the auth gate, otherwise the wizard can never load.)
app.get('/api/settings/status', (req, res) => {
  res.json({
    configured: !!(config.apiId && config.apiHash && config.sessionString),
    apiId: config.apiId || '',
    apiIdSet: !!config.apiId,
    apiHashMasked: maskApiHash(config.apiHash),
    apiHashSet: !!config.apiHash,
    chatId: config.chatId || '',
    connected: client ? client.connected : false,
    sessionRevoked: telegramAuthState === 'revoked'
  });
});

// ── Gate: every other /api/* route requires a valid session ──
app.use('/api', auth.requireAuth);

// API key buat bot/AI agent: hanya untuk sesi login web (cookie),
// bukan untuk pemegang API key itu sendiri.
app.get('/api/settings/api-key', (req, res) => {
  const cookies = req.headers.cookie || '';
  if (!/(?:^|;\s*)drive_session=/.test(cookies)) {
    return res.status(403).json({ error: 'Login web dulu untuk melihat API key.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ apiKey: process.env.DRIVE_API_KEY || '' });
});

// Directories — media Turunan (cache, thumbnail, upload, temp) bisa dipisah
// dari volume lewat EPHEMERAL_CACHE=1. Kalau aktif, semuanya pindah ke /tmp
// (hilang saat restart, tidak menumpuk di disk). Yang tetap di volume hanya
// data kecil: config.json (sesi Telegram), metadata.db (SQLite), dan
// gramjs-localstorage.json. Isi berkas selalu diambil ulang dari Telegram.
const ephemeralBase = (() => {
  if (process.env.EPHEMERAL_CACHE !== '1') return null;
  const dir = path.join(require('os').tmpdir(), 'drive-ephemeral');
  console.log(`Ephemeral cache aktif: media tidak disimpan di volume (${dir})`);
  return dir;
})();
const tempDir = path.join(ephemeralBase || dataDir, 'temp');
const cacheDir = path.join(ephemeralBase || dataDir, 'cache');
const thumbDir = path.join(ephemeralBase || dataDir, 'thumbs');
const uploadDir = path.join(ephemeralBase || dataDir, 'uploads');
[tempDir, cacheDir, thumbDir, uploadDir].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });
if (ephemeralBase) {
  // Upload terputus pada proses lama bukan state; hapus staging agar tidak
  // memenuhi temporary disk setelah restart.
  for (const directory of [tempDir, uploadDir]) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch (err) {
      console.error(`Gagal membersihkan staging ${directory}:`, err.message);
    }
    fs.mkdirSync(directory, { recursive: true });
  }
}

// Multer
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, tempDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD_BYTES } });

// ============================================================
// CONFIGURATION
// ============================================================
const configPath = path.join(dataDir, 'config.json');
let config = { apiId: '', apiHash: '', sessionString: '', chatId: '' };

// Default built-in credentials if not provided by env or config.json
const DEFAULT_API_ID = '38434252';
const DEFAULT_API_HASH = '4d1c58e9b6bd0f94512e0f6d42351c28';
const DEFAULT_CHAT_ID = '-1004485942800';

function loadConfig() {
  // 1. Priority: Environment Variables (production)
  const envConfig = {
    apiId: process.env.API_ID || '',
    apiHash: process.env.API_HASH || '',
    sessionString: process.env.SESSION_STRING || '',
    chatId: process.env.CHAT_ID || ''
  };

  // 2. Fallback: config.json (local dev)
  let savedConfig = {};
  const configPath = path.join(dataDir, 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      savedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      console.error('Error reading config.json:', err.message);
    }
  }

  // Merge: env vars override saved config, fallback to default credentials
  config = {
    apiId: envConfig.apiId || savedConfig.apiId || DEFAULT_API_ID,
    apiHash: envConfig.apiHash || savedConfig.apiHash || DEFAULT_API_HASH,
    sessionString: envConfig.sessionString || savedConfig.sessionString || '',
    chatId: envConfig.chatId || savedConfig.chatId || DEFAULT_CHAT_ID
  };
  console.log('Configuration loaded (Env vars take priority).');
}
loadConfig();

// Global Telegram Client
let client = null;
let keepAliveInterval = null;
let sessionSaveInterval = null;
let isReconnecting = false;

// ── Telegram auth-key health ────────────────────────────────
// `client.connected` only tells us the TCP socket is up; it says nothing
// about whether Telegram still honours our auth key. A revoked key keeps
// connecting happily and then fails mid-upload with AUTH_KEY_UNREGISTERED,
// which is exactly how uploads broke silently. Track the real state here.
//   'ok'      — a request succeeded recently
//   'revoked' — Telegram rejected our key; only a fresh login fixes it
//   'unknown' — not yet proven either way
let telegramAuthState = config.sessionString ? 'unknown' : 'none';

const REVOCATION_PATTERN = /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/i;

function isRevocationError(err) {
  if (!err) return false;
  return REVOCATION_PATTERN.test(String(err.message || err.errorMessage || err));
}

const SESSION_REVOKED_MESSAGE =
  'Sesi Telegram sudah berakhir dan dicabut oleh Telegram. Buka Pengaturan, ' +
  'lalu hubungkan ulang akun Anda (login OTP) untuk memakai drive kembali.';

// Called from anywhere a Telegram request fails. Returns true when the
// failure was a revocation, so callers can answer 409 instead of 500.
function markRevokedIfNeeded(err, context) {
  if (!isRevocationError(err)) return false;
  if (telegramAuthState !== 'revoked') {
    telegramAuthState = 'revoked';
    if (keepAliveInterval) { clearInterval(keepAliveInterval); keepAliveInterval = null; }
    const detail = String(err.message || err);
    console.error(`Telegram session revoked (${context}): ${detail}`);
    try {
      db.logActivity('System', `Sesi Telegram dicabut (${context}): ${detail}. Login ulang diperlukan.`, 'error');
    } catch {}
  }
  return true;
}

// Temporary authentication sessions map.
// Entries hold a live TelegramClient, so abandoned logins must be reaped
// or they keep a connection open forever.
const activeAuths = new Map();
const AUTH_TTL_MS = 10 * 60 * 1000; // OTP codes expire well before this

setInterval(async () => {
  const now = Date.now();
  for (const [authId, entry] of activeAuths) {
    if (now - (entry.createdAt || 0) > AUTH_TTL_MS) {
      activeAuths.delete(authId);
      try { await entry.client?.disconnect(); } catch {}
      console.log(`Reaped abandoned auth session: ${authId}`);
    }
  }
}, 60 * 1000).unref();

// Upload progress map
const uploadProgress = new Map();

// directLink yang benar-benar bisa dibuka tanpa header: token bertanda
// tangan per-file (lihat auth.js), bukan API key mentah di URL.
function directLinkFor(req, fileKey) {
  const base = (process.env.PUBLIC_URL || '').replace(/\/$/, '')
    || (req ? `${req.protocol}://${req.get('host')}` : '');
  const { token, expiresAt } = auth.signDownloadToken(fileKey);
  return { directLink: `${base}/api/download/${fileKey}?t=${token}`, directLinkExpiresAt: new Date(expiresAt).toISOString() };
}

// Job upload latar (single-shot besar / upload-url / chunked): request HTTP
// hanya menunggu sebentar; bila belum selesai klien menerima 202 +
// statusUrl dan polling GET /api/upload-status/:id. Ini membunuh kelas bug
// lama: klien kena 502 timeout padahal file sebenarnya selesai di server
// (orphan tanpa fileKey di tangan klien).
const uploadJobs = new Map(); // id -> {state, filename, size, result, error, startedAt}
function trackJob(id, filename, size, promise) {
  const job = { state: 'uploading', filename, size, result: null, error: null, startedAt: Date.now() };
  uploadJobs.set(id, job);
  promise.then(
    (result) => { job.state = 'done'; job.result = result; },
    (err) => { job.state = 'error'; job.error = err; }
  ).finally(() => setTimeout(() => uploadJobs.delete(id), 60 * 60 * 1000).unref());
  return job;
}
// Tunggu job selesai paling lama waitMs; return true bila sudah final.
async function waitJob(job, waitMs) {
  const deadline = Date.now() + waitMs;
  while (job.state === 'uploading' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 250));
  }
  return job.state !== 'uploading';
}

// ============================================================
// TELEGRAM CLIENT INITIALIZATION
// ============================================================
async function initTelegram() {
  if (config.apiId && config.apiHash && config.sessionString) {
    console.log('Initializing Telegram client from saved session...');
    client = new TelegramClient(
      new StringSession(config.sessionString),
      parseInt(config.apiId),
      config.apiHash,
      {
        connectionRetries: 10,
        networkSocket: ProxyNetSockets,
        useWSS: true, // gramjs Node: tetap TCPFull tapi port 443 — CONNECT :443 jalur cepat proxy (DC5 :80 sempat timeout 15:50 WIB)
        deviceModel: 'Android',
        systemVersion: '11.0',
        appVersion: '8.4.1'
      }
    );
    try {
      await client.connect();
      console.log('Telegram client connected successfully.');

      // Connecting proves nothing about the auth key, so make one real request.
      // This is what turns a silent mid-upload failure into a startup diagnosis.
      try {
        await client.invoke(new Api.users.GetFullUser({ id: 'me' }));
        telegramAuthState = 'ok';
        db.logActivity('System', 'Telegram client connected successfully on startup');
      } catch (probeErr) {
        if (markRevokedIfNeeded(probeErr, 'startup probe')) {
          console.error('  -> Login ulang lewat Pengaturan diperlukan. Upload akan ditolak sampai itu dilakukan.');
          return; // no keep-alive, no reconnect — neither can help
        }
        console.warn('Startup probe failed (non-fatal):', probeErr.message);
      }

      // Start keep-alive ping every 60 seconds
      startKeepAlive();

      // Start session save interval every 5 minutes
      startSessionSave();
    } catch (err) {
      console.error('Failed to connect Telegram client:', err);
      db.logActivity('System', 'Failed to connect Telegram client: ' + err.message, 'error');
      if (markRevokedIfNeeded(err, 'startup')) return;
      // Schedule auto-reconnect
      scheduleReconnect();
    }
  } else {
    console.log('No Telegram session found. Please complete the login setup.');
  }
}
initTelegram();

// ============================================================
// RECONNECT & KEEP-ALIVE
// ============================================================
async function ensureConnection() {
  if (telegramAuthState === 'revoked') {
    const err = new Error(SESSION_REVOKED_MESSAGE);
    err.sessionRevoked = true;
    throw err;
  }
  if (client && client.connected) return true;
  if (isReconnecting) {
    if (!client || !client.connected) {
      throw new Error('Telegram Client sedang menghubungkan kembali. Silakan coba sesaat lagi.');
    }
    return true;
  }

  isReconnecting = true;
  let attempt = 0;
  const maxAttempts = 5;
  const baseDelay = 1000;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      if (!client) throw new Error('Telegram Client belum diinisialisasi.');
      await client.connect();
      if (client.connected) {
        console.log(`Reconnected successfully after ${attempt} attempt(s).`);
        isReconnecting = false;
        startKeepAlive();
        return true;
      }
    } catch (err) {
      if (isRevocationError(err)) {
        isReconnecting = false;
        markRevokedIfNeeded(err, 'reconnect');
        const revoked = new Error(SESSION_REVOKED_MESSAGE);
        revoked.sessionRevoked = true;
        throw revoked;
      }
      const delay = Math.min(baseDelay * Math.pow(2, attempt - 1), 10000);
      console.log(`Reconnect attempt ${attempt}/${maxAttempts} failed: ${err.message}. Retrying in ${delay/1000}s...`);
      await new Promise(r => setTimeout(r, delay));
    }
  }

  isReconnecting = false;
  throw new Error('Gagal menghubungkan ke Telegram setelah beberapa percobaan.');
}

function startKeepAlive() {
  if (keepAliveInterval) clearInterval(keepAliveInterval);
  keepAliveInterval = setInterval(async () => {
    if (client && client.connected) {
      try {
        // Simple ping — invoke getMe to test the connection
        await client.invoke(new Api.users.GetFullUser({ id: 'me' }));
        telegramAuthState = 'ok';
      } catch (err) {
        // A revoked auth key cannot be recovered by reconnecting — the socket
        // will come back up and every request will keep failing. Stop here and
        // surface it instead of looping forever.
        if (markRevokedIfNeeded(err, 'keep-alive')) return;
        console.log('Keep-alive ping failed, initiating reconnect...', err.message);
        if (keepAliveInterval) { clearInterval(keepAliveInterval); keepAliveInterval = null; }
        scheduleReconnect();
      }
    }
  }, 60000); // Every 60 seconds
}

function scheduleReconnect() {
  if (isReconnecting) return;
  if (telegramAuthState === 'revoked') return;
  isReconnecting = true;
  console.log('Scheduling auto-reconnect in 5 seconds...');
  setTimeout(() => {
    // ensureConnection() throws while isReconnecting is set, so the flag has to
    // be cleared before calling it. The .catch() matters just as much: an
    // unhandled rejection in here terminates the process on Node 22+.
    isReconnecting = false;
    ensureConnection().catch(err => {
      markRevokedIfNeeded(err, 'reconnect');
      console.error('Auto-reconnect failed:', err.message);
    });
  }, 5000);
}

function startSessionSave() {
  if (sessionSaveInterval) clearInterval(sessionSaveInterval);
  sessionSaveInterval = setInterval(() => {
    if (client && client.session) {
      try {
        const sessionString = client.session.save();
        // We update the config object with latest session
        config.sessionString = sessionString;
        // Also save to config.json for persistence
        saveConfigToFile();
        console.log('Session string auto-saved to config.');
      } catch (err) {
        // silent
      }
    }
  }, 300000); // Every 5 minutes
}

// ============================================================
// GRACEFUL SHUTDOWN
// ============================================================
async function shutdown(signal) {
  console.log(`\n${signal} received. Shutting down gracefully...`);
  if (keepAliveInterval) clearInterval(keepAliveInterval);
  if (sessionSaveInterval) clearInterval(sessionSaveInterval);

  // Save session one last time
  if (client && client.session) {
    try {
      config.sessionString = client.session.save();
      saveConfigToFile();
      console.log('Session saved on shutdown.');
    } catch (err) { /* silent */ }
  }

  // Disconnect Telegram client
  if (client && client.connected) {
    try {
      await client.disconnect();
      console.log('Telegram client disconnected.');
    } catch (err) { console.log('Disconnect error:', err.message); }
  }

  db.logActivity('System', `Server shutdown (${signal})`);
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  db.logActivity('System', 'Uncaught Exception: ' + err.message, 'error');
  // Don't exit; let the process restart handler manage it
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
  // A revocation surfacing here would otherwise be swallowed silently, leaving
  // the drive "connected" but unable to transfer anything.
  markRevokedIfNeeded(reason, 'unhandled rejection');
});

function saveConfigToFile() {
  try {
    const configPath = path.join(dataDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save config file:', err.message);
  }
}

// What the setup wizard puts in the API Hash box. The hash is a credential —
// whoever holds it plus the api id can impersonate this app — so the real
// value never leaves the server. The last four characters are kept visible so
// the operator can tell which of their apps is configured; that alone is not
// enough to use. An empty stored hash masks to an empty string, which is what
// makes the wizard fall back to asking for one.
function maskApiHash(hash) {
  const h = String(hash || '');
  if (!h) return '';
  if (h.length <= 4) return '•'.repeat(h.length);
  return '•'.repeat(h.length - 4) + h.slice(-4);
}

// ============================================================
// HELPERS
// ============================================================
function getCategory(filename, mimeType) {
  const ext = path.extname(filename).toLowerCase().replace('.', '');
  const mime = String(mimeType || '');
  // MIME didahulukan: berkas tanpa ekstensi tetap punya mimeType dari Telegram,
  // dan tanpa ini fotonya berakhir di Dokumen lalu tidak pernah dibuatkan
  // pratinjau.
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  const imageExts = ['jpg','jpeg','png','gif','bmp','webp','svg','tiff','tif','ico','heic','heif','avif'];
  const videoExts = ['mp4','mkv','avi','mov','webm','wmv','flv','3gp','m4v','ts','mpg','mpeg','m2ts'];
  const audioExts = ['mp3','wav','ogg','m4a','flac','aac','wma','opus'];
  if (imageExts.includes(ext)) return 'image';
  if (videoExts.includes(ext)) return 'video';
  if (audioExts.includes(ext)) return 'audio';
  return 'document';
}

// Ekstensi setelah sufiks .partN dibuang, dalam huruf kecil dan berkode titik.
function realExtOf(filename) {
  return path.extname(String(filename || '').replace(/\.part\d+$/i, '')).toLowerCase();
}

// Picks which of Telegram's own pre-rendered variants to serve as the grid
// thumbnail. Named "smallest" because that is what it used to return outright —
// but type 's' is 100px on its long edge and the cards render at roughly twice
// that, so every tile came back visibly soft. The rule now is the smallest
// variant that still covers THUMB_TARGET_PX, falling back to the largest one
// available when none does. Either way nothing but the variant itself is
// downloaded; the original is never touched.
const THUMB_TARGET_PX = 320;

function mediaVariants(media) {
  if (!media) return [];
  if (!media.document && media.photo) {
    return (media.photo.sizes || []).filter(s => s.type);
  }
  const doc = media.document;
  if (!doc) return [];
  return doc.thumbs || (doc.thumbnail ? [doc.thumbnail] : []);
}

// PhotoCachedSize has no w/h — sorting it by byte count against real pixel
// widths is meaningless, so it only ever wins when nothing else exists.
function usableVariants(variants) {
  const usable = variants.filter(v => v && !Array.isArray(v.bytes));
  return usable.sort((a, b) =>
    (Math.max(a.w || 0, a.h || 0) || Number(a.size) || 0) -
    (Math.max(b.w || 0, b.h || 0) || Number(b.size) || 0));
}

function pickThumbVariant(variants) {
  const sorted = usableVariants(variants);
  if (sorted.length === 0) return null;
  return sorted.find(v => Math.max(v.w || 0, v.h || 0) >= THUMB_TARGET_PX) || sorted[sorted.length - 1];
}

// The middle tier of the image pipeline. Telegram already hosts several
// pre-rendered sizes per photo; taking the largest bounded one costs a few
// dozen KB and no CPU at all, which matters on a 512 MB VPS where Sharp cannot
// run. PhotoSizeProgressive variants are skipped: their `bytes` array means
// the full image is streamed in slices, defeating the whole point.
function pickMediumVariant(variants) {
  const sorted = usableVariants(variants).filter(v => Math.max(v.w || 0, v.h || 0) > 0);
  if (sorted.length === 0) return null;
  return sorted[sorted.length - 1];
}

function getSmallestThumb(media) {
  const variants = usableVariants(mediaVariants(media));
  return variants.length ? pickThumbVariant(variants) : null;
}

function getMediumThumb(media) {
  const variants = usableVariants(mediaVariants(media));
  return variants.length ? (pickMediumVariant(variants) || variants[variants.length - 1]) : null;
}

/* The preview pane decides what to render from this, so the map has to cover
   more than the nine types it started with — a .m4a came back as
   application/octet-stream and no <audio> element would touch it.

   Two deliberate mislabels, both to keep same-origin script execution out of
   the drive: .html/.htm and .xhtml are declared text/plain so a stored page is
   shown as source instead of being executed against this origin, and .svg is
   only ever consumed inside an <img> (where scripts do not run) by the preview
   code. Everything textual carries charset=utf-8 so accented filenames and
   content do not arrive mojibaked. */
const MIME_BY_EXT = {
  // images
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.heic': 'image/heic', '.heif': 'image/heif',
  // video
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg',
  '.3gp': 'video/3gpp',
  // audio
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg', '.opus': 'audio/opus', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.flac': 'audio/flac', '.wma': 'audio/x-ms-wma',
  '.mid': 'audio/midi', '.midi': 'audio/midi',
  // documents
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.epub': 'application/epub+zip', '.rtf': 'application/rtf',
  // text and source, all inline-safe
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.markdown': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8', '.tsv': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8', '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8', '.cfg': 'text/plain; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8', '.env': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8', '.vtt': 'text/plain; charset=utf-8',
  '.html': 'text/plain; charset=utf-8', '.htm': 'text/plain; charset=utf-8',
  '.xhtml': 'text/plain; charset=utf-8',
  '.css': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8',
  '.mjs': 'text/plain; charset=utf-8', '.cjs': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8', '.tsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8', '.rb': 'text/plain; charset=utf-8',
  '.php': 'text/plain; charset=utf-8', '.java': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8', '.h': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8', '.hpp': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8', '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8', '.kt': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8', '.sh': 'text/plain; charset=utf-8',
  '.bat': 'text/plain; charset=utf-8', '.ps1': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8', '.dockerfile': 'text/plain; charset=utf-8',
  // archives
  '.zip': 'application/zip', '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed', '.tar': 'application/x-tar',
  '.gz': 'application/gzip', '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz', '.iso': 'application/x-iso9660-image',
  '.apk': 'application/vnd.android.package-archive',
  '.exe': 'application/octet-stream', '.msi': 'application/octet-stream',
};

function getMimeTypeByFilename(filename) {
  // A split part (.part001) keeps the real extension one segment back.
  const cleaned = String(filename || '').replace(/\.part\d+$/i, '');
  const ext = path.extname(cleaned).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function groupSplitFiles(files) {  const groups = new Map(); // baseName -> Array of files
  const nonParts = [];

  files.forEach(f => {
    const match = f.filename.match(/(.+)\.part(\d+)$/i);
    if (match) {
      const baseName = match[1];
      const partNum = parseInt(match[2]);
      if (!groups.has(baseName)) {
        groups.set(baseName, []);
      }
      groups.get(baseName).push({ partNum, file: f });
    } else {
      nonParts.push(f);
    }
  });

  const result = [...nonParts];

  groups.forEach((partList, baseName) => {
    partList.sort((a, b) => a.partNum - b.partNum);

    const firstPart = partList[0].file;
    const totalSize = partList.reduce((sum, p) => sum + p.file.total_size, 0);
    const mimeType = getMimeTypeByFilename(baseName) || firstPart.mime_type;
    const category = getCategory(baseName, mimeType);

    result.push({
      id: firstPart.id,
      file_key: firstPart.file_key, // Use part1's file_key
      filename: baseName,
      mime_type: mimeType,
      category: category,
      total_size: totalSize,
      uploaded_at: firstPart.uploaded_at,
      telegram_media_id: firstPart.telegram_media_id,
      access_hash: firstPart.access_hash,
      file_reference: firstPart.file_reference,
      telegram_thumb_id: firstPart.telegram_thumb_id,
      dc_id: firstPart.dc_id,
      is_split: true,
      parts: partList.map(p => p.file)
    });
  });

  return result;
}

function resolveFileParts(fileKey) {
  const file = db.getFile(fileKey);
  if (!file) return null;

  const match = file.filename.match(/(.+)\.part(\d+)$/i);
  if (match) {
    const baseName = match[1];
    // Retrieve all files in DB to match baseName
    const allFiles = db.getFiles();
    const partFiles = allFiles.filter(f => {
      const m = f.filename.match(/(.+)\.part(\d+)$/i);
      return m && m[1] === baseName;
    });

    if (partFiles.length > 0) {
      partFiles.sort((a, b) => {
        const ma = a.filename.match(/\.part(\d+)$/i);
        const mb = b.filename.match(/\.part(\d+)$/i);
        return parseInt(ma[1]) - parseInt(mb[1]);
      });
      return {
        file,
        parts: partFiles,
        baseName,
        isSplit: true
      };
    }
  }

  return {
    file,
    parts: [file],
    baseName: file.filename,
    isSplit: false
  };
}

// ── Cache download de-duplication ───────────────────────────
// A video player issues several Range requests at once. Each one used to see
// an empty cache and start its own client.downloadMedia() into the *same*
// path, so the writers interleaved and left a corrupt file behind. Collapse
// concurrent work on one cache path into a single shared promise.
const inFlightCache = new Map(); // absolute path -> Promise
const activeCacheFiles = new Map();

function markCacheAccess(filePath) {
  try {
    const now = new Date();
    fs.utimesSync(filePath, now, now);
  } catch {}
}

function sendCacheFile(res, filePath, options) {
  markCacheAccess(filePath);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const activeCount = activeCacheFiles.get(filePath) || 0;
    if (activeCount <= 1) activeCacheFiles.delete(filePath);
    else activeCacheFiles.set(filePath, activeCount - 1);
    setTimeout(pruneCacheDir, 1000).unref();
  };
  activeCacheFiles.set(filePath, (activeCacheFiles.get(filePath) || 0) + 1);
  res.once('finish', release);
  res.once('close', release);
  const onSent = (err) => {
    release();
    if (err && !res.headersSent) res.status(err.statusCode || 500).end();
  };
  if (options) return res.download(filePath, options, onSent);
  return res.sendFile(filePath, onSent);
}

// Streaming SHA-256 — a 12 MB phone photo must not be held in memory just to
// prove two differently named files are the same bytes.
async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function dedupeCacheWork(key, fn) {
  const existing = inFlightCache.get(key);
  if (existing) return existing;
  const task = (async () => fn())().finally(() => inFlightCache.delete(key));
  inFlightCache.set(key, task);
  return task;
}

// Download one file from Telegram into the cache, exactly once, and never
// leave a truncated file that a later existsSync() would mistake for complete.
async function ensureCachedOriginal(file, fileKey, baseName, reason) {
  const ext = path.extname(baseName) || '';
  const targetPath = path.join(cacheDir, `${fileKey}${ext}`);
  if (fs.existsSync(targetPath)) {
    markCacheAccess(targetPath);
    return targetPath;
  }

  return dedupeCacheWork(targetPath, async () => {
    if (fs.existsSync(targetPath)) {
      markCacheAccess(targetPath);
      return targetPath; // won by another caller
    }
    const partialPath = `${targetPath}.partial`;
    console.log(`Downloading file (${reason}): ${file.filename}`);
    await ensureConnection();
    const messages = await client.getMessages(config.chatId, { ids: [parseInt(file.telegram_media_id)] });
    if (!messages || messages.length === 0 || !messages[0].media) {
      throw new Error('Pesan atau media tidak ditemukan di Telegram.');
    }
    try {
      await client.downloadMedia(messages[0].media, { outputFile: partialPath, workers: TRANSFER_WORKERS });
      fs.renameSync(partialPath, targetPath);
      // Synced files have no hash until their original is first cached. Fill it
      // in now so the duplicate detector can see them on later visits.
      if (!file.content_hash) {
        try { db.updateFileHash(fileKey, await hashFile(targetPath)); } catch {}
      }
    } catch (err) {
      try { if (fs.existsSync(partialPath)) fs.unlinkSync(partialPath); } catch {}
      markRevokedIfNeeded(err, 'download');
      throw err;
    }
    return targetPath;
  });
}

async function ensureMergedCache(fileKey, parts, baseName) {
  const ext = path.extname(baseName) || '';
  const mergedPath = path.join(cacheDir, `${fileKey}_merged${ext}`);
  if (fs.existsSync(mergedPath)) return mergedPath;

  return dedupeCacheWork(mergedPath, async () => {
    if (fs.existsSync(mergedPath)) return mergedPath;
    console.log(`Merging ${parts.length} parts for split file: ${baseName}`);

    // Ensure all individual parts are downloaded/cached first
    for (const part of parts) {
      const partExt = path.extname(part.filename) || '';
      const partCachePath = path.join(cacheDir, `${part.file_key}${partExt}`);
      if (!fs.existsSync(partCachePath)) {
        await ensureCachedOriginal(part, part.file_key, part.filename, 'part');
      }
    }

    // Append all parts sequentially.
    // Streamed rather than readFileSync'd: a split file is by definition larger
    // than Telegram's 2GB limit, so buffering a whole part in memory is how the
    // server runs out of heap. Write to a .partial and rename at the end, so an
    // interrupted merge can never leave a truncated file that looks complete.
    const partialPath = `${mergedPath}.partial`;
    try {
      const writeStream = fs.createWriteStream(partialPath);
      try {
        for (const part of parts) {
          const partExt = path.extname(part.filename) || '';
          const partCachePath = path.join(cacheDir, `${part.file_key}${partExt}`);
          // { end: false } keeps the destination open across parts; pipeline
          // would otherwise close it after the first one.
          await pipeline(fs.createReadStream(partCachePath), writeStream, { end: false });
        }
      } finally {
        writeStream.end();
      }
      await new Promise((resolve, reject) => {
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
      });
      fs.renameSync(partialPath, mergedPath);
    } catch (err) {
      try { if (fs.existsSync(partialPath)) fs.unlinkSync(partialPath); } catch {}
      throw err;
    }
    console.log(`Successfully merged parts into: ${mergedPath}`);
    return mergedPath;
  });
}

async function downloadTelegramThumb(message, options) {
  const media = message && message.media;
  if (!media) return null;
  const pick = options && options.pick;
  const maxBytes = options && options.maxBytes ? options.maxBytes : 500 * 1024;
  const thumbObj = pick ? pick(media) : getSmallestThumb(media);
  if (!thumbObj) return null;
  try {
    await ensureConnection();
    // `thumb`, not `thumbSize` — GramJS ignores an unknown key, so the option
    // name being wrong meant this downloaded the ENTIRE original every time and
    // then threw it away for exceeding the size guard below. That is what made
    // the grid slow and what made every PDF thumbnail 404: the fallback path
    // downloaded the original a second time for images, and gave up for
    // anything else. See node_modules/telegram/client/downloads.d.ts:136.
    const buf = await client.downloadMedia(media, { thumb: thumbObj });
    if (buf && buf.length > 0 && buf.length < maxBytes) return buf;
  } catch (err) {
    console.error('Failed to download Telegram image variant:', err.message);
  }
  return null;
}

function generateFileKey() { return Math.random().toString(36).substring(2,15) + Math.random().toString(36).substring(2,15); }

// Formats Sharp reads on its own. HEIC/HEIF are NOT here: they need libheif,
// which is present in the image but only reachable when the extension is spelled
// out to Sharp — hence the heif block below.
const SHARP_NATIVE_FORMATS = new Set(['jpeg', 'png', 'webp', 'avif', 'tiff', 'gif', 'svg', 'bmp']);
const HEIF_EXTS = new Set(['.heic', '.heif', '.hif', '.avif']);

function isHeifName(name) {
  return HEIF_EXTS.has(realExtOf(name));
}

// Image compression function using Sharp.
//
// Every output is WebP, because the point of this path is a *preview* the
// browser can paint. That matters most for HEIC/HEIF (iPhone photos): Chrome,
// Firefox and Edge cannot decode them at all, so serving the original — which is
// what happened whenever Sharp failed — produced an empty viewer.
//
// Two routes in, because Sharp alone is not enough here: npm's sharp is built
// without the HEVC plugin that HEIC needs, so a HEIC goes through heif-convert
// first and arrives as PNG. `hintName` is the original filename, used only to
// decide whether that first step is needed.
async function compressImage(inputBuffer, maxDimension = 1920, quality = 80, hintName = '') {
  if (!sharp) return inputBuffer; // Sharp not available, return original
  try {
    const metadata = await sharp(inputBuffer).metadata();
    // SVG and GIF: the first is already tiny and the second is usually animated.
    // Re-encoding either through the pixel pipeline loses more than it saves.
    if (!metadata.format || ['svg', 'gif'].includes(metadata.format)) {
      return inputBuffer;
    }

    let source = inputBuffer;
    if (isHeifName(hintName) || !SHARP_NATIVE_FORMATS.has(metadata.format)) {
      const png = await decodeHeifToPng(inputBuffer, realExtOf(hintName) || '.heic');
      if (png) source = png;
    }

    return await sharp(source)
      .rotate() // honour EXIF orientation before the pixels are thrown away
      .resize(maxDimension, maxDimension, {
        fit: 'inside',
        withoutEnlargement: true
      })
      .webp({ quality, effort: 4 })
      .toBuffer();
  } catch (err) {
    console.error('Image compression error:', err.message);
    return inputBuffer; // Fallback: return original
  }
}

// compressImage falls back to returning its input unchanged on error; writing
// that straight to a .webp path would mislabel JPEG bytes. Callers that name
// the output by format use this and fall back to the native JPEG variant.
async function toWebp(buf, edge, quality, name) {
  const out = await compressImage(buf, edge, quality, name);
  if (out === buf || out.slice(0, 4).toString() !== 'RIFF' ||
      out.slice(8, 12).toString() !== 'WEBP') throw new Error('WebP encode unavailable');
  return out;
}

/* ffmpeg is the only way to make a picture out of a video the browser will not
   play. A .mov from an iPhone is HEVC, and HEVC-in-MOV is exactly the case where
   <video> shows a black box on Chrome and Firefox. Pulling one frame at ~1s to
   WebP gives the grid and the viewer something visible with no client-side
   decoder, and the file is fetched once then cached next to the other thumbs.

   Input and output are files on disk, not pipes. `-i pipe:0` looked tidier but
   failed with a raw OS error (code 3199971767) as soon as the sink could not
   seek, which mp4 demuxing needs. Writing the already-downloaded buffer to a
   temp file costs one copy and always works. */
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';

function ffmpegThumb(buffer, seconds = 1, hintExt = '.mp4') {
  return new Promise((resolve, reject) => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const safeExt = /^\.[a-z0-9]{1,5}$/i.test(hintExt) ? hintExt.toLowerCase() : '.mp4';
    const inPath = path.join(require('os').tmpdir(), `thumb_src_${stamp}${safeExt}`);
    const outPath = path.join(require('os').tmpdir(), `thumb_out_${stamp}.webp`);
    try {
      fs.writeFileSync(inPath, buffer);
    } catch (e) {
      return reject(e);
    }

    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(seconds),
      '-i', inPath,
      '-frames:v', '1',
      '-vf', 'scale=400:-2:force_original_aspect_ratio=decrease',
      '-f', 'webp', '-quality', '70',
      '-y', outPath,
    ];    const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const errs = [];
    let settled = false;
    const bersihkan = () => {
      try { fs.unlinkSync(inPath); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
    };
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      bersihkan();
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      let out = null;
      try {
        if (code === 0 && fs.existsSync(outPath)) out = fs.readFileSync(outPath);
      } catch (e) {
        out = null;
      }
      try { fs.unlinkSync(inPath); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      if (out && out.length) return resolve(out);
      reject(new Error(`ffmpeg keluar dengan kode ${code}: ${Buffer.concat(errs).toString().slice(0, 200)}`));
    });
  });
}

// Batas ukuran untuk mengambil frame video sendiri. Telepon mengunggah video
// puluhan MB, dan mengunduh semuanya demi satu gambar membuat satu kartu
// menghabiskan kuota dan waktu yang tidak sepadan. Di atas batas ini, thumbnail
// Telegram dipakai kalau ada; kalau tidak, kartunya tetap berikon.
const FFMPEG_MAX_BYTES = Number(process.env.FFMPEG_MAX_BYTES) || 4 * 1024 * 1024;

// Cetak halaman pertama PDF jadi PNG. pdftoppm dari poppler dipakai lebih dulu
// karena itulah alatnya; ffmpeg cadangan tidak berguna di sini — build Debian
// tidak membawa demuxer PDF, jadi setiap percobaan berakhir "keluar dengan kode".
const PDFTOPPM_BIN = process.env.PDFTOPPM_BIN || 'pdftoppm';

function pdfFirstPage(buffer) {
  return new Promise((resolve, reject) => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const inPath = path.join(require('os').tmpdir(), `pdf_src_${stamp}.pdf`);
    const outBase = path.join(require('os').tmpdir(), `pdf_out_${stamp}`);
    try {
      fs.writeFileSync(inPath, buffer);
    } catch (e) {
      return reject(e);
    }
    // -f/-l halaman pertama, -png format keluaran, -r 90 cukup untuk kartu.
    const args = ['-f', '1', '-l', '1', '-r', '90', '-png', inPath, outBase];
    const proc = spawn(PDFTOPPM_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const errs = [];
    let settled = false;
    const buang = () => {
      try { fs.unlinkSync(inPath); } catch {}
      try {
        for (const f of fs.readdirSync(require('os').tmpdir())) {
          if (f.startsWith(`pdf_out_${stamp}`)) {
            try { fs.unlinkSync(path.join(require('os').tmpdir(), f)); } catch {}
          }
        }
      } catch {}
    };
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      buang();
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      let out = null;
      try {
        const files = fs.readdirSync(require('os').tmpdir())
          .filter((f) => f.startsWith(`pdf_out_${stamp}`) && f.endsWith('.png'))
          .sort();
        if (files.length) out = fs.readFileSync(path.join(require('os').tmpdir(), files[0]));
      } catch (e) {
        out = null;
      }
      buang();
      if (out && out.length) return resolve(out);
      reject(new Error(`pdftoppm keluar dengan kode ${code}: ${Buffer.concat(errs).toString().slice(0, 200)}`));
    });
  });
}

// Cetak halaman pertama PDF jadi gambar, lewat ffmpeg (poppler tidak dipasang
// di image ini, sedangkan ffmpeg membaca PDF sebagai video satu-frame).
function ffmpegPdfThumb(buffer) {
  return new Promise((resolve, reject) => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const inPath = path.join(require('os').tmpdir(), `pdf_src_${stamp}.pdf`);
    const outPath = path.join(require('os').tmpdir(), `pdf_out_${stamp}.png`);
    try {
      fs.writeFileSync(inPath, buffer);
    } catch (e) {
      return reject(e);
    }
    // -frames:v 1 membatasi ke halaman pertama. Skala besar supaya teks judul
    // masih terbaca di kartu.
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-i', inPath,
      '-frames:v', '1',
      '-vf', 'scale=600:-2:force_original_aspect_ratio=decrease',
      '-f', 'image2', '-y', outPath,
    ];
    const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const errs = [];
    let settled = false;
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(inPath); } catch {}
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      let out = null;
      try {
        if (code === 0 && fs.existsSync(outPath)) out = fs.readFileSync(outPath);
      } catch (e) {
        out = null;
      }
      try { fs.unlinkSync(inPath); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      if (out && out.length) return resolve(out);
      reject(new Error(`ffmpeg pdf keluar dengan kode ${code}: ${Buffer.concat(errs).toString().slice(0, 200)}`));
    });
  });
}

// Office → PDF lewat LibreOffice headless, dipakai untuk thumbnail halaman
// pertama .docx/.xlsx/.pptx/dll. Dipanggil sekali per berkas (hasilnya
// di-cache ke disk), dan pemanggil membatasi ke satu konversi dalam satu
// waktu lewat acquireOfficeSlot.
function officeToPdf(sourcePath) {
  return new Promise((resolve, reject) => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const outDir = path.join(require('os').tmpdir(), `office_pdf_${stamp}`);
    try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { return reject(e); }
    const args = ['--headless', '--convert-to', 'pdf', '--outdir', outDir, sourcePath];
    const proc = spawn('soffice', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const errs = [];
    let settled = false;
    const buang = () => { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {} };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch {}
      buang();
      reject(new Error('soffice timeout 60 detik'));
    }, 60000);
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      buang();
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let out = null;
      try {
        const pdfs = fs.readdirSync(outDir).filter((f) => f.toLowerCase().endsWith('.pdf')).sort();
        if (pdfs.length) out = fs.readFileSync(path.join(outDir, pdfs[0]));
      } catch (e) { out = null; }
      buang();
      if (out && out.length) return resolve(out);
      reject(new Error(`soffice keluar dengan kode ${code}: ${Buffer.concat(errs).toString().slice(0, 200)}`));
    });
  });
}

async function hasFfmpeg() {
  if (ffmpegAvailable !== null) return ffmpegAvailable;
  ffmpegAvailable = await new Promise((resolve) => {
    const p = spawn(FFMPEG_BIN, ['-version'], { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
  if (!ffmpegAvailable) {
    console.log('ffmpeg tidak tersedia — thumbnail video akan memakai thumbnail Telegram saja.');
  }
  return ffmpegAvailable;
}

/* Sharp membaca HEIC hanya kalau libvips-nya dibangun dengan plugin HEVC, dan
   build npm standar tidak. Di image ini `heif-convert` dari libheif-examples
   selalu ada, jadi HEIC/HEIF dikonversi lewat biner itu dulu, baru hasil PNG-nya
   diserahkan ke Sharp. Tanpa jalur ini foto iPhone hanya muncul sebagai ikon
   karena Sharp gagal sebelum sempat membaca pikselnya. */
const HEIF_CONVERT_BIN = process.env.HEIF_CONVERT_BIN || 'heif-convert';

function heifConvert(buffer, hintExt) {
  return new Promise((resolve, reject) => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const safeExt = /^\.[a-z0-9]{1,5}$/i.test(hintExt) ? hintExt.toLowerCase() : '.heic';
    const inPath = path.join(require('os').tmpdir(), `heif_src_${stamp}${safeExt}`);
    const outPath = path.join(require('os').tmpdir(), `heif_out_${stamp}.png`);
    try {
      fs.writeFileSync(inPath, buffer);
    } catch (e) {
      return reject(e);
    }
    const proc = spawn(HEIF_CONVERT_BIN, [inPath, outPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    const errs = [];
    let settled = false;
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(inPath); } catch {}
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      let out = null;
      try {
        if (fs.existsSync(outPath)) out = fs.readFileSync(outPath);
      } catch (e) {
        out = null;
      }
      try { fs.unlinkSync(inPath); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      if (out && out.length) return resolve(out);
      reject(new Error(`heif-convert keluar dengan kode ${code}: ${Buffer.concat(errs).toString().slice(0, 200)}`));
    });
  });
}

// Ubah HEIC/HEIF apa pun menjadi PNG lewat heif-convert, kalau binernya ada.
async function decodeHeifToPng(buffer, hintExt) {
  try {
    return await heifConvert(buffer, hintExt);
  } catch (e) {
    console.log('heif-convert gagal:', e.message);
    return null;
  }
}

// ============================================================
// CONFIG CHECK MIDDLEWARE
// ============================================================
function checkConfig(req, res, next) {
  if (!config.sessionString || !config.apiId || !config.apiHash || !config.chatId) {
    return res.status(400).json({ error: 'Konfigurasi Telegram belum lengkap.', configured: false });
  }
  // Check auth-key validity before socket state. A revoked key still reports
  // `connected: true`, which is why broken uploads used to look healthy.
  if (telegramAuthState === 'revoked') {
    return res.status(409).json({
      error: SESSION_REVOKED_MESSAGE,
      configured: true,
      connected: !!(client && client.connected),
      sessionRevoked: true
    });
  }
  if (!client || !client.connected) {
    return res.status(400).json({ error: 'Telegram Client tidak terhubung. Silakan hubungkan kembali.', configured: true, connected: false });
  }
  next();
}

// ============================================================
// API ENDPOINTS
// ============================================================

// Permintaan /favicon.ico terjadi otomatis di hampir setiap peramban, terlepas
// dari isi <link rel="icon">. Tanpa ini jawabannya 404 dan log terisi baris
// yang tidak berguna; berkas SVG yang sama dikirim sebagai balasannya.
app.get('/favicon.ico', (req, res) => {
  res.type('image/svg+xml').sendFile(path.join(__dirname, 'public', 'favicon.svg'));
});

// --- Health Check ---
app.get('/health', (req, res) => {
  // Always 200: a revoked Telegram session
  // is a user-fixable condition, not a reason to fail the whole deployment.
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    telegram: client ? client.connected : false,
    telegramAuth: telegramAuthState,
    timestamp: new Date().toISOString()
  });
});

// 1. Settings state
app.get('/api/settings', (req, res) => {
  res.json({
    configured: !!(config.apiId && config.apiHash && config.sessionString),
    apiId: config.apiId || '',
    // Bullets plus the last four characters — enough for the wizard to show the
    // field as already filled, never enough to reuse the credential.
    apiHashMasked: maskApiHash(config.apiHash),
    apiHashSet: !!config.apiHash,
    chatId: config.chatId || '',
    connected: client ? client.connected : false,
    // Surfaced so the dashboard can warn on load rather than waiting for an
    // upload to fail.
    sessionRevoked: telegramAuthState === 'revoked'
  });
});

// 2. Configure Telegram settings
app.post('/api/settings', async (req, res) => {
  const { chatId } = req.body;
  if (!chatId) return res.status(400).json({ error: 'Chat ID diperlukan.' });
  try {
    config.chatId = chatId;
    saveConfigToFile();
    db.logActivity('Config', `Memperbarui Chat ID penyimpanan menjadi: ${chatId}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Gagal menyimpan konfigurasi: ' + err.message });
  }
});

// 3. Auth Flow - Step 1: Send OTP Code
app.post('/api/auth/send-code', async (req, res) => {
  let { apiId, apiHash, phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Nomor Telepon diperlukan.' });

  // Fall back to the server-side credentials (config.json / env), never to
  // shared public ones. The old default (apiId 6 + the official Android hash)
  // is flagged by Telegram's anti-abuse system and risks limiting the account.
  // This is what makes the two fields optional in the login form: if the
  // operator already provisioned credentials, the client sends nothing.
  // The wizard pre-fills the API Hash box with bullets (see maskApiHash). Those
  // bullets are not a hash, so treat anything non-hexadecimal as "not supplied"
  // and fall through to the stored value — otherwise submitting the untouched
  // form would fail validation on a login that needed no credentials at all.
  if (typeof apiHash === 'string' && /[^a-f0-9]/i.test(apiHash.trim())) apiHash = '';

  if (!apiId) apiId = config.apiId || process.env.API_ID || '';
  if (!apiHash) apiHash = config.apiHash || process.env.API_HASH || '';

  if (!apiId || !apiHash) {
    return res.status(400).json({
      error: 'API ID dan API Hash diperlukan. Daftarkan aplikasi Anda sendiri di my.telegram.org, lalu masukkan kredensialnya.'
    });
  }

  const parsedApiId = parseInt(apiId);
  if (!Number.isInteger(parsedApiId) || parsedApiId <= 0) {
    return res.status(400).json({ error: 'API ID harus berupa angka positif.' });
  }
  if (typeof apiHash !== 'string' || !/^[a-f0-9]{32}$/i.test(apiHash.trim())) {
    return res.status(400).json({ error: 'API Hash tidak valid — seharusnya 32 karakter heksadesimal.' });
  }
  apiHash = apiHash.trim();

  try {
    console.log('Initiating Telegram login...');
    // Note: no raw phone in db.logActivity — the log may be world-visible.
    db.logActivity('Auth', 'Memulai proses login Telegram.');

    const tempSession = new StringSession('');
    const tempClient = new TelegramClient(tempSession, parsedApiId, apiHash, {
      connectionRetries: 5,
      networkSocket: ProxyNetSockets,
      useWSS: true, // port 443 — CONNECT :443 jalur cepat proxy
      deviceModel: 'Android',
      systemVersion: '11.0',
      appVersion: '8.4.1'
    });
    await tempClient.connect();

    const { phoneCodeHash } = await tempClient.sendCode({
      apiId: parsedApiId,
      apiHash: apiHash
    }, phone);

    const authId = 'auth-' + Date.now() + '-' + Math.random().toString(36).substr(2, 5);
    activeAuths.set(authId, { client: tempClient, phone, apiId: parsedApiId, apiHash, phoneCodeHash, createdAt: Date.now() });

    db.logActivity('Auth', 'Kode OTP dikirim ke akun Telegram.');
    res.json({ success: true, authId });
  } catch (err) {
    console.error('Failed to send OTP code:', err);
    db.logActivity('Auth', 'Kode OTP gagal dikirim ke akun Telegram: ' + err.message, 'error');
    res.status(500).json({ error: err.message });
  }
});

// 3b. Auth Flow - Step 2: Sign In
app.post('/api/auth/sign-in', async (req, res) => {
  const { authId, code, password, chatId } = req.body;
  if (!authId || !code) return res.status(400).json({ error: 'Auth ID dan Kode OTP diperlukan.' });

  const auth = activeAuths.get(authId);
  console.log('Sign-in request received, authId known:', !!auth);
  if (!auth) return res.status(400).json({ error: 'Sesi otentikasi kedaluwarsa atau tidak ditemukan.' });

  try {
    // The OTP code is a live credential — never print it.
    console.log('Signing in with submitted OTP code...');

    // Reconnect temp client if disconnected (common on slow OTP entry)
    if (!auth.client.connected) {
      console.log('Auth temp client disconnected, reconnecting...');
      await auth.client.connect();
      if (!auth.client.connected) {
        return res.status(400).json({ error: 'Koneksi ke Telegram terputus. Silakan kirim ulang kode OTP.' });
      }
      console.log('Auth temp client reconnected.');
    }

    let user;

    try {
      const result = await auth.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: auth.phone,
          phoneCodeHash: auth.phoneCodeHash,
          phoneCode: code
        })
      );
      if (result.className === 'auth.AuthorizationSignUpRequired') {
        return res.status(400).json({ error: 'Nomor telepon belum terdaftar di Telegram.' });
      }
      user = result.user;
    } catch (err) {
      if (err.message.includes('SESSION_PASSWORD_NEEDED') || err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
        if (!password) {
          return res.json({ success: false, requires2FA: true, error: 'Akun Anda dilindungi Verifikasi 2 Langkah (2FA). Silakan masukkan password 2FA Anda.' });
        }
        console.log(`Attempting 2FA sign in with password SRP...`);
        const passwordSrpResult = await auth.client.invoke(new Api.account.GetPassword());
        const passwordSrpCheck = await computeCheck(passwordSrpResult, password);
        const checkResult = await auth.client.invoke(
          new Api.auth.CheckPassword({ password: passwordSrpCheck })
        );
        user = checkResult.user;
      } else {
        throw err;
      }
    }

    // Authenticated successfully! Save session
    const sessionString = auth.client.session.save();

    // Stop old client keep-alive and replace
    if (keepAliveInterval) clearInterval(keepAliveInterval);
    if (sessionSaveInterval) clearInterval(sessionSaveInterval);
    if (client) {
      try { await client.disconnect(); } catch {}
    }

    client = auth.client;
    // Fresh login means a fresh auth key — clear any prior revocation so the
    // API stops answering 409 and uploads are allowed again.
    telegramAuthState = 'ok';
    isReconnecting = false;
    startKeepAlive();
    startSessionSave();

    config = {
      apiId: auth.apiId,
      apiHash: auth.apiHash,
      sessionString,
      chatId: chatId || config.chatId || ''
    };
    saveConfigToFile();
    activeAuths.delete(authId);

    db.logActivity('Auth', 'Akun Telegram berhasil login ke cloud drive.');
    res.json({ success: true });
  } catch (err) {
    console.error('Sign in failed:', err);
    db.logActivity('Auth', `Login gagal: ${err.message}`, 'error');
    res.status(400).json({ error: err.message });
  }
});

// 3c. Logout — ends the Telegram session, keeps the app registration.
//
// This used to blank all four fields and delete config.json outright, which is
// why the API ID and Hash had to be retyped from my.telegram.org after every
// logout. They identify the *application*, not the session: the OTP login that
// follows needs them, so throwing them away made the next login harder for no
// gain. Only an explicit reset (below) clears them now.
app.post('/api/logout', async (req, res) => {
  db.logActivity('Auth', 'Pengguna keluar dari sesi cloud drive.');
  if (keepAliveInterval) clearInterval(keepAliveInterval);
  if (sessionSaveInterval) clearInterval(sessionSaveInterval);
  if (client) {
    try { await client.disconnect(); } catch {}
    client = null;
  }
  config = {
    apiId: config.apiId,
    apiHash: config.apiHash,
    sessionString: '',
    chatId: config.chatId
  };
  telegramAuthState = 'none';
  saveConfigToFile();
  res.json({ success: true });
});

// 3d. Reset the API credentials — the one action that changes them.
//
// Separate from Reset Drive (which clears files) and from logout (which clears
// only the session) so that "my credentials are wrong" and "I want to start
// over" are not the same button. The session cannot outlive the credentials it
// was issued under, so it goes too; the storage chat id is not a credential and
// stays. If API_ID/API_HASH are set as environment variables they win again on
// the next restart — that is the deployment case, and it is deliberate.
app.post('/api/settings/reset-credentials', async (req, res) => {
  try {
    if (keepAliveInterval) clearInterval(keepAliveInterval);
    if (sessionSaveInterval) clearInterval(sessionSaveInterval);
    if (client) {
      try { await client.disconnect(); } catch {}
      client = null;
    }
    config = { apiId: '', apiHash: '', sessionString: '', chatId: config.chatId || '' };
    telegramAuthState = 'none';
    saveConfigToFile();
    db.logActivity('Config', 'Kredensial API Telegram direset. Perlu diisi ulang saat login berikutnya.');
    res.json({ success: true });
  } catch (err) {
    console.error('Credential reset failed:', err);
    res.status(500).json({ error: 'Gagal mereset kredensial: ' + err.message });
  }
});

// 3e. Temp mail — a throwaway mailbox for the operator of this drive.
//
// All five routes sit behind the password gate (registered after line 68), so a
// stranger cannot spend this instance's mailbox or read what arrives in it.
// None of them take `checkConfig`: the mailbox has nothing to do with the
// Telegram session, and making it depend on one would break the feature exactly
// when someone is still in the middle of setting up.
//
// Scope stops at an inbox. Nothing here submits a form on a third-party site or
// registers accounts in bulk — see the header of ./tempmail for why.
app.get('/api/tempmail/address', async (req, res) => {
  try {
    res.json({ address: (await tempmail.current())?.address || null });
  } catch (err) {
    console.error('Temp mail address failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tempmail/address', async (req, res) => {
  try {
    const out = await tempmail.create();
    db.logActivity('TempMail', 'Alamat temp mail baru dibuat: ' + out.address);
    res.json(out);
  } catch (err) {
    console.error('Temp mail create failed:', err);
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/tempmail/inbox', async (req, res) => {
  try {
    res.json({ messages: await tempmail.inbox() });
  } catch (err) {
    console.error('Temp mail inbox failed:', err);
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/tempmail/message/:id', async (req, res) => {
  try {
    res.json(await tempmail.message(req.params.id));
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error('Temp mail message failed:', err);
    res.status(status).json({ error: err.message });
  }
});

app.delete('/api/tempmail/address', async (req, res) => {
  try {
    const out = await tempmail.destroy();
    db.logActivity('TempMail', out.remoteDeleted
      ? 'Alamat temp mail dihapus.'
      : 'Alamat temp mail dibuang lokal; penghapusan di mail.tm gagal.');
    res.json(out);
  } catch (err) {
    console.error('Temp mail delete failed:', err);
    res.status(502).json({ error: err.message });
  }
});

// 4. File list
app.get('/api/files', checkConfig, (req, res) => {
  try {
    const rawFiles = db.getFiles(req.query.search, req.query.category);
    const grouped = groupSplitFiles(rawFiles);
    // The file list changes rarely but used to be re-sent on every navigation.
    // A content hash lets a reload reuse the local copy for free.
    const body = JSON.stringify(grouped);
    const etag = '"' + crypto.createHash('sha1').update(body).digest('base64url').slice(0, 16) + '"';
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(body);
  }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Shared Telegram-upload core ─────────────────────────────────────
// Dipakai /api/upload (multipart) dan /api/upload-url (unduh URL dulu).
// Caller men-stage file di tempFilePath dalam tempDir (file multer di-rename
// ke sana; hasil unduhan URL sudah ditulis di sana), lalu fungsi ini
// melanjutkan dari cek duplikat isi: sendFile Telegram, cache thumbnail,
// db.saveFile, progres, dan bersih-bersih. Return { fileKey, skipped,
// duplicateOf }. Throw saat gagal; err.sessionRevoked diset bila Telegram
// mencabut sesi (caller memetakannya ke 409). File staging dibersihkan di
// semua jalur.
async function uploadStagedFileToTelegram({ fileKey, uploadId, tempFilePath, tempDir, sourcePath, originalName, mimeType, totalSize, knownHash }) {
  const category = getCategory(originalName, mimeType);
  uploadProgress.set(uploadId, { total: 100, uploaded: 0, status: 'uploading', fileKey, filename: originalName });

  console.log(`Starting MTProto upload: ${originalName} (${totalSize}B)`);
  db.logActivity('Upload', `Memulai unggah berkas ${originalName} (${(totalSize / 1024 / 1024).toFixed(2)} MB)`);

  try {
    fs.mkdirSync(tempDir, { recursive: true });
    if (sourcePath && sourcePath !== tempFilePath) fs.renameSync(sourcePath, tempFilePath);

    // Content identity, not filename. A renamed copy of an existing photo is
    // still a duplicate and should never consume Telegram quota again.
    const contentHash = knownHash || await hashFile(tempFilePath).catch(() => null);
    const twin = contentHash ? db.getFileByHashAndSize(contentHash, totalSize) : null;
    if (twin) {
      console.log(`Skipping content duplicate: ${originalName} == ${twin.filename}`);
      db.logActivity('Upload', `Unggahan dilewati, isi sama dengan: ${twin.filename}`);
      try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
      try { if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir); } catch {}
      uploadProgress.set(uploadId, { total: 100, uploaded: 100, status: 'done', fileKey: twin.file_key, filename: originalName });
      setTimeout(() => uploadProgress.delete(uploadId), 10000);
      return { fileKey: twin.file_key, skipped: true, duplicateOf: twin.filename };
    }

    await ensureConnection();

    // Worker paralel gramjs dinaikkan untuk file besar: satu koneksi
    // MTProto lewat proxy egress jauh di bawah kemampuan jalurnya
    // (terukur ±0,5 MB/dtk pada 3 worker, 2026-12-21).
    const workers = totalSize > 100 * 1024 * 1024 ? 16
      : totalSize > 10 * 1024 * 1024 ? 8
      : TRANSFER_WORKERS;
    const message = await client.sendFile(config.chatId, {
      file: tempFilePath,
      forceDocument: true,
      workers,
      progressCallback: (progress) => {
        const pct = Math.round(progress * 100);
        const p = uploadProgress.get(uploadId);
        if (p) p.uploaded = pct;
      }
    });

    // Cleanup local temp file
    try {
      if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
      if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    } catch {}

    if (!message || !message.media || !message.media.document) {
      throw new Error('Telegram did not return a valid document media object.');
    }

    const doc = message.media.document;
    const telegramMediaId = message.id.toString();
    const accessHash = doc.accessHash.toString();
    const fileReference = doc.fileReference.toString('hex');
    const dcId = doc.dcId;

    // Cache thumbnail immediately
    let telegramThumbId = null;
    try {
      const thumbBuffer = await downloadTelegramThumb(message);
      if (thumbBuffer) {
        // Always .jpg: a native Telegram thumbnail is JPEG no matter what the
        // file it belongs to is, and naming it after the original extension is
        // what made /api/thumb serve a PDF's thumbnail as application/pdf.
        fs.writeFileSync(path.join(thumbDir, `${fileKey}.jpg`), thumbBuffer);
        console.log(`Generated thumbnail for ${originalName} (${thumbBuffer.length} bytes)`);
        telegramThumbId = 'local_cached';
      }
    } catch (thumbErr) {
      console.log('Failed to cache thumbnail on upload:', thumbErr.message);
    }

    db.saveFile(fileKey, originalName, mimeType, category, totalSize, telegramMediaId, accessHash, fileReference, telegramThumbId, dcId, contentHash);
    db.logActivity('Upload', `Selesai mengunggah ${originalName} ke Telegram`);

    const p = uploadProgress.get(uploadId);
    if (p) { p.status = 'done'; p.fileKey = fileKey; p.uploaded = 100; }
    setTimeout(() => uploadProgress.delete(uploadId), 30000);

    return { fileKey };
  } catch (err) {
    // AUTH_KEY_UNREGISTERED surfaces here, from upload.SaveFilePart, once the
    // transfer is already under way. Report it as a distinct 409 so the client
    // can tell "reconnect your Telegram account" apart from a real server fault.
    const revoked = err.sessionRevoked || markRevokedIfNeeded(err, 'upload');
    const message = revoked ? SESSION_REVOKED_MESSAGE : err.message;

    console.error('Upload failed:', err);
    db.logActivity('Upload', `Gagal mengunggah ${originalName}: ${err.message}`, 'error');
    if (sourcePath && fs.existsSync(sourcePath)) try { fs.unlinkSync(sourcePath); } catch {}
    try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir); } catch {}
    const p = uploadProgress.get(uploadId);
    if (p) { p.status = 'error'; p.error = message; if (revoked) p.sessionRevoked = true; }

    err.sessionRevoked = revoked;
    err.publicMessage = message;
    throw err;
  }
}

// ── Upload dari URL (SSRF guard) ─────────────────────────────────────
// Server mengunduh file dari URL publik lalu meneruskannya ke Telegram.
// Hanya http/https; host harus resolve ke IP publik (blokir loopback,
// RFC1918, link-local, CGNAT, dan rentang TEST-NET); redirect max 5x dan
// tiap hop dicek ulang; ukuran dibatasi MAX_UPLOAD_BYTES.
function isPublicIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    if (a === 10) return false; // RFC1918
    if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
    if (a === 192 && b === 168) return false; // RFC1918
    if (a === 127 || a === 0 || a >= 224) return false; // loopback, 0/8, multicast, 240/4
    if (a === 169 && b === 254) return false; // link-local
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
    if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
    if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
    if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
    return true;
  }
  if (v === 6) {
    const low = ip.toLowerCase();
    if (low === '::1' || low === '::') return false;
    if (low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return false; // fe80::/10
    if (low.startsWith('fc') || low.startsWith('fd')) return false; // fc00::/7 unique-local
    if (low.startsWith('ff')) return false; // multicast
    return true;
  }
  return false;
}

async function assertPublicUrl(urlObj) {
  const host = urlObj.hostname;
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new Error('URL menunjuk ke alamat privat — ditolak.');
    return;
  }
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new Error('Host tidak dapat di-resolve: ' + host);
  }
  if (!addrs.length) throw new Error('Host tidak dapat di-resolve: ' + host);
  for (const a of addrs) {
    if (!isPublicIp(a.address)) throw new Error('URL menunjuk ke alamat privat — ditolak.');
  }
}

function filenameFromContentDisposition(header) {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    const v = star[1].trim().replace(/^UTF-8''/i, '');
    try { return decodeURIComponent(v).replace(/^"|"$/g, ''); } catch { return v.replace(/^"|"$/g, ''); }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(header);
  if (plain) return (plain[1] || plain[2] || '').trim();
  return null;
}

const MIME_EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/svg+xml': '.svg', 'video/mp4': '.mp4', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/wav': '.wav',
  'application/pdf': '.pdf', 'application/zip': '.zip',
  'application/x-7z-compressed': '.7z', 'application/x-rar-compressed': '.rar',
  'text/plain': '.txt', 'text/html': '.html', 'application/json': '.json',
};

function sanitizeFilename(name) {
  let n = String(name || '').replace(/[/\\?%*:|"<>]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim().replace(/^\.+/, '');
  if (!n) n = 'file';
  if (n.length > 180) n = n.slice(0, 180);
  return n;
}

async function downloadUrlToFile(rawUrl, destPath) {
  let current = new URL(rawUrl);
  let res = null;
  for (let hop = 0; hop <= 5; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error('Hanya URL http(s) yang didukung.');
    }
    await assertPublicUrl(current);
    res = await fetch(current.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(180000),
      headers: { 'User-Agent': 'Teledrive-UrlUpload/1.0' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      if (hop === 5) throw new Error('Terlalu banyak redirect (max 5).');
      current = new URL(res.headers.get('location'), current);
      try { if (res.body) await res.body.cancel(); } catch {}
      continue;
    }
    break;
  }
  if (!res || !res.ok) throw new Error(`Gagal mengunduh URL (HTTP ${res ? res.status : '?'})`);
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > MAX_UPLOAD_BYTES) {
    throw new Error(`Ukuran file (${(len / 1024 / 1024).toFixed(1)} MB) melebihi batas ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`);
  }
  const fileStream = fs.createWriteStream(destPath);
  let received = 0;
  let lastChunk = Date.now();
  try {
    for await (const chunk of res.body) {
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) throw new Error(`Ukuran file melebihi batas ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`);
      if (Date.now() - lastChunk > 60000) throw new Error('Unduhan macet (tidak ada data 60 detik).');
      lastChunk = Date.now();
      if (!fileStream.write(chunk)) await new Promise(r => fileStream.once('drain', r));
    }
  } catch (err) {
    try { if (res.body) await res.body.cancel(); } catch {}
    throw err;
  } finally {
    fileStream.end();
    await new Promise(r => fileStream.on('finish', r));
  }
  return {
    size: received,
    contentType: (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(),
    contentDisposition: res.headers.get('content-disposition') || '',
  };
}

// 5. File Upload
// 5. File Upload
app.post('/api/upload', checkConfig, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Tidak ada file.' });

  const filePath = req.file.path;
  const originalName = req.file.originalname;
  const mimeType = req.file.mimetype || 'application/octet-stream';
  const totalSize = req.file.size;
  const fileKey = generateFileKey();
  const uploadId = req.headers['x-upload-id'] || fileKey;

  // Duplicate check
  const existing = db.getFileByNameAndSize(originalName, totalSize);
  if (existing) {
    console.log(`Skipping duplicate upload: ${originalName} (Already exists)`);
    db.logActivity('Upload', `Unggahan dilewati karena duplikat: ${originalName}`);
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
    uploadProgress.set(uploadId, { total: 100, uploaded: 100, status: 'done', fileKey: existing.file_key, filename: originalName });
    setTimeout(() => uploadProgress.delete(uploadId), 10000);
    const dupLink = directLinkFor(req, existing.file_key);
    return res.json({ success: true, fileKey: existing.file_key, filename: originalName, size: totalSize, mimeType, directLink: dupLink.directLink, directLinkExpiresAt: dupLink.directLinkExpiresAt, skipped: true });
  }

  const tempDir2 = path.join(uploadDir, uploadId);
  const tempFilePath = path.join(tempDir2, path.basename(originalName));

  // Fase Telegram berjalan di latar; request hanya menunggu ±8 detik.
  // File kecil selesai di tempat (perilaku lama), file besar menerima
  // 202 + statusUrl untuk di-polling — bukan 502 timeout dari relay
  // padahal upload-nya sendiri berhasil.
  const job = trackJob(uploadId, originalName, totalSize,
    uploadStagedFileToTelegram({ fileKey, uploadId, tempFilePath, tempDir: tempDir2, sourcePath: filePath, originalName, mimeType, totalSize }));
  if (!await waitJob(job, 8000)) {
    return res.status(202).json({ success: true, accepted: true, uploadId, filename: originalName, size: totalSize, status: 'uploading', statusUrl: `/api/upload-status/${encodeURIComponent(uploadId)}` });
  }
  if (job.state === 'error') {
    const err = job.error;
    if (err.sessionRevoked) {
      return res.status(409).json({ error: err.publicMessage || SESSION_REVOKED_MESSAGE, sessionRevoked: true });
    }
    return res.status(500).json({ error: err.publicMessage || err.message });
  }
  const result = job.result;
  const link = directLinkFor(req, result.fileKey);
  return res.json({ success: true, fileKey: result.fileKey, filename: originalName, size: totalSize, mimeType, directLink: link.directLink, directLinkExpiresAt: link.directLinkExpiresAt, ...(result.skipped ? { skipped: true, duplicateOf: result.duplicateOf } : {}) });
});

// 5b2. Upload dari URL — bot / AI kirim link, server yang mengunduh.
// POST JSON { url, filename? } atau GET ?url=...&filename=... supaya bot yang
// cuma bisa fetch URL polos tetap bisa memakainya. Auth sama seperti endpoint
// lain (cookie sesi, Bearer session token, atau Bearer/?api_key= DRIVE_API_KEY).
// Respons membawa directLink ke file di Teledrive ini.
app.all('/api/upload-url', checkConfig, async (req, res) => {
  const isGet = req.method === 'GET';
  const rawUrl = (isGet ? req.query.url : (req.body && req.body.url)) || '';
  const wantedName = (isGet ? req.query.filename : (req.body && req.body.filename)) || '';
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return res.status(400).json({ error: 'Parameter url wajib diisi.' });
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return res.status(400).json({ error: 'URL tidak valid.' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return res.status(400).json({ error: 'Hanya URL http(s) yang didukung.' });
  }

  const fileKey = generateFileKey();
  const uploadId = req.headers['x-upload-id'] || fileKey;
  const tempDir2 = path.join(uploadDir, uploadId);
  const stagedPath = path.join(tempDir2, 'download.bin');

  // Unduh + teruskan ke Telegram di latar; request menunggu ±8 detik saja.
  // File kecil selesai di tempat seperti dulu, file besar menerima
  // 202 + statusUrl (polling sampai done, di sana ada directLink).
  const work = (async () => {
    try {
      fs.mkdirSync(tempDir2, { recursive: true });
      const dl = await downloadUrlToFile(parsed.toString(), stagedPath);

      let originalName = typeof wantedName === 'string' && wantedName.trim()
        ? sanitizeFilename(wantedName)
        : null;
      if (!originalName) {
        originalName = sanitizeFilename(filenameFromContentDisposition(dl.contentDisposition) || '');
        if (!originalName || originalName === 'file') {
          try {
            originalName = sanitizeFilename(decodeURIComponent(parsed.pathname.split('/').pop() || ''));
          } catch { originalName = 'file'; }
        }
      }
      if (!path.extname(originalName) && dl.contentType && MIME_EXT[dl.contentType]) {
        originalName += MIME_EXT[dl.contentType];
      }
      const mimeType = dl.contentType || 'application/octet-stream';
      const tempFilePath = path.join(tempDir2, path.basename(originalName));

      const result = await uploadStagedFileToTelegram({ fileKey, uploadId, tempFilePath, tempDir: tempDir2, sourcePath: stagedPath, originalName, mimeType, totalSize: dl.size });
      return { fileKey: result.fileKey, filename: originalName, size: dl.size, mimeType, skipped: result.skipped, duplicateOf: result.duplicateOf };
    } catch (err) {
      try { if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch {}
      try { if (fs.existsSync(tempDir2)) fs.rmdirSync(tempDir2); } catch {}
      const p = uploadProgress.get(uploadId);
      if (p && p.status !== 'error') { p.status = 'error'; p.error = err.message; }
      throw err;
    }
  })();
  const job = trackJob(uploadId, null, null, work);
  if (!await waitJob(job, 8000)) {
    return res.status(202).json({ success: true, accepted: true, uploadId, status: 'uploading', statusUrl: `/api/upload-status/${encodeURIComponent(uploadId)}` });
  }
  if (job.state === 'error') {
    const err = job.error;
    if (err.sessionRevoked) {
      return res.status(409).json({ error: err.publicMessage || SESSION_REVOKED_MESSAGE, sessionRevoked: true });
    }
    return res.status(500).json({ error: err.publicMessage || err.message });
  }
  const r = job.result;
  const link = directLinkFor(req, r.fileKey);
  return res.json({
    success: true,
    fileKey: r.fileKey,
    filename: r.filename,
    size: r.size,
    mimeType: r.mimeType,
    directLink: link.directLink,
    directLinkExpiresAt: link.directLinkExpiresAt,
    // Alias kompatibilitas: dulu link ini membawa API key mentah; sekarang
    // isinya sama dengan directLink (token bertanda tangan per-file).
    directLinkWithKey: link.directLink,
    ...(r.skipped ? { skipped: true, duplicateOf: r.duplicateOf } : {}),
  });
});


// ── Upload chunked paralel (file besar s.d. 2 GiB) ────────────────────
// Sekali-kirim lewat jalur publik mustahil untuk file besar: Cloudflare
// membatasi body per request dan relay punya timeout, sementara fase
// Telegram sendiri berjalan ±0,5 MB/dtk. Protokolnya:
//   POST /api/upload-init     {filename,size,mimeType?,sha256?}
//                             -> {uploadId, chunkSize, totalChunks}
//   PUT  /api/upload-chunk/:uploadId/:index   body mentah potongan,
//        header opsional X-Chunk-Sha256 (diverifikasi; salah -> 422,
//        potongan tidak disimpan, klien mengulang potongan itu saja)
//        Potongan boleh paralel & urutan bebas; PUT ulang idempoten.
//   POST /api/upload-complete/:uploadId {sha256?}
//        Rakit + verifikasi ukuran & SHA-256 file utuh, lalu teruskan ke
//        Telegram di latar -> 202 + statusUrl (atau langsung done bila
//        cepat). File parsial/korup tidak pernah tercatat di DB.
//   GET  /api/upload-status/:uploadId
//        receiving | assembling | uploading | done | error; saat done
//        membawa fileKey + directLink bertanda tangan.
//   DELETE /api/upload-session/:uploadId  batalkan & bersihkan staging.
// Sesi disimpan di disk (meta.json) sehingga restart app tidak
// menghilangkan potongan yang sudah diterima; sesi assembling/uploading
// dilanjutkan otomatis saat boot.
const chunkedDir = path.join(uploadDir, 'chunked');
fs.mkdirSync(chunkedDir, { recursive: true });
const CHUNKED_TTL_MS = 24 * 60 * 60 * 1000;

function chunkSessionDir(uploadId) {
  if (!/^[a-f0-9]{32}$/.test(uploadId || '')) return null;
  return path.join(chunkedDir, uploadId);
}
function readChunkMeta(uploadId) {
  const dir = chunkSessionDir(uploadId);
  if (!dir) return null;
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); }
  catch { return null; }
}
function writeChunkMeta(uploadId, meta) {
  const dir = chunkSessionDir(uploadId);
  meta.updatedAt = Date.now();
  const tmp = path.join(dir, 'meta.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(meta));
  fs.renameSync(tmp, path.join(dir, 'meta.json'));
}
function expectedChunkSize(meta, index) {
  if (index < meta.totalChunks - 1) return meta.chunkSize;
  return meta.size - meta.chunkSize * (meta.totalChunks - 1);
}

app.post('/api/upload-init', checkConfig, (req, res) => {
  const { filename, size, mimeType, sha256 } = req.body || {};
  const originalName = sanitizeFilename(typeof filename === 'string' ? filename : '');
  const totalSize = Number(size);
  if (!Number.isFinite(totalSize) || totalSize < 0 || !Number.isInteger(totalSize)) {
    return res.status(400).json({ error: 'Parameter size (byte, bilangan bulat >= 0) wajib diisi.' });
  }
  if (totalSize > MAX_UPLOAD_BYTES) {
    return res.status(413).json({ error: `Ukuran file ${(totalSize / 1024 / 1024).toFixed(1)} MiB melebihi batas maksimal Telegram ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB per file.` });
  }
  const wantedHash = typeof sha256 === 'string' && /^[a-f0-9]{64}$/i.test(sha256) ? sha256.toLowerCase() : null;
  // Duplikat isi: tidak perlu kirim byte apa pun.
  if (wantedHash) {
    const twin = db.getFileByHashAndSize(wantedHash, totalSize);
    if (twin) {
      const link = directLinkFor(req, twin.file_key);
      return res.json({ success: true, skipped: true, fileKey: twin.file_key, filename: twin.filename, size: totalSize, directLink: link.directLink, directLinkExpiresAt: link.directLinkExpiresAt });
    }
  }
  const uploadId = crypto.randomBytes(16).toString('hex');
  const totalChunks = totalSize === 0 ? 0 : Math.ceil(totalSize / UPLOAD_CHUNK_BYTES);
  const meta = {
    uploadId, filename: originalName, size: totalSize,
    mimeType: typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream',
    sha256: wantedHash, chunkSize: UPLOAD_CHUNK_BYTES, totalChunks,
    received: {}, state: 'receiving', fileKey: generateFileKey(),
    createdAt: Date.now(), updatedAt: Date.now(), result: null, error: null,
  };
  fs.mkdirSync(chunkSessionDir(uploadId), { recursive: true });
  writeChunkMeta(uploadId, meta);
  return res.json({ success: true, uploadId, filename: originalName, size: totalSize, chunkSize: meta.chunkSize, totalChunks, maxUploadBytes: MAX_UPLOAD_BYTES });
});

app.put('/api/upload-chunk/:uploadId/:index', checkConfig, (req, res) => {
  const { uploadId } = req.params;
  const index = Number(req.params.index);
  const meta = readChunkMeta(uploadId);
  if (!meta) return res.status(404).json({ error: 'Sesi upload tidak ditemukan (mungkin kedaluwarsa). Mulai lagi dari /api/upload-init.' });
  if (meta.state !== 'receiving') return res.status(409).json({ error: `Sesi upload sudah berstatus ${meta.state}, potongan tidak diterima lagi.` });
  if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
    return res.status(400).json({ error: `Indeks potongan harus 0..${meta.totalChunks - 1}.` });
  }
  const expected = expectedChunkSize(meta, index);
  const dir = chunkSessionDir(uploadId);
  const partPath = path.join(dir, `part-${index}`);
  const tmpPath = `${partPath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  const hash = crypto.createHash('sha256');
  let receivedBytes = 0;
  let failed = false;
  const out = fs.createWriteStream(tmpPath);
  req.on('data', (chunk) => {
    receivedBytes += chunk.length;
    if (receivedBytes > expected) {
      failed = true;
      req.destroy();
      out.destroy();
      try { fs.unlinkSync(tmpPath); } catch {}
      if (!res.headersSent) res.status(413).json({ error: `Potongan ${index} melebihi ukuran yang diharapkan (${expected} byte).` });
      return;
    }
    hash.update(chunk);
    if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }
  });
  req.on('end', () => {
    if (failed) return;
    out.end(() => {
      const digest = hash.digest('hex');
      const declared = String(req.headers['x-chunk-sha256'] || '').toLowerCase();
      if (receivedBytes !== expected) {
        try { fs.unlinkSync(tmpPath); } catch {}
        return res.status(422).json({ error: `Potongan ${index} tidak utuh: diterima ${receivedBytes} dari ${expected} byte. Kirim ulang potongan ini.` });
      }
      if (declared && declared !== digest) {
        try { fs.unlinkSync(tmpPath); } catch {}
        return res.status(422).json({ error: `SHA-256 potongan ${index} tidak cocok. Kirim ulang potongan ini.` });
      }
      fs.renameSync(tmpPath, partPath);
      // Meta dibaca ulang: potongan paralel lain mungkin baru saja tercatat.
      const fresh = readChunkMeta(uploadId) || meta;
      fresh.received[index] = digest;
      writeChunkMeta(uploadId, fresh);
      const receivedCount = Object.keys(fresh.received).length;
      return res.json({ success: true, uploadId, index, receivedChunks: receivedCount, totalChunks: fresh.totalChunks, complete: receivedCount === fresh.totalChunks });
    });
  });
  req.on('error', () => {
    out.destroy();
    try { fs.unlinkSync(tmpPath); } catch {}
    if (!res.headersSent) res.status(400).json({ error: 'Koneksi terputus saat menerima potongan. Kirim ulang potongan ini.' });
  });
});

// Rakit potongan -> verifikasi -> Telegram. Dipakai complete + resume boot.
async function finishChunkedUpload(uploadId) {
  const meta = readChunkMeta(uploadId);
  if (!meta) throw new Error('Sesi upload tidak ditemukan.');
  if (meta.state === 'done' && meta.result) return meta.result;
  const dir = chunkSessionDir(uploadId);
  // Crash setelah Telegram+DB selesai tapi sebelum meta ditandai done:
  // file sudah jadi, jangan unggah ulang.
  const already = db.getFile(meta.fileKey) || (meta.sha256 ? db.getFileByHashAndSize(meta.sha256, meta.size) : null);
  if (already) {
    meta.state = 'done'; meta.error = null;
    meta.result = { fileKey: already.file_key, filename: meta.filename, size: meta.size, mimeType: meta.mimeType, sha256: meta.sha256, skipped: already.file_key !== meta.fileKey, duplicateOf: null };
    writeChunkMeta(uploadId, meta);
    return meta.result;
  }
  meta.state = 'assembling'; meta.error = null; writeChunkMeta(uploadId, meta);

  const assembledDir0 = path.join(dir, 'assembled');
  const assembledPath0 = path.join(assembledDir0, path.basename(meta.filename));
  const haveAssembled = fs.existsSync(assembledPath0) && fs.statSync(assembledPath0).size === meta.size;
  const missing = [];
  for (let i = 0; i < meta.totalChunks; i++) {
    if (!meta.received[i] || !fs.existsSync(path.join(dir, `part-${i}`))) missing.push(i);
  }
  if (missing.length && !haveAssembled) {
    meta.state = 'receiving'; writeChunkMeta(uploadId, meta);
    const err = new Error(`Potongan belum lengkap: kurang ${missing.length} dari ${meta.totalChunks}.`);
    err.missing = missing.slice(0, 1000);
    err.incomplete = true;
    throw err;
  }

  const assembledDir = assembledDir0;
  fs.mkdirSync(assembledDir, { recursive: true });
  const assembledPath = assembledPath0;
  const partialPath = `${assembledPath}.partial`;
  const hash = crypto.createHash('sha256');
  let assembledBytes = 0;
  try {
    const out = haveAssembled ? null : fs.createWriteStream(partialPath);
    const sources = haveAssembled
      ? [assembledPath]
      : Array.from({ length: meta.totalChunks }, (_, i) => path.join(dir, `part-${i}`));
    for (const sourcePath of sources) {
      for await (const chunk of fs.createReadStream(sourcePath)) {
        hash.update(chunk);
        assembledBytes += chunk.length;
        if (out && !out.write(chunk)) await new Promise(r => out.once('drain', r));
      }
    }
    if (out) {
      out.end();
      await new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
    }
  } catch (err) {
    try { fs.unlinkSync(partialPath); } catch {}
    meta.state = 'receiving'; writeChunkMeta(uploadId, meta);
    throw err;
  }
  const digest = hash.digest('hex');
  if (assembledBytes !== meta.size) {
    try { fs.unlinkSync(partialPath); } catch {}
    meta.state = 'error'; meta.error = `Ukuran hasil rakitan ${assembledBytes} != deklarasi ${meta.size}. File tidak dicatat.`;
    writeChunkMeta(uploadId, meta);
    throw new Error(meta.error);
  }
  if (meta.sha256 && meta.sha256 !== digest) {
    try { fs.unlinkSync(partialPath); } catch {}
    meta.state = 'error'; meta.error = 'SHA-256 file utuh tidak cocok dengan deklarasi. File tidak dicatat; periksa potongan lalu ulangi.';
    writeChunkMeta(uploadId, meta);
    throw new Error(meta.error);
  }
  if (!haveAssembled) fs.renameSync(partialPath, assembledPath);
  // Potongan tidak dibutuhkan lagi setelah rakitan terverifikasi.
  for (let i = 0; i < meta.totalChunks; i++) {
    try { fs.unlinkSync(path.join(dir, `part-${i}`)); } catch {}
  }

  meta.state = 'uploading'; writeChunkMeta(uploadId, meta);
  try {
    const result = await uploadStagedFileToTelegram({
      fileKey: meta.fileKey, uploadId, tempFilePath: assembledPath, tempDir: assembledDir,
      originalName: meta.filename, mimeType: meta.mimeType, totalSize: meta.size, knownHash: digest,
    });
    const fresh = readChunkMeta(uploadId) || meta;
    fresh.state = 'done';
    fresh.result = { fileKey: result.fileKey, filename: meta.filename, size: meta.size, mimeType: meta.mimeType, sha256: digest, skipped: !!result.skipped, duplicateOf: result.duplicateOf || null };
    fresh.error = null;
    writeChunkMeta(uploadId, fresh);
    return fresh.result;
  } catch (err) {
    const fresh = readChunkMeta(uploadId) || meta;
    fresh.state = 'error';
    fresh.error = err.publicMessage || err.message;
    writeChunkMeta(uploadId, fresh);
    throw err;
  }
}

app.post('/api/upload-complete/:uploadId', checkConfig, async (req, res) => {
  const { uploadId } = req.params;
  const meta = readChunkMeta(uploadId);
  if (!meta) return res.status(404).json({ error: 'Sesi upload tidak ditemukan (mungkin kedaluwarsa).' });
  const declared = req.body && typeof req.body.sha256 === 'string' ? req.body.sha256.toLowerCase() : null;
  if (declared && /^[a-f0-9]{64}$/.test(declared) && !meta.sha256) {
    meta.sha256 = declared;
    writeChunkMeta(uploadId, meta);
  }
  if (meta.state === 'done' && meta.result) {
    const link = directLinkFor(req, meta.result.fileKey);
    return res.json({ success: true, status: 'done', ...meta.result, directLink: link.directLink, directLinkExpiresAt: link.directLinkExpiresAt });
  }
  let job = uploadJobs.get(uploadId);
  if (!job || job.state === 'error') {
    job = trackJob(uploadId, meta.filename, meta.size, finishChunkedUpload(uploadId));
  }
  if (!await waitJob(job, 8000)) {
    return res.status(202).json({ success: true, accepted: true, uploadId, status: 'uploading', statusUrl: `/api/upload-status/${encodeURIComponent(uploadId)}` });
  }
  if (job.state === 'error') {
    const err = job.error;
    if (err.incomplete) return res.status(409).json({ error: err.message, missing: err.missing });
    if (err.sessionRevoked) return res.status(409).json({ error: err.publicMessage || SESSION_REVOKED_MESSAGE, sessionRevoked: true });
    return res.status(500).json({ error: err.publicMessage || err.message });
  }
  const link = directLinkFor(req, job.result.fileKey);
  return res.json({ success: true, status: 'done', ...job.result, directLink: link.directLink, directLinkExpiresAt: link.directLinkExpiresAt });
});

app.get('/api/upload-status/:uploadId', (req, res) => {
  const { uploadId } = req.params;
  const meta = readChunkMeta(uploadId);
  const job = uploadJobs.get(uploadId);
  const progress = uploadProgress.get(uploadId);
  if (meta) {
    const out = {
      success: true, uploadId, status: meta.state, filename: meta.filename, size: meta.size,
      receivedChunks: Object.keys(meta.received || {}).length, totalChunks: meta.totalChunks,
    };
    if (progress && typeof progress.uploaded === 'number') out.telegramProgress = progress.uploaded;
    if (meta.state === 'done' && meta.result) {
      const link = directLinkFor(req, meta.result.fileKey);
      Object.assign(out, meta.result, { directLink: link.directLink, directLinkExpiresAt: link.directLinkExpiresAt });
    }
    if (meta.state === 'error') out.error = meta.error || 'Upload gagal.';
    return res.json(out);
  }
  if (job) {
    const out = { success: true, uploadId, status: job.state === 'uploading' ? 'uploading' : job.state, filename: job.filename, size: job.size };
    if (progress && typeof progress.uploaded === 'number') out.telegramProgress = progress.uploaded;
    if (job.state === 'done' && job.result) {
      const r = job.result;
      const link = directLinkFor(req, r.fileKey);
      Object.assign(out, {
        fileKey: r.fileKey, filename: r.filename || job.filename, size: r.size != null ? r.size : job.size,
        mimeType: r.mimeType, skipped: !!r.skipped, duplicateOf: r.duplicateOf || null,
        directLink: link.directLink, directLinkExpiresAt: link.directLinkExpiresAt,
      });
    }
    if (job.state === 'error') out.error = (job.error && (job.error.publicMessage || job.error.message)) || 'Upload gagal.';
    return res.json(out);
  }
  if (progress) return res.json({ success: true, uploadId, status: progress.status, telegramProgress: progress.uploaded, fileKey: progress.fileKey || null, filename: progress.filename || null });
  return res.status(404).json({ error: 'Upload tidak ditemukan (mungkin sudah kedaluwarsa).' });
});

app.delete('/api/upload-session/:uploadId', checkConfig, (req, res) => {
  const dir = chunkSessionDir(req.params.uploadId);
  if (!dir || !fs.existsSync(dir)) return res.status(404).json({ error: 'Sesi upload tidak ditemukan.' });
  fs.rmSync(dir, { recursive: true, force: true });
  uploadJobs.delete(req.params.uploadId);
  return res.json({ success: true });
});

// Terbitkan directLink baru untuk file yang sudah ada (token lama
// kedaluwarsa / link hilang). Butuh auth biasa.
app.get('/api/files/:fileKey/link', checkConfig, (req, res) => {
  const file = db.getFile(req.params.fileKey);
  if (!file) return res.status(404).json({ error: 'File tidak ditemukan.' });
  const link = directLinkFor(req, file.file_key);
  return res.json({ success: true, fileKey: file.file_key, filename: file.filename, size: file.total_size, directLink: link.directLink, directLinkExpiresAt: link.directLinkExpiresAt });
});

// Resume sesi chunked yang terputus restart + sapu staging kedaluwarsa.
function sweepChunkedSessions() {
  let names = [];
  try { names = fs.readdirSync(chunkedDir); } catch { return; }
  for (const name of names) {
    const meta = readChunkMeta(name);
    if (!meta) continue;
    const age = Date.now() - (meta.updatedAt || meta.createdAt || 0);
    if ((meta.state === 'assembling' || meta.state === 'uploading') && !uploadJobs.has(name)) {
      console.log(`Melanjutkan upload chunked terputus: ${meta.filename} (${name})`);
      trackJob(name, meta.filename, meta.size, finishChunkedUpload(name));
    } else if (age > CHUNKED_TTL_MS && meta.state !== 'uploading' && meta.state !== 'assembling') {
      fs.rmSync(path.join(chunkedDir, name), { recursive: true, force: true });
    }
  }
}
setTimeout(sweepChunkedSessions, 15000).unref();
setInterval(sweepChunkedSessions, 60 * 60 * 1000).unref();

// 5b. Upload progress SSE
app.get('/api/upload-progress/:uploadId', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const { uploadId } = req.params;
  const interval = setInterval(() => {
    const p = uploadProgress.get(uploadId);
    if (p) {
      res.write(`data: ${JSON.stringify(p)}\n\n`);
      if (p.status === 'done' || p.status === 'error') {
        clearInterval(interval);
        res.end();
      }
    } else {
      res.write(`data: ${JSON.stringify({ status: 'unknown' })}\n\n`);
    }
  }, 500);

  req.on('close', () => clearInterval(interval));
});

// 5c. Get all active background uploads
app.get('/api/uploads', (req, res) => {
  const uploads = {};
  uploadProgress.forEach((value, key) => { uploads[key] = value; });
  res.json(uploads);
});

/* ══════════════════════════════════════════════════════════════════════════
   6. THUMBNAILS
   --------------------------------------------------------------------------
   The grid asks for one of these per visible card, so this route is what makes
   the drive feel fast or slow. Four rules keep it cheap:

   1. Cached thumbnails use a short private cache because on-disk thumbnails
      are evicted by the bounded ephemeral cache.

   2. Telegram's own thumbnail is the only source consulted by default. It is a
      few KB and rides along with the message we already look up by id.

   3. All media categories first request Telegram's native thumbnail. Downloading
      the original just to shrink it is capped by THUMB_AUTO_BYTES.

   4. Concurrency is capped. A 50-card grid used to fire 50 simultaneous
      getMessages/downloadMedia calls — which is precisely how scrolling earned
      a FLOOD_WAIT. THUMB_CONCURRENCY run at a time and the rest wait for a slot.
   ══════════════════════════════════════════════════════════════════════════ */

/* Untuk deployment RAM kecil, fallback yang mengunduh file asli demi thumbnail
   hanya dipakai pada file <= THUMB_AUTO_BYTES. Thumbnail Telegram dicoba dulu. */
const THUMB_AUTO_BYTES = Number(process.env.THUMB_AUTO_BYTES) || 4 * 1024 * 1024;
const PREVIEW_COMPRESS_MAX_BYTES = Number(process.env.PREVIEW_COMPRESS_MAX_BYTES) || 4 * 1024 * 1024;
const THUMB_CONCURRENCY = Math.max(1, Number(process.env.THUMB_CONCURRENCY) || 4);
const THUMB_MISS_TTL_MS = 60 * 1000;   // how long "no thumbnail" is trusted before retry
const BROWSER_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp']);

// fileKey -> when we last failed to produce a thumbnail. Without this, a file
// that genuinely has none is re-requested from Telegram on every single render.
const thumbMisses = new Map();

function thumbMissedRecently(fileKey) {
  const at = thumbMisses.get(fileKey);
  if (!at) return false;
  if (Date.now() - at > THUMB_MISS_TTL_MS) { thumbMisses.delete(fileKey); return false; }
  return true;
}

let thumbActive = 0;
const thumbWaiting = [];

// Minimal semaphore. Every acquire must be paired with a release in a finally,
// or the queue stalls permanently.
function acquireThumbSlot() {
  if (thumbActive < THUMB_CONCURRENCY) {
    thumbActive++;
    return Promise.resolve();
  }
  return new Promise(resolve => thumbWaiting.push(resolve));
}

function releaseThumbSlot() {
  const next = thumbWaiting.shift();
  if (next) next();        // hand the slot straight over; the count is unchanged
  else thumbActive--;
}

// Konversi Office (LibreOffice) berat — satu saja dalam satu waktu, supaya
// grid yang membuka banyak .docx tidak menenggelamkan VM.
let officeActive = 0;
const officeWaiting = [];
function acquireOfficeSlot() {
  if (officeActive < 1) {
    officeActive++;
    return Promise.resolve();
  }
  return new Promise(resolve => officeWaiting.push(resolve));
}
function releaseOfficeSlot() {
  const next = officeWaiting.shift();
  if (next) next();
  else officeActive--;
}

// A native Telegram thumbnail is always JPEG regardless of what the file it
// belongs to is, so serving it under the original extension mislabelled it:
// the thumbnail of a PDF went out as application/pdf and no <img> would render
// it. Anything that is not a browser-renderable image extension is declared
// image/jpeg.
function thumbContentType(filePath) {
  const e = path.extname(filePath).toLowerCase();
  if (e === '.webp') return 'image/webp';
  if (BROWSER_IMAGE_EXTS.has(e)) return getMimeTypeByFilename(filePath);
  return 'image/jpeg';
}

function sendCachedThumb(res, filePath) {
  // A file_key never changes, so its derivative is immutable. Browser and
  // service-worker caches can keep it forever without a single revalidation;
  // a fresh file always arrives under a fresh key.
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Type', thumbContentType(filePath));
  return sendCacheFile(res, filePath);
}

// Negative caching prevents repeated Telegram lookups for files with no thumb.
function sendNoThumb(res) {
  res.setHeader('Cache-Control', 'public, max-age=60');
  return res.status(404).end();
}

// ── Tile bermerek ──────────────────────────────────────────────────────────
// Berkas yang tidak bisa menghasilkan thumbnail asli (arsip, teks, audio tanpa
// cover, Office yang gagal dirender, dsb.) tetap diberi gambar: tile 400×400
// dengan warna per kategori + ekstensi besar + nama berkas. Tile disimpan
// sebagai `.tile.webp` — terpisah dari `.webp` asli — supaya tile tidak pernah
// menutupi thumbnail asli yang berhasil dibuat belakangan; urutan kandidat di
// endpoint memeriksa `.webp`/`.jpg` dulu.
const TILE_COLORS = { image: '#2563eb', video: '#7c3aed', document: '#b45309', audio: '#059669', archive: '#475569', other: '#475569' };
const TILE_ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.apk']);
const TILE_AUDIO_EXTS = new Set(['.mp3', '.m4a', '.flac', '.wav', '.ogg', '.aac', '.opus']);
function escXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function tileCategoryFor(file) {
  const ext = (path.extname(file.filename || '') || '').toLowerCase();
  if (TILE_ARCHIVE_EXTS.has(ext)) return 'archive';
  if (TILE_AUDIO_EXTS.has(ext)) return 'audio';
  if (file.category && TILE_COLORS[file.category]) return file.category;
  return 'other';
}
async function buildTileThumb(fileKey, file) {
  if (!sharp) return null;
  const ext = ((path.extname(file.filename || '') || '').replace('.', '') || '?').toUpperCase().slice(0, 6);
  const cat = tileCategoryFor(file);
  const color = TILE_COLORS[cat] || TILE_COLORS.other;
  const label = cat === 'archive' ? 'ARSIP' : cat === 'audio' ? 'AUDIO' : cat === 'document' ? 'DOKUMEN' : cat === 'video' ? 'VIDEO' : cat === 'image' ? 'GAMBAR' : 'BERKAS';
  const name = escXml((file.filename || 'berkas').replace(/\.[^.]+$/, '').slice(0, 40));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="${color}"/><rect y="300" width="400" height="100" fill="#00000033"/><text x="200" y="185" font-family="sans-serif" font-size="76" font-weight="bold" fill="#ffffff" text-anchor="middle">${escXml(ext)}</text><text x="200" y="235" font-family="sans-serif" font-size="22" fill="#ffffff" opacity="0.85" text-anchor="middle">${label}</text><text x="200" y="352" font-family="sans-serif" font-size="21" fill="#ffffff" text-anchor="middle">${name}</text></svg>`;
  const out = path.join(thumbDir, `${fileKey}.tile.webp`);
  const buf = await sharp(Buffer.from(svg)).webp({ quality: 80 }).toBuffer();
  fs.writeFileSync(out, buf);
  db.updateFileThumb(fileKey, 'local_cached');
  return out;
}

// Kenali jenis berkas dari beberapa byte pertama. Dipakai hanya ketika nama
// berkas dan mimeType sama-sama tidak memberi petunjuk, mis. berkas kiriman
// Telegram yang tersimpan sebagai application/octet-stream tanpa ekstensi.
function sniffImageKind(buf) {
  if (!buf || buf.length < 12) return null;
  const b = buf;
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { exts: ['.jpg'], mime: 'image/jpeg' };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return { exts: ['.png'], mime: 'image/png' };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { exts: ['.gif'], mime: 'image/gif' };
  const head4 = b.slice(0, 4).toString('latin1');
  if (head4 === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return { exts: ['.webp'], mime: 'image/webp' };
  if (b.slice(0, 5).toString('latin1') === '%PDF-') return { exts: ['.pdf'], mime: 'application/pdf' };
  // HEIF/HEIC: kotak 'ftyp' dengan brand heic/heif/mif1 di offset 4.
  if (b.slice(4, 8).toString('latin1') === 'ftyp') {
    const brand = b.slice(8, 12).toString('latin1').toLowerCase();
    if (brand.startsWith('heic') || brand.startsWith('heif') || brand === 'mif1' || brand === 'msf1') {
      return { exts: ['.heic', '.heif'], mime: 'image/heic' };
    }
    if (brand.indexOf('qt') === 0) return { exts: ['.mov'], mime: 'video/quicktime' };
    return { exts: ['.mp4'], mime: 'video/mp4' };
  }
  return null;
}

// Ukuran berkas yang dilaporkan Telegram sendiri untuk sebuah pesan media.
app.get('/api/thumb/:fileKey', checkConfig, async (req, res) => {
  const { fileKey } = req.params;
  try {
    const file = db.getFile(fileKey);
    if (!file) return res.status(404).end();

    const ext = path.extname(file.filename) || '';
    const candidates = [
      path.join(thumbDir, `${fileKey}.webp`),   // written by the Sharp path
      path.join(thumbDir, `${fileKey}.jpg`),    // written by the native path
      path.join(thumbDir, `${fileKey}.tile.webp`), // branded tile fallback
      path.join(thumbDir, `${fileKey}${ext}`),  // legacy: original extension
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return sendCachedThumb(res, p);
    }

    if (!file.telegram_media_id) {
      const t = await buildTileThumb(fileKey, file).catch(() => null);
      if (t) return sendCachedThumb(res, t);
      return sendNoThumb(res);
    }
    if (thumbMissedRecently(fileKey)) return sendNoThumb(res);

    const IMAGE_EXTS_SET = new Set(['.jpg','.jpeg','.png','.gif','.bmp','.webp','.heic','.heif','.tiff','.tif','.avif']);
    const VIDEO_EXTS_SET = new Set(['.mp4','.mov','.m4v','.webm','.mkv','.avi','.3gp','.wmv','.flv','.mpg','.mpeg','.ts']);
    const strippedName = file.filename.replace(/\.part\d+$/i, '');
    const realExt = path.extname(strippedName).toLowerCase();
    /* Sebagian berkas tersimpan tanpa ekstensi sama sekali (nama aslinya
       memang begitu di Telegram). Kategori dari MIME yang tersimpan di baris
       itu dipakai sebagai gantinya, supaya fotonya tetap bisa dibuatkan
       pratinjau alih-alih berhenti sebagai dokumen tak dikenal. */
    const mimeAwal = String(file.mime_type || '');
    const isImageFile = file.category === 'image' || IMAGE_EXTS_SET.has(realExt);
    const isVideoFile = file.category === 'video' || VIDEO_EXTS_SET.has(realExt);
    const isPdfFile = realExt === '.pdf' || mimeAwal === 'application/pdf';
    const OFFICE_EXTS_SET = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf']);
    const isOfficeFile = OFFICE_EXTS_SET.has(realExt);
    const totalSize = Number(file.total_size) || 0;
    // Native Telegram thumbs are checked for every kind first. Original-file
    // fallback is limited by size to protect small RAM instances.
    const maySharp = !!sharp && (isImageFile || isVideoFile || isPdfFile || isOfficeFile) &&
      totalSize > 0 && totalSize <= THUMB_AUTO_BYTES;

    const nativePath = path.join(thumbDir, `${fileKey}.jpg`);
    const webpPath = path.join(thumbDir, `${fileKey}.webp`);

    // Two requests for the same key arriving together — grid and list both
    // mounted, or a fast re-render — share one piece of work.
    const built = await dedupeCacheWork(`thumb:${fileKey}:${maySharp ? 'full' : 'native'}`, async () => {
      await acquireThumbSlot();
      try {
        await ensureConnection();
        const messages = await client.getMessages(config.chatId, { ids: [parseInt(file.telegram_media_id)] });
        const msg = messages && messages[0];
        if (!msg || !msg.media) return null;

        const thumbBuffer = await downloadTelegramThumb(msg);
        if (thumbBuffer) {
          fs.writeFileSync(nativePath, thumbBuffer);
          db.updateFileThumb(fileKey, 'local_cached');
          return nativePath;
        }

        if (!maySharp) return null;

        /* Ekstensi tmp harus diambil dari nama setelah sufiks .partN dibuang dan
           dalam huruf kecil. Memakai `ext` apa adanya pernah menghasilkan
           "thumb_tmp_sync_11.part1", dan Sharp menolak berkas dengan akhiran itu
           sebelum sempat membaca isinya. */
        const thumbExt = realExtOf(file.filename) || ext || '.bin';
        const tmpPath = path.join(require('os').tmpdir(), `thumb_tmp_${fileKey}${thumbExt}`);
        try {
          console.log(`Thumbnail from original (${(totalSize / 1024 / 1024).toFixed(1)} MB): ${file.filename}`);

          /* Berkas besar dipecah jadi .part1, .part2, ... dan satu bagian bukan
             berkas yang sah: .mov bagian pertama tidak punya moov atom, jadi
             ffmpeg menolak dengan "moov atom not found" sementara ukurannya
             tampak wajar. Semua bagian digabung dulu lewat jalur yang sama yang
             dipakai pratinjau, lalu frame diambil dari hasil gabungannya. */
          const resolved = await resolveFileParts(fileKey);
          let sourcePath = null;
          if (resolved && resolved.isSplit) {
            sourcePath = await ensureMergedCache(fileKey, resolved.parts, resolved.baseName);
          } else {
            let downloaded = await client.downloadMedia(msg.media, { workers: TRANSFER_WORKERS });
            if (!downloaded || !downloaded.length) return null;
            fs.writeFileSync(tmpPath, downloaded);
            sourcePath = tmpPath;
          }
          if (!sourcePath || !fs.existsSync(sourcePath)) return null;

          /* Kalau nama dan mimeType tidak mengenali jenis berkasnya, isi yang
             menentukan. Berlaku untuk berkas yang datang sebagai
             application/octet-stream tanpa ekstensi — dan ternyata banyak juga
             yang berupa foto. */
          let kind = isPdfFile ? 'pdf' : (isOfficeFile ? 'office' : (isVideoFile ? 'video' : (isImageFile ? 'image' : '')));
          if (!kind) {
            let kepala = null;
            try {
              const fd = fs.openSync(sourcePath, 'r');
              const b = Buffer.alloc(16);
              fs.readSync(fd, b, 0, 16, 0);
              fs.closeSync(fd);
              kepala = b;
            } catch (e) { kepala = null; }
            const jenis = sniffImageKind(kepala);
            if (!jenis) return null;
            kind = jenis.mime === 'application/pdf' ? 'pdf'
              : (jenis.mime.indexOf('video/') === 0 ? 'video' : 'image');
          }

          /* Video lewat ffmpeg: satu frame pada detik ~1 diubah ke WebP. Ini
             satu-satunya cara .mov HEVC muncul sebagai gambar — browser tidak
             bisa memecahkan codec-nya, dan Sharp hanya menerima gambar.

             Dilewati untuk berkas besar: mengunduh puluhan MB demi satu gambar
             tidak sepadan, dan video sebesar itu hampir selalu sudah membawa
             thumbnail Telegram sendiri di langkah di atas. */
          if (kind === 'video' && await hasFfmpeg()) {
            if (totalSize > FFMPEG_MAX_BYTES) {
              console.log(`Video ${file.filename} (${(totalSize / 1024 / 1024).toFixed(1)} MB) melewati batas frame ffmpeg — diberi tile.`);
              return 'tile';
            }
            const source = fs.readFileSync(sourcePath);
            let buf = null;
            for (const at of [1, 0, 3]) {
              try {
                buf = await ffmpegThumb(source, at, thumbExt);
                break;
              } catch (e1) {
                console.log(`ffmpeg gagal di detik ${at}: ${e1.message}`);
              }
            }
            if (!buf) return null;
            fs.writeFileSync(webpPath, buf);
            db.updateFileThumb(fileKey, 'local_cached');
            return webpPath;
          }

          /* PDF: halaman pertama digambar pdftoppm lalu dijadikan WebP. Ditaruh
             sebelum cabang video karena keduanya memakai biner eksternal tapi
             alatnya berbeda. */
          if (kind === 'pdf') {
            const source = fs.readFileSync(sourcePath);
            let png = null;
            try {
              png = await pdfFirstPage(source);
            } catch (ePdf) {
              console.log(`pdftoppm gagal untuk ${file.filename}: ${ePdf.message}`);
              if (await hasFfmpeg()) {
                try { png = await ffmpegPdfThumb(source); }
                catch (e2) { console.log(`ffmpeg PDF juga gagal: ${e2.message}`); }
              }
            }
            if (!png) return null;
            try {
              const buf = await sharp(png)
                .resize(600, 600, { fit: 'inside', withoutEnlargement: true })
                .webp({ quality: 72 })
                .toBuffer();
              fs.writeFileSync(webpPath, buf);
              db.updateFileThumb(fileKey, 'local_cached');
              return webpPath;
            } catch (eSharp) {
              console.log(`Sharp gagal atas hasil render PDF ${file.filename}: ${eSharp.message}`);
              return null;
            }
          }

          /* Office: LibreOffice mengubah ke PDF (satu konversi dalam satu
             waktu — lihat acquireOfficeSlot), lalu halaman pertama digambar
             seperti PDF biasa. */
          if (kind === 'office') {
            await acquireOfficeSlot();
            let pdfBuf = null;
            try { pdfBuf = await officeToPdf(sourcePath); }
            catch (eOffice) { console.log(`LibreOffice gagal untuk ${file.filename}: ${eOffice.message}`); }
            finally { releaseOfficeSlot(); }
            if (!pdfBuf) return null;
            let png = null;
            try { png = await pdfFirstPage(pdfBuf); }
            catch (ePdf) { console.log(`pdftoppm gagal atas hasil Office ${file.filename}: ${ePdf.message}`); }
            if (!png) return null;
            try {
              const buf = await sharp(png)
                .resize(600, 600, { fit: 'inside', withoutEnlargement: true })
                .webp({ quality: 72 })
                .toBuffer();
              fs.writeFileSync(webpPath, buf);
              db.updateFileThumb(fileKey, 'local_cached');
              return webpPath;
            } catch (eSharp) {
              console.log(`Sharp gagal atas hasil render Office ${file.filename}: ${eSharp.message}`);
              return null;
            }
          }

          const thumbSource = fs.readFileSync(sourcePath);
          /* HEIC/HEIF lewat heif-convert dulu: build sharp di npm tidak memuat
             plugin HEVC, jadi Sharp akan menolak berkasnya apa adanya. Nama
             berkas dipakai di sini karena hanya itu yang membedakan HEIC dari
             JPEG pada tahap ini. */
          let source = thumbSource;
          if (isHeifName(file.filename) || sniffImageKind(thumbSource.slice(0, 16))?.exts?.[0] === '.heic') {
            const png = await decodeHeifToPng(thumbSource, thumbExt);
            if (png) source = png;
          }

          const buf = await sharp(source)
            .resize(400, 400, { fit: 'cover', position: 'centre' })
            .webp({ quality: 70 })
            .toBuffer();
          fs.writeFileSync(webpPath, buf);
          db.updateFileThumb(fileKey, 'local_cached');
          return webpPath;
        } finally {
          try { fs.unlinkSync(tmpPath); } catch {}
        }
      } finally {
        releaseThumbSlot();
      }
    });

    if (built === 'tile') {
      const t = await buildTileThumb(fileKey, file).catch(() => null);
      if (t) return sendCachedThumb(res, t);
      return sendNoThumb(res);
    }
    if (!built) {
      if (thumbMisses.size >= 2000) thumbMisses.delete(thumbMisses.keys().next().value);
      thumbMisses.set(fileKey, Date.now());
      // Berkas yang secara struktural tidak bisa dibuatkan thumbnail asli
      // (bukan gambar/video/PDF/Office, atau terlalu besar) tetap diberi tile,
      // supaya grid selalu menampilkan gambar dan tidak mengulang percobaan
      // Telegram yang mahal. Gambar/video/PDF/Office yang gagal di sini
      // dibiarkan 404 + retry 60 detik — kegagalannya mungkin sementara.
      if (!maySharp) {
        const t = await buildTileThumb(fileKey, file).catch(() => null);
        if (t) return sendCachedThumb(res, t);
      }
      return sendNoThumb(res);
    }
    return sendCachedThumb(res, built);
  } catch (err) {
    console.error('Thumbnail error:', err.message);
    if (thumbMisses.size >= 2000) thumbMisses.delete(thumbMisses.keys().next().value);
    thumbMisses.set(fileKey, Date.now());
    if (!res.headersSent) res.status(500).end();
  }
});

// 6a. Middle tier for images.
//
// Two paths, chosen per photo. Telegram's largest pre-rendered variant is
// always tried first: it costs tens of KB and no CPU. When that variant is too
// small for the lightbox and Sharp is available, we pull the cached original
// once and emit a 1280px WebP. On the 512 MB plan Sharp is disabled, so the
// native-variant branch keeps working unchanged.
const MEDIUM_MAX_BYTES = Number(process.env.MEDIUM_MAX_BYTES) || 2 * 1024 * 1024;
const MEDIUM_LONG_EDGE = Number(process.env.MEDIUM_LONG_EDGE) || 1280;
const MEDIUM_SHARP_MAX_BYTES = Number(process.env.MEDIUM_SHARP_MAX_BYTES) || 32 * 1024 * 1024;

app.get('/api/medium/:fileKey', checkConfig, async (req, res) => {
  const fileKey = req.params.fileKey;
  try {
    const file = db.getFile(fileKey);
    if (!file) return res.status(404).end();
    const webp = path.join(thumbDir, `${fileKey}.medium.webp`);
    const jpg = path.join(thumbDir, `${fileKey}.medium.jpg`);
    if (sharp && fs.existsSync(webp)) return sendCachedThumb(res, webp);
    if (fs.existsSync(jpg)) return sendCachedThumb(res, jpg);
    if (!file.telegram_media_id) return sendNoThumb(res);

    const built = await dedupeCacheWork(`medium:${fileKey}`, async () => {
      await acquireThumbSlot();
      try {
        await ensureConnection();
        const messages = await client.getMessages(config.chatId, {
          ids: [parseInt(file.telegram_media_id, 10)],
        });
        const msg = messages && messages[0];
        if (!msg || !msg.media) return null;
        const variant = getMediumThumb(msg.media);
        const variantEdge = variant ? Math.max(variant.w || 0, variant.h || 0) : 0;

        // Sharp path: only when the native variant would look soft, and the
        // original is small enough to decode without risking the process.
        if (sharp && (!variant || variantEdge < MEDIUM_LONG_EDGE)) {
          const declared = Number(file.total_size) || 0;
          if (declared > 0 && declared <= MEDIUM_SHARP_MAX_BYTES) {
            try {
              const resolved = await resolveFileParts(fileKey);
              if (resolved) {
                const target = resolved.isSplit
                  ? await ensureMergedCache(fileKey, resolved.parts, resolved.baseName)
                  : await ensureCachedOriginal(file, fileKey, resolved.baseName, 'medium');
                const buf = await toWebp(
                  fs.readFileSync(target), MEDIUM_LONG_EDGE, 82, resolved.baseName);
                fs.writeFileSync(webp, buf);
                return webp;
              }
            } catch (err) {
              console.log(`Medium Sharp path failed for ${file.filename}: ${err.message}`);
            }
          }
        }

        const buf = await downloadTelegramThumb(msg, {
          pick: getMediumThumb,
          maxBytes: MEDIUM_MAX_BYTES,
        });
        if (!buf) return null;
        if (sharp) {
          try {
            const out = await toWebp(buf, MEDIUM_LONG_EDGE, 80, file.filename);
            fs.writeFileSync(webp, out);
            return webp;
          } catch (err) {
            console.log(`Medium WebP transcode failed for ${file.filename}: ${err.message}`);
          }
        }
        fs.writeFileSync(jpg, buf);
        return jpg;
      } finally {
        releaseThumbSlot();
      }
    });

    if (!built) return sendNoThumb(res);
    return sendCachedThumb(res, built);
  } catch (err) {
    console.error('Medium image error:', err.message);
    if (!res.headersSent) res.status(404).end();
  }
});

// 6b. Full-resolution original, inline. /api/download-original forces an
// attachment, and /api/preview either downloads the whole original up front or
// recompresses it. This endpoint is called only after the user has lingered on
// one photo, so no other card ever pays for it.
app.get('/api/full/:fileKey', checkConfig, async (req, res) => {
  const fileKey = req.params.fileKey;
  try {
    const resolved = await resolveFileParts(fileKey);
    if (!resolved) return res.status(404).end();
    const { file, parts, baseName, isSplit } = resolved;
    if (!file.telegram_media_id) return res.status(400).json({ error: 'Berkas lama tidak didukung.' });
    const targetPath = isSplit
      ? await ensureMergedCache(fileKey, parts, baseName)
      : await ensureCachedOriginal(file, fileKey, baseName, 'full-image');
    res.setHeader('Content-Type', getMimeTypeByFilename(baseName));
    res.setHeader('Content-Disposition', "inline; filename*=UTF-8''" + encodeURIComponent(baseName));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return sendCacheFile(res, targetPath);
  } catch (err) {
    console.error('Full image error:', err.message);
    if (!res.headersSent) res.status(500).end();
  }
});

// 7. Preview (with image compression for images)
app.get('/api/preview/:fileKey', checkConfig, async (req, res) => {
  const { fileKey } = req.params;
  try {
    const resolved = await resolveFileParts(fileKey);
    if (!resolved) return res.status(404).json({ error: 'File tidak ditemukan.' });

    const { file, parts, baseName, isSplit } = resolved;
    if (!file.telegram_media_id) {
      return res.status(400).json({ error: 'Berkas lama tidak didukung pada skema login MTProto baru. Silakan unggah kembali berkas ini.' });
    }

    const ext = path.extname(baseName) || '';
    const category = getCategory(baseName, getMimeTypeByFilename(baseName));

    let targetPath;
    if (isSplit) {
      targetPath = await ensureMergedCache(fileKey, parts, baseName);
    } else {
      targetPath = await ensureCachedOriginal(file, fileKey, baseName, 'preview');
    }

    const mimeType = getMimeTypeByFilename(baseName);

    // Every branch below answers with these. `inline` is what lets a PDF render
    // inside the preview frame instead of becoming a download in Firefox and
    // Safari, and the cached original behind a file_key never changes, so an
    // hour of private caching removes the re-fetch when the pane is reopened.
    res.setHeader('Content-Disposition', "inline; filename*=UTF-8''" + encodeURIComponent(baseName));
    res.setHeader('Cache-Control', 'private, max-age=3600');

    // For images, use compressed preview if available
    if (category === 'image') {
      const compressedPath = path.join(cacheDir, `${fileKey}.webp`);
      // Check if compressed version already exists
      if (fs.existsSync(compressedPath)) {
        res.setHeader('Content-Type', 'image/webp');
        return sendCacheFile(res, compressedPath);
      }

      const originalStat = fs.statSync(targetPath);
      if (originalStat.size > PREVIEW_COMPRESS_MAX_BYTES) {
        // Jangan menampung foto besar sekaligus di heap untuk kompresi.
        // Telegram thumbnail tetap melayani kartu; preview besar dikirim dari disk.
        res.setHeader('Content-Type', mimeType);
        return sendCacheFile(res, targetPath);
      }

      // Compress the image with Sharp. Ini juga jalur yang membuat HEIC/HEIF
      // bisa tampil: browser tidak punya decoder-nya, jadi harus keluar sebagai
      // WebP dari sini — bukan sebagai berkas asli.
      try {
        const originalBuffer = fs.readFileSync(targetPath);
        const compressedBuffer = await compressImage(originalBuffer, 1920, 80, baseName);
        const isHeif = isHeifName(baseName);
        if (compressedBuffer.length < originalBuffer.length || isHeif) {
          // Kompresi menguntungkan, atau ini HEIC yang wajib dikonversi walau
          // hasilnya sedikit lebih besar.
          fs.writeFileSync(compressedPath, compressedBuffer);
          console.log(`Compressed preview: ${baseName} (${(originalBuffer.length/1024).toFixed(0)}KB → ${(compressedBuffer.length/1024).toFixed(0)}KB)`);
          res.setHeader('Content-Type', 'image/webp');
          return res.send(compressedBuffer);
        } else {
          // Compression didn't help, serve original
          res.setHeader('Content-Type', mimeType);
          return sendCacheFile(res, targetPath);
        }
      } catch (compressErr) {
        console.log('Compression failed, serving original:', compressErr.message);
        res.setHeader('Content-Type', mimeType);
        return sendCacheFile(res, targetPath);
      }
    }

    res.setHeader('Content-Type', mimeType);
    sendCacheFile(res, targetPath);
  } catch (err) {
    console.error('Preview error:', err);
    db.logActivity('Download', `Gagal mengunduh pratinjau: ${err.message}`, 'error');
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// 7a. Text preview — bounded.
//
// The old text branch pointed the client at /api/preview and read the whole
// body, so a 200 MB log became a 200 MB fetch that the browser then tried to
// lay out inside one <pre>. This returns at most TEXT_PREVIEW_BYTES and reports
// what it left out, so the pane can say "256 KB pertama dari 1,2 GB" instead of
// freezing. The original still comes down from Telegram in full — a ranged
// MTProto read is a far larger change — so the client keeps its own ceiling on
// which files are worth opening as text at all.
const TEXT_PREVIEW_BYTES = 256 * 1024;

app.get('/api/text/:fileKey', checkConfig, async (req, res) => {
  const { fileKey } = req.params;
  try {
    const resolved = await resolveFileParts(fileKey);
    if (!resolved) return res.status(404).json({ error: 'File tidak ditemukan.' });

    const { file, parts, baseName, isSplit } = resolved;
    if (!file.telegram_media_id) {
      return res.status(400).json({ error: 'Berkas lama tidak didukung pada skema login MTProto baru.' });
    }

    const targetPath = isSplit
      ? await ensureMergedCache(fileKey, parts, baseName)
      : await ensureCachedOriginal(file, fileKey, baseName, 'text-preview');

    const stat = fs.statSync(targetPath);
    const limit = Math.min(TEXT_PREVIEW_BYTES, stat.size);
    const buf = Buffer.alloc(limit);
    const fd = fs.openSync(targetPath, 'r');
    try { fs.readSync(fd, buf, 0, limit, 0); } finally { fs.closeSync(fd); }

    let text = buf.toString('utf8');
    const truncated = stat.size > limit;
    // A multi-byte character straddling the cut renders as a replacement glyph,
    // so when there is more to come the tail is trimmed to the last newline.
    if (truncated) {
      const nl = text.lastIndexOf('\n');
      if (nl > limit / 2) text = text.slice(0, nl);
    }

    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.json({ text, truncated, bytes: limit, totalBytes: stat.size });
  } catch (err) {
    console.error('Text preview error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// 7b. Download Original (bypass compression, direct file download)
// Download streaming langsung dari Telegram: header respons dikirim
// seketika, byte mengalir sambil diunduh (dan disimpan ke cache). Jalur
// lama menunggu unduhan Telegram selesai dulu baru mengirim byte pertama,
// sehingga file besar kena timeout relay persis seperti upload dulu.
async function streamTelegramDownload(req, res, file, fileKey, baseName, attachment) {
  await ensureConnection();
  const messages = await client.getMessages(config.chatId, { ids: [parseInt(file.telegram_media_id)] });
  if (!messages || messages.length === 0 || !messages[0].media) {
    return res.status(404).json({ error: 'Pesan atau media tidak ditemukan di Telegram.' });
  }
  const ext = path.extname(baseName) || '';
  const targetPath = path.join(cacheDir, `${fileKey}${ext}`);
  const partialPath = `${targetPath}.partial`;
  let cacheOut = null;
  try { cacheOut = fs.createWriteStream(partialPath); } catch {}
  res.setHeader('Content-Type', getMimeTypeByFilename(baseName));
  if (file.total_size) res.setHeader('Content-Length', String(file.total_size));
  if (attachment) {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(baseName)}`);
  }
  res.flushHeaders();
  let sent = 0;
  let aborted = false;
  req.on('close', () => { aborted = true; });
  try {
    // Segmen 8 MiB diunduh paralel (4 jalur) dan dikirim berurutan:
    // satu aliran GetFile sekuensial hanya ±0,5 MiB/dtk lewat proxy,
    // paralel menembus plafon itu seperti fase upload.
    const total = file.total_size || 0;
    const SEG = 8 * 1024 * 1024;
    const REQ = 512 * 1024;
    const media = messages[0].media;
    const fetchSegment = async (start) => {
      const segBytes = Math.min(SEG, total - start);
      const buffers = [];
      let got = 0;
      for await (const chunk of client.iterDownload({
        file: media, offset: bigInt(start), requestSize: REQ,
        limit: Math.ceil(segBytes / REQ),
      })) {
        buffers.push(chunk);
        got += chunk.length;
        if (got >= segBytes) break;
      }
      return buffers;
    };
    if (total > SEG) {
      const segStarts = [];
      for (let s = 0; s < total; s += SEG) segStarts.push(s);
      const pending = new Map();
      let nextToFetch = 0;
      const launch = () => {
        while (nextToFetch < segStarts.length && pending.size < 4 && !aborted) {
          const idx = nextToFetch++;
          pending.set(idx, fetchSegment(segStarts[idx]));
        }
      };
      launch();
      for (let idx = 0; idx < segStarts.length; idx++) {
        if (aborted) break;
        const buffers = await pending.get(idx);
        pending.delete(idx);
        launch();
        for (const chunk of buffers) {
          if (aborted) break;
          sent += chunk.length;
          if (cacheOut && !cacheOut.write(chunk)) await new Promise(r => cacheOut.once('drain', r));
          if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
        }
      }
    } else {
      for await (const chunk of client.iterDownload({ file: media, requestSize: REQ })) {
        if (aborted) break;
        sent += chunk.length;
        if (cacheOut && !cacheOut.write(chunk)) await new Promise(r => cacheOut.once('drain', r));
        if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
      }
    }
  } catch (err) {
    markRevokedIfNeeded(err, 'download');
    if (cacheOut) cacheOut.destroy();
    try { fs.unlinkSync(partialPath); } catch {}
    if (!res.writableEnded) res.destroy(err);
    return;
  }
  if (cacheOut) {
    cacheOut.end();
    await new Promise(r => cacheOut.on('finish', r));
    // Hanya cache utuh yang boleh terlihat sebagai file jadi.
    if (!aborted && (!file.total_size || sent === file.total_size)) {
      try { fs.renameSync(partialPath, targetPath); markCacheAccess(targetPath); } catch {}
      if (!file.content_hash) {
        try { db.updateFileHash(fileKey, await hashFile(targetPath)); } catch {}
      }
    } else {
      try { fs.unlinkSync(partialPath); } catch {}
    }
  }
  if (!res.writableEnded) res.end();
}

app.get('/api/download-original/:fileKey', checkConfig, async (req, res) => {
  const { fileKey } = req.params;
  try {
    const resolved = await resolveFileParts(fileKey);
    if (!resolved) return res.status(404).json({ error: 'File tidak ditemukan.' });

    const { file, parts, baseName, isSplit } = resolved;
    if (!file.telegram_media_id) {
      return res.status(400).json({ error: 'Berkas lama tidak didukung pada skema login MTProto baru.' });
    }

    const ext = path.extname(baseName) || '';
    const cachedPath = path.join(cacheDir, `${fileKey}${ext}`);
    if (!isSplit && !fs.existsSync(cachedPath)) {
      return await streamTelegramDownload(req, res, file, fileKey, baseName, true);
    }
    let targetPath;
    if (isSplit) {
      targetPath = await ensureMergedCache(fileKey, parts, baseName);
    } else {
      targetPath = await ensureCachedOriginal(file, fileKey, baseName, 'download-original');
    }

    res.setHeader('Content-Type', getMimeTypeByFilename(baseName));
    sendCacheFile(res, targetPath, baseName);
  } catch (err) {
    console.error('Download original error:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// 8. Stream endpoint
app.get('/api/stream/:fileKey', checkConfig, async (req, res) => {
  const { fileKey } = req.params;
  try {
    const resolved = await resolveFileParts(fileKey);
    if (!resolved) return res.status(404).json({ error: 'File tidak ditemukan.' });

    const { file, parts, baseName, isSplit } = resolved;
    if (!file.telegram_media_id) {
      return res.status(400).json({ error: 'Berkas lama tidak didukung pada skema login MTProto baru.' });
    }

    const ext = path.extname(baseName) || '';
    let targetPath;
    if (isSplit) {
      targetPath = await ensureMergedCache(fileKey, parts, baseName);
    } else {
      targetPath = await ensureCachedOriginal(file, fileKey, baseName, 'stream');
    }

    // res.sendFile() honours the Range header via the `send` module, so seeking
    // works once the file is cached (206 + Content-Range + Accept-Ranges).
    res.setHeader('Content-Type', getMimeTypeByFilename(baseName));
    sendCacheFile(res, targetPath);
  } catch (err) {
    console.error('Stream error:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// 9. Download (attachment)
app.get('/api/download/:fileKey', checkConfig, async (req, res) => {
  const { fileKey } = req.params;
  try {
    const resolved = await resolveFileParts(fileKey);
    if (!resolved) return res.status(404).json({ error: 'File tidak ditemukan.' });

    const { file, parts, baseName, isSplit } = resolved;
    if (!file.telegram_media_id) {
      return res.status(400).json({ error: 'Berkas lama tidak didukung pada skema login MTProto baru.' });
    }

    const ext = path.extname(baseName) || '';
    const cachedPath = path.join(cacheDir, `${fileKey}${ext}`);
    if (!isSplit && !fs.existsSync(cachedPath)) {
      return await streamTelegramDownload(req, res, file, fileKey, baseName, true);
    }
    let targetPath;
    if (isSplit) {
      targetPath = await ensureMergedCache(fileKey, parts, baseName);
    } else {
      targetPath = await ensureCachedOriginal(file, fileKey, baseName, 'download');
    }

    sendCacheFile(res, targetPath, baseName);
  } catch (err) {
    console.error('Download error:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// 10. Delete
app.delete('/api/files/:fileKey', checkConfig, async (req, res) => {
  const { fileKey } = req.params;
  try {
    const resolved = await resolveFileParts(fileKey);
    if (!resolved) return res.status(404).json({ error: 'File tidak ditemukan.' });

    const { file, parts, baseName, isSplit } = resolved;

    // Delete all parts from Telegram and DB
    for (const part of parts) {
      try {
        await ensureConnection();
        await client.deleteMessages(config.chatId, [parseInt(part.telegram_media_id)], { revoke: true });
      } catch (delErr) {
        console.log(`Failed to delete part ${part.filename} in Telegram:`, delErr.message);
      }
      db.deleteFile(part.file_key);

      // Clean cache & thumb for this part
      const partExt = path.extname(part.filename) || '';
      [
        path.join(cacheDir, `${part.file_key}${partExt}`),
        path.join(thumbDir, `${part.file_key}${partExt}`),
        path.join(cacheDir, `${part.file_key}.webp`)
      ].forEach(f => {
        if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
      });
    }

    // Clean merged cache if exists
    const ext = path.extname(baseName) || '';
    const mergedPath = path.join(cacheDir, `${fileKey}_merged${ext}`);
    if (fs.existsSync(mergedPath)) try { fs.unlinkSync(mergedPath); } catch {}

    db.logActivity('Delete', `Berhasil menghapus berkas ${baseName} beserta seluruh pecahannya.`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 10.5 Reset all files
app.post('/api/reset', checkConfig, async (req, res) => {
  try {
    const files = db.getFiles('', 'all');
    for (const file of files) {
      const ext = path.extname(file.filename) || '';
      const cached = path.join(cacheDir, `${file.file_key}${ext}`);
      const thumb = path.join(thumbDir, `${file.file_key}${ext}`);
      const compressed = path.join(cacheDir, `${file.file_key}.webp`);
      if (fs.existsSync(cached)) try { fs.unlinkSync(cached); } catch {}
      if (fs.existsSync(thumb)) try { fs.unlinkSync(thumb); } catch {}
      if (fs.existsSync(compressed)) try { fs.unlinkSync(compressed); } catch {}
    }

    if (fs.existsSync(uploadDir)) {
      const items = fs.readdirSync(uploadDir);
      for (const item of items) {
        const fullPath = path.join(uploadDir, item);
        try {
          if (fs.statSync(fullPath).isDirectory()) {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } else {
            fs.unlinkSync(fullPath);
          }
        } catch {}
      }
    }

    db.clearAllFiles();
    db.logActivity('System', 'Melakukan reset data drive, menghapus semua berkas.');
    res.json({ success: true });
  } catch (err) {
    console.error('Reset error:', err);
    res.status(500).json({ error: err.message });
  }
});

// 11. Activity logs
app.get('/api/logs', (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    res.json(db.getLogs(limit));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 13. Sync — Scan Telegram channel and add missing files to database
let syncInProgress = false;
// Last run's tally, surfaced through /api/sync-status so the UI can say what a
// sync actually did instead of only that it finished.
let syncProgress = { added: 0, skipped: 0, scanned: 0, errors: 0, finishedAt: null, aborted: null };

app.post('/api/sync', checkConfig, async (req, res) => {
  if (syncInProgress) {
    return res.json({ success: true, message: 'Sync sudah berjalan...' });
  }
  syncInProgress = true;
  syncProgress = { added: 0, skipped: 0, scanned: 0, errors: 0, finishedAt: null, aborted: null };
  res.json({ success: true, message: 'Memulai sinkronisasi...' });

  // Continue in background
  syncAllFromChannel().then(result => {
    syncInProgress = false;
    console.log(`Sync selesai: ${result.added} file baru ditambahkan, ${result.skipped} sudah ada.`);
  }).catch(err => {
    syncInProgress = false;
    syncProgress.aborted = err.message;
    syncProgress.finishedAt = new Date().toISOString();
    console.error('Sync error:', err.message);
    db.logActivity('Sync', `Sinkronisasi gagal: ${err.message}`, 'error');
  });
});

const SYNC_BATCH = Math.max(10, Number(process.env.SYNC_BATCH) || 25);
const SYNC_MAX_RETRIES = 3;      // per batch, for errors that are not FLOOD_WAIT
const SYNC_MAX_FLOOD_WAIT = 300; // seconds; longer than this and we give up rather than hang
const SYNC_THUMB_WARM_LIMIT = Math.max(0, Number(process.env.SYNC_THUMB_WARM_LIMIT) || 60);

// Newly synced files have no on-disk thumb, so the first grid visit used to
// download them one by one from Telegram while the user watched skeletons.
// The message media is already in hand during sync — cache its native thumb
// right there, slowly and with a hard cap, so opening the drive is cheap.
function warmThumbnails(queue) {
  if (!queue.length) return;
  setImmediate(async () => {
    let done = 0;
    for (const item of queue) {
      const target = path.join(thumbDir, `${item.fileKey}.jpg`);
      try {
        if (fs.existsSync(target)) continue;
        await acquireThumbSlot();
        let buf;
        try { buf = await downloadTelegramThumb({ media: item.media }); }
        finally { releaseThumbSlot(); }
        if (!buf) continue;
        fs.writeFileSync(target, buf);
        db.updateFileThumb(item.fileKey, 'local_cached');
        done++;
      } catch (err) {
        console.error(`Thumb warmup ${item.fileKey}: ${err.message}`);
      }
      await new Promise(r => setTimeout(r, 120));
    }
    console.log(`Thumb warmup selesai: ${done} thumbnail dari ${queue.length} antrean.`);
  });
}

async function syncAllFromChannel() {
  const warmQueue = [];
  let added = 0;
  let skipped = 0;
  let scanned = 0;
  let errors = 0;
  let offsetId = 0;
  let retries = 0;

  console.log('Memulai sinkronisasi dari channel Telegram...');
  db.logActivity('Sync', 'Memulai sinkronisasi dari channel Telegram...');

  await ensureConnection();

  while (true) {
    let messages;
    try {
      const result = await client.invoke(new Api.messages.GetHistory({
        peer: config.chatId,
        offsetId: offsetId,
        offsetDate: 0,
        addOffset: 0,
        limit: SYNC_BATCH,
        maxId: 0,
        minId: 0,
        hash: 0
      }));
      messages = result.messages || [];
      retries = 0;
    } catch (err) {
      const wait = floodWaitSeconds(err);
      if (wait > 0 && wait <= SYNC_MAX_FLOOD_WAIT) {
        console.log(`Sync: FLOOD_WAIT ${wait}s — menunggu lalu melanjutkan dari offset ${offsetId}.`);
        db.logActivity('Sync', `Telegram meminta jeda ${wait}s; sinkronisasi dilanjutkan setelah itu.`);
        await new Promise(r => setTimeout(r, (wait + 1) * 1000));
        continue; // same offsetId — this batch was never read
      }
      if (++retries <= SYNC_MAX_RETRIES) {
        console.error(`Sync batch error (percobaan ${retries}/${SYNC_MAX_RETRIES}): ${err.message}`);
        await new Promise(r => setTimeout(r, 1000 * retries));
        continue;
      }
      // Out of retries. Fail loudly instead of returning a partial tally that
      // reads like a complete one.
      throw new Error(`gagal membaca riwayat pada offset ${offsetId}: ${err.message}`);
    }

    if (messages.length === 0) break;

    for (const msg of messages) {
      scanned++;
      try {
        const info = describeSyncMedia(msg);
        if (!info) continue;

        const fileKey = `sync_${msg.id}`;
        let existing;
        try { existing = db.getFile(fileKey); } catch { existing = null; }
        if (existing) {
          skipped++;
          continue;
        }

        /* Pesan yang sama dengan id berbeda (dikirim ulang, atau diunggah dua
           kali) menghasilkan entri ganda yang isinya identik. Nama + ukuran
           adalah pasangan yang cukup untuk mengenalinya tanpa membaca isi
           berkas, dan sudah dipakai jalur unggah. */
        let kembar = null;
        try { kembar = db.getFileByNameAndSize(info.filename, info.totalSize); } catch { kembar = null; }
        if (kembar) {
          skipped++;
          continue;
        }

        const category = getCategory(info.filename, info.mimeType);
        db.saveFile(
          fileKey,
          info.filename,
          info.mimeType,
          category,
          info.totalSize,
          msg.id.toString(),
          info.accessHash,
          info.fileReference,
          null,
          info.dcId
        );
        added++;
        if (msg.media && warmQueue.length < SYNC_THUMB_WARM_LIMIT) {
          warmQueue.push({ fileKey, media: msg.media });
        }
      } catch (msgErr) {
        errors++;
        console.error(`Error syncing message ID ${msg.id}:`, msgErr.message);
      }
    }

    syncProgress.added = added;
    syncProgress.skipped = skipped;
    syncProgress.scanned = scanned;
    syncProgress.errors = errors;

    // GetHistory returns newest → oldest, so the last entry is the oldest one
    // read; offsetId walks backwards from there.
    offsetId = messages[messages.length - 1].id;

    if (messages.length < SYNC_BATCH) break;

    // Small delay to avoid rate limiting
    await new Promise(r => setTimeout(r, 200));
  }

  warmThumbnails(warmQueue);

  const result = { added, skipped, scanned, errors };
  syncProgress = { ...result, finishedAt: new Date().toISOString(), aborted: null };
  db.logActivity(
    'Sync',
    `Sinkronisasi selesai: ${added} file baru, ${skipped} sudah ada, ${scanned} pesan diperiksa` +
    (errors ? `, ${errors} gagal disimpan.` : '.'),
    errors ? 'error' : 'success'
  );
  return result;
}

// 14. Sync status
app.get('/api/sync-status', (req, res) => {
  res.json({ syncing: syncInProgress, progress: syncProgress });
});

// 14a. Duplicate detection by content hash. Names are irrelevant: the same
// bytes under two filenames collapse into one group.
app.get('/api/duplicates', checkConfig, (req, res) => {
  try {
    const groups = db.getDuplicateGroups();
    res.json({
      groups,
      totalGroups: groups.length,
      redundantFiles: groups.reduce((n, g) => n + g.length - 1, 0),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fill hashes for files whose original already sits in the cache. Bounded so a
// 2 GB cache cannot block a request; call again to continue.
app.post('/api/duplicates/scan', checkConfig, async (req, res) => {
  const LIMIT = 200;
  let scanned = 0;
  try {
    const candidates = db.getFiles().filter(f => {
      if (f.content_hash) return false;
      const ext = path.extname(f.filename) || '';
      return fs.existsSync(path.join(cacheDir, `${f.file_key}${ext}`));
    }).slice(0, LIMIT);

    for (const file of candidates) {
      const ext = path.extname(file.filename) || '';
      try {
        db.updateFileHash(file.file_key, await hashFile(path.join(cacheDir, `${file.file_key}${ext}`)));
        scanned++;
      } catch {}
    }
    const groups = db.getDuplicateGroups();
    res.json({ scanned, groups, totalGroups: groups.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 14b. Multi-file download as one streamed ZIP. Firing N anchor clicks used to
// get blocked by the browser after the first two downloads.
app.post('/api/download/zip', checkConfig, async (req, res) => {
  const keys = Array.isArray(req.body && req.body.keys) ? req.body.keys.slice(0, 20) : [];
  if (!keys.length) return res.status(400).json({ error: 'Tidak ada berkas dipilih.' });

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="drive-uyee.zip"');
  res.setHeader('Cache-Control', 'no-store');
  const archive = archiver('zip', { zlib: { level: 1 } });
  archive.on('error', (err) => { if (!res.headersSent) res.status(500).json({ error: err.message }); else res.destroy(err); });
  archive.pipe(res);

  const used = new Map();
  for (const key of keys) {
    try {
      const resolved = await resolveFileParts(key);
      if (!resolved) continue;
      const { file, parts, baseName, isSplit } = resolved;
      const target = isSplit
        ? await ensureMergedCache(key, parts, baseName)
        : await ensureCachedOriginal(file, key, baseName, 'zip');
      let name = path.basename(baseName) || file.filename || 'berkas';
      const seen = used.get(name) || 0;
      used.set(name, seen + 1);
      if (seen) {
        const dot = name.lastIndexOf('.');
        name = dot > 0 ? `${name.slice(0, dot)} (${seen + 1})${name.slice(dot)}` : `${name} (${seen + 1})`;
      }
      archive.file(target, { name });
    } catch (err) {
      console.error('ZIP entry failed:', err.message);
    }
  }
  await archive.finalize();
});

// 15. Stats
app.get('/api/stats', (req, res) => {
  try { res.json(db.getStats()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// Catch-all — serve frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Runtime cache eviction ──────────────────────────────────

function pruneCacheDir() {
  const inFlight = new Set([...inFlightCache.keys(), ...activeCacheFiles.keys()]);
  const pools = [
    { name: 'media', directories: [cacheDir], maxBytes: CACHE_MAX_BYTES, maxAgeMs: CACHE_MAX_AGE_MS },
    { name: 'thumb', directories: [thumbDir], maxBytes: THUMB_MAX_BYTES, maxAgeMs: THUMB_MAX_AGE_MS },
  ];
  for (const pool of pools) {
    try {
      const result = pruneCacheDirectories({ ...pool, inFlightPaths: inFlight });
      if (result.removedFiles > 0) {
        console.log(`Cache prune (${pool.name}): removed ${result.removedFiles} file(s), freed ${(result.removedBytes / 1024 / 1024).toFixed(1)} MB`);
      }
    } catch (err) {
      console.error(`Cache prune error (${pool.name}):`, err.message);
    }
  }
}

// Semua hasil turunan Telegram (original sementara, merge, WebP dan thumbnail)
// boleh diunduh ulang, jadi batasi gabungan cache saat start dan selama runtime.
pruneCacheDir();
setInterval(pruneCacheDir, 15 * 60 * 1000).unref();

app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `Ukuran unggahan melewati batas ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB.` });
  }
  next(err);
});

app.listen(PORT, '0.0.0.0', () => console.log(`Server running on 0.0.0.0:${PORT} (Data dir: ${dataDir})`));
