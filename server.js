const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const https = require('https');
const vm = require('vm');
const crypto = require('crypto');
const { createRouteQuota, createUpstashRedisAdapter } = require('./route-quota.js');
const SearchUtil = require('./search.js');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;

// AUDIT FIX: never let one bad request kill the process
process.on('uncaughtException', e => console.error('[uncaught]', e && e.message));
process.on('unhandledRejection', e => console.error('[unhandled]', e && e.message));

// AUDIT FIX: serve ONLY these files (no server.js, *.md, cache json)
const STATIC_WHITELIST = new Set([
  'index.html','remote.html','style.css','qrcode.min.js',
  'maplibre-gl.js','maplibre-gl.css','map-gl.js',
  'app.js','routing.js','traffic.js','traffic-signals.js','chargers.js','charger-list.js','search.js','tesla-style.js',
  'battery.js','weather.js','devices-panel.js','speech.js','turn-audio.js','speed-limit.js','speed-cameras.js',
  'sim-drive.js','gmap.js','accel-timer.js','lite.html','trip-log.js','eta.html','drive-extras.js','route-extras.js','nav-extras.js',
  'manifest.json','icon.svg','icon-192.png','icon-512.png','sw.js'
]);

// Server-side Access PIN & Secret Key Protection
// Supports Multi-PIN: "pin1, pin2, pin3" (comma separated)
// - The FIRST PIN is the MASTER PIN (allows unlimited personal devices for the owner).
// - Any subsequent PINs are GUEST PINS with STRICT SINGLE-DEVICE LOCK (1 PIN = 1 Device).
const RAW_PINS = (process.env.ACCESS_PIN || '').split(',').map(s => s.trim()).filter(Boolean);
const MASTER_PIN = RAW_PINS[0] || '';
const AUTH_SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');

// Signed-in devices (v3.10.60, auth-store.js): master devices and guest PIN bindings in Upstash (key <UPSTASH_REDIS_KEY>_auth),
// so a deploy no longer signs guests out or frees their PINs. Without Upstash: pin-bindings.json (DATA_DIR or app folder).
const AuthStore = require('./auth-store.js');
const AUTH = AuthStore.createAuthStore({
  adapter: (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)
    ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_auth' })
    : null,
  file: path.join(process.env.DATA_DIR || PUBLIC_DIR, 'pin-bindings.json')
});
AUTH.ready.then(() => {
  if (RAW_PINS.length) console.log('[auth] store=' + AUTH.storeName + (AUTH.degraded ? ' DEGRADED (signed cookies accepted, nothing written)' : '') +
    ' masters=' + Object.keys(AUTH.state.masters).length + ' guests bound=' + Object.keys(AUTH.state.guests).length);
});
const MAX_MASTER_DEVICES = 30;
const MAX_GUESTS = 10;

/** A new guest PIN: 8 characters without look-alikes (0/o, 1/l/i), easy to type on the car screen. */
function newGuestPin() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(8), (b) => abc[b % abc.length]).join('');
}

/** Why a guest PIN cannot be used (null = fine): length, characters, same as the master PIN or as another guest PIN. */
function guestPinProblem(pin, ownSlotN) {
  if (pin.length < 6 || pin.length > 32) return 'length';
  if (!/^[A-Za-z0-9._-]+$/.test(pin)) return 'chars';
  if (pin === MASTER_PIN) return 'same-as-master';
  const ids = [pinId(pin), guestIdOf(pin)];
  if (guestSlots().some((x) => x.n !== ownSlotN && ids.includes(x.id))) return 'duplicate';
  return null;
}

// The cookie never contains the PIN itself, only a short one-way id derived from it.
function pinId(pin) {
  return crypto.createHash('sha256').update('pin-id:' + pin).digest('hex').slice(0, 16);
}

// A guest PIN set in the owner's panel (v3.10.61) is stored only as this keyed one-way id (the PIN itself is never stored).
function guestIdOf(pin) {
  return 'g' + crypto.createHmac('sha256', AUTH_SECRET).update('guest-pin:' + pin).digest('hex').slice(0, 15);
}
const MASTER_ID = MASTER_PIN ? pinId(MASTER_PIN) : '';

/**
 * Guest PIN slots [{ n, id }]: the panel's list once the owner changed a guest PIN there (AUTH.state.guestPins),
 * otherwise the guest PINs of ACCESS_PIN (id = pinId, the same key their device bindings always used).
 */
function guestSlots() {
  const gp = AUTH.state.guestPins;
  if (Array.isArray(gp)) return gp;
  return RAW_PINS.slice(1).map((p, i) => ({ n: i + 1, id: pinId(p) }));
}

function signId(id, deviceToken) {
  const data = `${id}:${deviceToken}`;
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(data).digest('hex');
  return `${data}:${sig}`;
}
function signToken(pin, deviceToken) { return signId(pinId(pin), deviceToken); }

/** { id, deviceToken } of a cookie we signed, else null. Whether the id is still a valid PIN is decided by the caller. */
function verifyToken(tokenStr) {
  if (!tokenStr || typeof tokenStr !== 'string') return null;
  const parts = tokenStr.split(':');
  if (parts.length !== 3) return null;
  const [id, deviceToken, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', AUTH_SECRET).update(`${id}:${deviceToken}`).digest('hex');
  const bufA = Buffer.from(sig);
  const bufB = Buffer.from(expectedSig);
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }
  return { id, deviceToken };
}

// Real client IP. Behind Render the LAST X-Forwarded-For entry is the one the proxy appended;
// the first ones are client-controlled and must not be trusted for rate limiting.
let ipHeadersLogged = false;
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  // v3.10.160 (audit, to verify the rule above on Render): once per start, which proxy headers arrive and how many
  // X-Forwarded-For entries (no addresses are logged)
  if (!ipHeadersLogged && xff) {
    ipHeadersLogged = true;
    const names = ['cf-connecting-ip', 'true-client-ip', 'x-real-ip', 'cf-ray', 'rndr-id'].filter((h) => req.headers[h] != null);
    console.log('[ip] x-forwarded-for entries=' + String(xff).split(',').filter((x) => x.trim()).length + ' other=' + (names.join(',') || 'none'));
  }
  if (xff) {
    const parts = String(xff).split(',').map(x => x.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1].slice(0, 64);
  }
  return req.socket.remoteAddress || 'unknown';
}

// Failed PIN attempts rate limiter (max 5 failed attempts per IP per 5 mins)
const failedPinAttempts = new Map();

// Global brute-force guard: even with many IPs, at most 40 failures per 5 minutes in total.
let globalFails = { count: 0, expireAt: 0 };

// v3.10.67 (audit M2): the global guard used to lock EVERYONE out, the owner too: 41 wrong PINs from anywhere = nobody could
// sign in for 5 minutes. Now an address someone signed in from successfully (signed-in devices' last address, or a sign-in
// in the last 30 days) is not held back by the global guard; its own per-address limit still applies.
const goodIps = new Map();   // ip -> last successful sign-in (ms)
function rememberGoodIp(ip) {
  goodIps.set(ip, Date.now());
  if (goodIps.size > 500) goodIps.delete(goodIps.keys().next().value);
}
function isTrustedIp(ip) {
  const t = goodIps.get(ip);
  if (t && Date.now() - t < 30 * 24 * 3600 * 1000) return true;
  const st = AUTH.state;
  return Object.values(st.masters).some((r) => r.ip === ip) || Object.values(st.guests).some((r) => r.ip === ip);
}

function isRateLimited(ip) {
  if (Date.now() < globalFails.expireAt && globalFails.count >= 40 && !isTrustedIp(ip)) return true;
  const record = failedPinAttempts.get(ip);
  if (!record) return false;
  if (Date.now() > record.expireAt) {
    failedPinAttempts.delete(ip);
    return false;
  }
  return record.count >= 5;
}

function recordFailedAttempt(ip) {
  if (Date.now() > globalFails.expireAt) globalFails = { count: 0, expireAt: Date.now() + 5 * 60 * 1000 };
  globalFails.count++;
  if (failedPinAttempts.size > 5000) failedPinAttempts.clear();
  const record = failedPinAttempts.get(ip) || { count: 0, expireAt: Date.now() + 5 * 60 * 1000 };
  record.count++;
  record.expireAt = Date.now() + 5 * 60 * 1000;
  failedPinAttempts.set(ip, record);
}

function resetFailedAttempts(ip) {
  failedPinAttempts.delete(ip);
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach(c => {
    const parts = c.split('=');
    if (parts.length >= 2) {
      cookies[parts[0].trim()] = parts.slice(1).join('=').trim();
    }
  });
  return cookies;
}

/**
 * The signed-in device behind this request: { kind: 'master'|'guest', pin, deviceToken, rec?, legacy? } or null.
 * Master: a device token from the store, or the pre-v3.10.60 shared "master" token until the owner signs those out.
 * Guest: only the one device the PIN is bound to. Degraded store (unreadable at start): a validly signed cookie is enough.
 */
function currentDevice(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (!cookies.tesla_auth) return null;
  const v = verifyToken(cookies.tesla_auth);
  if (!v) return null;
  const st = AUTH.state;
  if (MASTER_ID && v.id === MASTER_ID) {
    if (v.deviceToken === 'master') return (!st.legacyOff || AUTH.degraded) ? { kind: 'master', legacy: true, ...v } : null;
    const rec = st.masters[v.deviceToken];
    if (rec) { AUTH.touch(rec); return { kind: 'master', ...v, rec }; }
    return AUTH.degraded ? { kind: 'master', ...v } : null;
  }
  // a guest id must still be one of the guest PINs (changed or removed PIN = signed out); degraded: the list may be unknown
  if (!guestSlots().some((sl) => sl.id === v.id)) return AUTH.degraded ? { kind: 'guest', ...v } : null;
  const g = st.guests[v.id];
  if (g && g.deviceToken === v.deviceToken) { AUTH.touch(g); return { kind: 'guest', ...v, rec: g }; }
  return (!g && AUTH.degraded) ? { kind: 'guest', ...v } : null;
}

function isAuthenticated(req) {
  if (RAW_PINS.length === 0) return true; // Open mode when ACCESS_PIN is not configured
  return !!currentDevice(req);
}

/** A new master device record + its signed cookie value. */
function newMasterDevice(req) {
  const st = AUTH.state;
  const deviceToken = 'm' + crypto.randomBytes(24).toString('hex');
  st.masters[deviceToken] = { createdAt: Date.now(), lastSeen: Date.now(), ua: (req.headers['user-agent'] || '').slice(0, 160), ip: clientIp(req) };
  const tokens = Object.keys(st.masters);
  if (tokens.length > MAX_MASTER_DEVICES) {   // forget the longest-unused ones
    tokens.sort((a, b) => (st.masters[a].lastSeen || 0) - (st.masters[b].lastSeen || 0)).slice(0, tokens.length - MAX_MASTER_DEVICES).forEach((t) => { delete st.masters[t]; });
  }
  AUTH.save();
  return { deviceToken, token: signToken(MASTER_PIN, deviceToken) };
}

function attemptPinAuth(inputPin, req) {
  if (!inputPin || typeof inputPin !== 'string') {
    return { success: false, error: 'შეიყვანეთ PIN კოდი' };
  }

  const isMaster = !!MASTER_PIN && (() => {
    const a = Buffer.from(MASTER_PIN), b = Buffer.from(inputPin);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  })();

  // 1. MASTER PIN (Owner): unlimited devices, each with its own token (the owner can sign one out in the devices panel)
  if (isMaster) {
    return { success: true, token: newMasterDevice(req).token, isMaster: true };
  }

  // 2. GUEST PIN (Single-Device Lock): from ACCESS_PIN (id = pinId) or set in the owner's panel (id = guestIdOf)
  const ids = [pinId(inputPin), guestIdOf(inputPin)];
  const slot = guestSlots().find((sl) => ids.includes(sl.id));
  if (!slot) {
    return { success: false, error: 'არასწორი PIN კოდი' };
  }
  const gid = slot.id;
  const binding = AUTH.state.guests[gid];
  const cookies = parseCookies(req.headers.cookie);
  const currentVerified = verifyToken(cookies.tesla_auth);

  if (!binding) {
    // First activation: bind to this device!
    const deviceToken = crypto.randomBytes(24).toString('hex');
    AUTH.state.guests[gid] = {
      deviceToken,
      boundAt: Date.now(),
      lastSeen: Date.now(),
      ip: clientIp(req),
      ua: (req.headers['user-agent'] || '').slice(0, 160)
    };
    AUTH.save();
    console.log(`[Auth] Single-device lock engaged for guest ${slot.n}`);
    const token = signId(gid, deviceToken);
    return { success: true, token, isMaster: false };
  } else {
    // Already bound! Check if current device is the authorized bound device:
    if (currentVerified && currentVerified.id === gid && currentVerified.deviceToken === binding.deviceToken) {
      const token = signId(gid, binding.deviceToken);
      return { success: true, token, isMaster: false };
    }

    // A DIFFERENT device is trying to reuse this PIN!
    return {
      success: false,
      error: 'ეს PIN კოდი უკვე გააქტიურებულია სხვა მოწყობილობაზე და ვერ გადაეცემა სხვას!'
    };
  }
}

// Telemetry log flood guard: max 20 lines per minute per IP.
const telemetryHits = new Map();
function isRateLimitedTelemetry(ip) {
  const now = Date.now();
  if (telemetryHits.size > 2000) telemetryHits.clear();
  const r = telemetryHits.get(ip);
  if (!r || now > r.expireAt) { telemetryHits.set(ip, { count: 1, expireAt: now + 60000 }); return false; }
  r.count++;
  return r.count > 20;
}

const PUBLIC_AUTH_PATHS = new Set([
  '/healthz', '/api/info', '/remote.html', '/p', '/eta', '/eta.html', '/api/eta', '/manifest.json',
  '/icon.svg', '/icon-192.png', '/icon-512.png', '/sw.js',
  '/api/auth/pin', '/api/telemetry/error', '/api/csp-report'
]);

function isPublicAuthPath(p) {
  if (PUBLIC_AUTH_PATHS.has(p)) return true;
  if (p.startsWith('/api/session/')) return true;
  return false;
}

// v3.10.64 (audit H1/M3): the phone page (remote.html, opened by QR without a PIN) may search and read a Google Maps link
// while ITS car is connected: the request carries the session code, and that code must have a listening car screen.
// Without a PIN or an active code these answer 401, so the search proxy is no longer open to anyone.
// v3.10.103: the phone also searches with Google Places (the car's browser key + the same caps), so it may read the key and ask a permit;
// a phone without a PIN gets only the search SKUs (autocomplete, details), see /api/google-permit.
const SESSION_GATED_PATHS = new Set(['/api/search', '/api/maps-link', '/api/gmaps-config', '/api/google-permit']);
const PHONE_SKUS = new Set(['autocomplete', 'details']);
function hasActiveSession(urlObj) {
  const code = String(urlObj.searchParams.get('code') || '').toUpperCase().trim();
  return CODE_RE.test(code) && sessions.has(code) && sessions.get(code).size > 0;
}

// Routes API spending guard (Google cannot cap it in the console): ROUTES_DAILY_CAP (default 100) / ROUTES_MONTHLY_CAP (default 4000).
// Persistence: Upstash Redis (free cloud KV, survives deploys on Render ephemeral disk) or Render Persistent Disk / local file.
const quotaAdapter = (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota' })
  : null;
// v3.10.160 (audit): an env cap can never go past the free tier, even with a typo (40000): day cap x 31 <= free, month <= 80 %
function clampDayCap(v, freeMonthly) { return Math.max(0, Math.min(v, Math.floor(freeMonthly / 31))); }
function clampMonthCap(v, freeMonthly) { return Math.max(0, Math.min(v, Math.floor(freeMonthly * 0.8))); }
const quotaFile = process.env.QUOTA_FILE_PATH || (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'routes-usage.json') : path.join(__dirname, 'routes-usage.json'));
const ROUTE_QUOTA = createRouteQuota({
  strict: true,   // v3.10.149: fail closed when the counter store cannot be read or written
  adapter: quotaAdapter,
  file: quotaAdapter ? null : quotaFile,
  dayCap: clampDayCap(parseInt(process.env.ROUTES_DAILY_CAP, 10) || 100, 5000),
  monthCap: clampMonthCap(parseInt(process.env.ROUTES_MONTHLY_CAP, 10) || 4000, 5000)
});
// Every paid Google call from the page needs a permit (v3.10.44), so the bill stays $0 after the free trial. Free monthly caps from
// developers.google.com/maps/billing-and-pricing/pricing (checked 2026-10-20): Dynamic Maps 10,000, Autocomplete Requests 10,000,
// Place Details Essentials 10,000 (formattedAddress+location; displayName would make it Pro = 5,000), Nearby Search Pro 5,000,
// Compute Routes Pro (TRAFFIC_AWARE) 5,000. Our caps are ~80 % of that plus a daily share; GOOGLE_CAP_<SKU>_DAY/_MONTH override.
// Compute Routes Enterprise (traffic information on polylines, v3.10.145) 1,000.
const GOOGLE_FREE_MONTHLY = { routes: 5000, routes_traffic: 1000, mapload: 10000, autocomplete: 10000, details: 10000, nearby: 5000 };
function skuQuota(sku, dayDefault, monthDefault) {
  const up = sku.toUpperCase();
  const adapter = quotaAdapter ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_' + sku }) : null;
  return createRouteQuota({
    strict: true,
    adapter,
    file: adapter ? null : path.join(path.dirname(quotaFile), 'google-usage-' + sku + '.json'),
    dayCap: clampDayCap(parseInt(process.env['GOOGLE_CAP_' + up + '_DAY'], 10) || dayDefault, GOOGLE_FREE_MONTHLY[sku]),
    monthCap: clampMonthCap(parseInt(process.env['GOOGLE_CAP_' + up + '_MONTH'], 10) || monthDefault, GOOGLE_FREE_MONTHLY[sku])
  });
}
const GOOGLE_QUOTAS = {
  routes: ROUTE_QUOTA,                              // 100/day, 4,000/month (free 5,000)
  routes_traffic: skuQuota('routes_traffic', 25, 800), // free 1,000 (Enterprise: traffic colours on the first route of a trip)
  mapload: skuQuota('mapload', 300, 8000),          // free 10,000
  autocomplete: skuQuota('autocomplete', 300, 8000), // free 10,000
  details: skuQuota('details', 300, 8000),          // free 10,000 (Essentials fields only)
  nearby: skuQuota('nearby', 120, 4000)             // free 5,000
};
// Startup line in the Render log: where the counters live and whether the store answered (never prints the token)
ROUTE_QUOTA.init().then(() => {
  const s = ROUTE_QUOTA.status();
  console.log('[quota] store=' + s.store + ' synced=' + s.synced + (s.lastError ? ' error=' + s.lastError : '') +
    (quotaAdapter ? '' : (process.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_TOKEN ? ' (Upstash needs BOTH UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN)' : '')));
});
/** Next Tbilisi day and the first day of next month, as YYYY-MM-DD (when a day / month cap resets). */
function quotaResetDates(nowMs) {
  const d = new Date(nowMs + 4 * 3600 * 1000);
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  const month = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return { day: next.toISOString().slice(0, 10), month: month.toISOString().slice(0, 10) };
}
const ALLOWED_EVENT_TYPES = new Set(['destination','gps']);
const CODE_RE = /^[A-Z0-9]{12,32}$/;
const MAX_BODY = 8 * 1024;
// Behind a reverse proxy (Render) the TCP peer is the proxy, so "localhost only" can't work.
// /api/chargers/sync: localhost (without proxy header) OR ?token=<ADMIN_TOKEN env>.
function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  if (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') return !req.headers['x-forwarded-for'];
  const tok = process.env.ADMIN_TOKEN;
  if (!tok) return false;
  try { return new URL(req.url, 'http://x').searchParams.get('token') === tok; } catch (e) { return false; }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg'
};

function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const k in interfaces) {
    for (const addr of interfaces[k]) {
      if (addr.family === 'IPv4' && !addr.internal) {
        addresses.push(addr.address);
      }
    }
  }
  return addresses;
}

// In-Memory Realtime Session Hub for Phone-to-Car Pairing
// Map of code -> Set of SSE Response objects
const sessions = new Map();
const MAX_SSE_TOTAL = 300, MAX_SSE_PER_CODE = 5;
let sseTotal = 0;

function sendSSE(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// In-Memory Live EV Chargers Cache & Persistent Disk Storage (dachar.ge / Revolt / Georgia EV aggregator)
// v3.10.71 (audit L7): chargers-cache.json is the snapshot kept in git (first start, CI tests); the live list the server keeps
// refreshing goes to chargers-live.json (git-ignored), so the repo file no longer changes on every sync
const CHARGERS_CACHE_FILE = path.join(PUBLIC_DIR, 'chargers-cache.json');
const CHARGERS_LIVE_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'chargers-live.json');
const CHARGERS_CACHE_TTL = 30 * 60 * 1000; // 30 minutes
let cachedLiveChargers = null;
let lastChargersFetch = 0;
// Network tariff medians from GeoCharge.ge (/tarifebi/ snapshot: 2026-10-15)
// Source: https://geocharge.ge/tarifebi/
// NOTE: These are static network-level median fallback estimates for stations where
// real-time Firestore pricing is unavailable. Real station-level prices take precedence.
const GEOCHARGE_TARIFF_MEDIANS = {
  martev: { dc: 0.80, ac: 0.65, name: 'mart EV' },
  espace: { dc: 0.75, ac: 0.60, name: 'E-Space' },
  evpower: { dc: 0.76, ac: null, name: 'EV Power' },
  ecocars: { dc: 0.78, ac: 0.71, name: 'EcoCars' },
  tegeta: { dc: 1.00, ac: 0.60, name: 'Tegeta' },
  electrify: { dc: 0.57, ac: 0.45, name: 'Electrify Georgia' },
  datene: { dc: 0.69, ac: 0.69, name: 'Da-Tene' },
  solarauto: { dc: 0.70, ac: 0.70, name: 'Solar Station' },
  moveo: { dc: 0.85, ac: 0.56, name: 'MOVEO' },
  gadatene: { dc: 0.78, ac: null, name: 'Gadatene' }
};

// v3.10.58: the medians above are only the starting point. The server reads geocharge.ge/tarifebi/ (updated there daily)
// at start and once a day, keeps the last good result in tariffs-cache.json (a Render deploy starts from the snapshot above
// and refreshes within a minute), and re-prices the stations that use a median. A page it cannot read changes nothing.
const GeoChargeTariffs = require('./geocharge-tariffs.js');
const TARIFFS_FILE = path.join(PUBLIC_DIR, 'tariffs-cache.json');
const TARIFFS_REFRESH_MS = 24 * 3600 * 1000;
let tariffsUpdated = '2026-10-15';
function applyTariffs(parsed) {
  Object.assign(GEOCHARGE_TARIFF_MEDIANS, parsed.tariffs);
  tariffsUpdated = String(parsed.updated || new Date().toISOString()).slice(0, 10);
}
try {
  if (fs.existsSync(TARIFFS_FILE)) {
    const saved = JSON.parse(fs.readFileSync(TARIFFS_FILE, 'utf8'));
    if (GeoChargeTariffs.looksValid(saved)) applyTariffs(saved);
  }
} catch (e) { console.warn('[tariffs] cache file ignored:', e.message); }

function refreshTariffs() {
  return new Promise((resolve) => {
    const req = https.get(GeoChargeTariffs.URL_TARIFFS, { headers: { 'User-Agent': 'TeslaNav/3.10 (+https://apev.onrender.com)' }, timeout: 20000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); console.warn('[tariffs] GeoCharge HTTP', res.statusCode); return resolve(false); }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 2 * 1024 * 1024) res.destroy(); });
      res.on('end', () => {
        const parsed = GeoChargeTariffs.parseTariffsPage(body);
        if (!GeoChargeTariffs.looksValid(parsed)) { console.warn('[tariffs] GeoCharge page not understood, keeping the previous medians'); return resolve(false); }
        applyTariffs(parsed);
        try { fs.writeFileSync(TARIFFS_FILE, JSON.stringify(parsed)); } catch (_) {}
        if (cachedLiveChargers) cachedLiveChargers = cachedLiveChargers.map(enrichStationTariff);
        console.log(`[tariffs] ${Object.keys(parsed.tariffs).length} network medians from GeoCharge (updated there ${parsed.updated || '?'})`);
        resolve(true);
      });
    });
    req.on('error', (e) => { console.warn('[tariffs] GeoCharge unavailable:', e.message); resolve(false); });
    req.on('timeout', () => { req.destroy(); });
  });
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isDuplicateStation(stA, stB, thresholdMeters = 30) {
  if (!stA || !stB || !stA.lat || !stA.lng || !stB.lat || !stB.lng) return false;
  // Strict safety check: ONLY duplicate if SAME operator AND within thresholdMeters!
  // Different operators at the same parking/location are NEVER merged!
  if (!stA.operator || !stB.operator || stA.operator.toLowerCase() !== stB.operator.toLowerCase()) return false;
  return haversineMeters(stA.lat, stA.lng, stB.lat, stB.lng) <= thresholdMeters;
}

function deduplicateStations(stations, radiusMeters = 30) {
  if (!Array.isArray(stations)) return [];
  const result = [];
  for (const st of stations) {
    if (!st || !st.lat || !st.lng) continue;
    const existing = result.find(r => isDuplicateStation(r, st, radiusMeters));

    if (existing) {
      // Keep maximum charging power
      const pExisting = parseInt(existing.power, 10) || 0;
      const pNew = parseInt(st.power, 10) || 0;
      if (pNew > pExisting) {
        existing.power = st.power;
      }
      // Merge unique connector types
      const connSet = new Set((existing.type || '').split(',').map(s => s.trim()).filter(Boolean));
      (st.type || '').split(',').map(s => s.trim()).filter(Boolean).forEach(c => connSet.add(c));
      existing.type = Array.from(connSet).join(', ');
      // Prefer Georgian address/name
      const hasGeo = /[\u10A0-\u10FF]/.test(st.name || '');
      const existingHasGeo = /[\u10A0-\u10FF]/.test(existing.name || '');
      if (hasGeo && !existingHasGeo) {
        existing.name = st.name;
        existing.address = st.address;
        existing.city = st.city;
      }
    } else {
      result.push({ ...st });
    }
  }
  return result;
}

function enrichStationTariff(station) {
  if (!station) return station;
  // If station already has a specific price per kWh (not generic), retain it
  // (a median price we set earlier is recomputed, so a new GeoCharge median reaches the stations)
  const fromMedian = typeof station.priceSource === 'string' && station.priceSource.startsWith('GeoCharge');
  if (!fromMedian && station.price && !station.price.includes('სტანდარტული') && !station.price.includes('უცნობი')) {
    return station;
  }

  // Tbilisi City Hall (TTC) municipal chargers: verified 33 AC stations (22 kW)
  if (station.operator === 'ttc') {
    const kw = parseInt(station.power, 10) || 0;
    if (kw <= 22) {
      station.price = '0.00 ₾/kWh (მერია · უფასო)';
      station.priceSource = 'თბილისის მერია (უფასო)';
      return station;
    }
  }

  const op = (station.operator || '').toLowerCase();
  const median = GEOCHARGE_TARIFF_MEDIANS[op];
  const kw = parseInt(station.power, 10) || 0;
  const isDc = kw >= 50;

  if (median) {
    const rate = isDc ? (median.dc || median.ac) : (median.ac || median.dc);
    if (rate != null) {
      station.price = `~${rate.toFixed(2)} ₾/kWh (სავარაუდო)`;
      station.priceSource = `GeoCharge.ge (ქსელის მედიანა, ${tariffsUpdated})`;
      return station;
    }
  }

  return station;
}

// Load disk cache on boot if available
try {
  const bootFile = fs.existsSync(CHARGERS_LIVE_FILE) ? CHARGERS_LIVE_FILE : CHARGERS_CACHE_FILE;
  if (fs.existsSync(bootFile)) {
    const diskData = JSON.parse(fs.readFileSync(bootFile, 'utf8'));
    if (diskData && Array.isArray(diskData.stations) && diskData.stations.length > 0) {
      cachedLiveChargers = deduplicateStations(diskData.stations.map(enrichStationTariff), 30);
      lastChargersFetch = diskData.timestamp || Date.now();
      console.log(`[EV] Loaded ${cachedLiveChargers.length} charging stations from ${path.basename(bootFile)}`);
    }
  }
} catch (e) {
  console.warn('[EV] Disk cache read notice:', e.message);
}

function fetchFirestorePage(pageToken) {
  const tokenParam = pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '';
  const url = 'https://firestore.googleapis.com/v1/projects/dacharge-16dd6/databases/(default)/documents/stations?pageSize=300' + tokenParam;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'TeslaNav/3.0' }, timeout: 12000 }, res => {
      if (res.statusCode !== 200) {
        return reject(new Error('Firestore status ' + res.statusCode));
      }
      let body = '';
      res.setEncoding('utf8'); // decode across chunk borders: a Georgian character split between two chunks became U+FFFD
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Firestore request timed out'));
    });
  });
}


async function getLiveGeorgiaChargers(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedLiveChargers && (now - lastChargersFetch < CHARGERS_CACHE_TTL)) {
    return cachedLiveChargers;
  }

  try {
    let p1 = await fetchFirestorePage();
    let docs = [...(p1.documents || [])];
    let next = p1.nextPageToken;

    // Paginate through all records across Georgia
    while (next) {
      try {
        let pn = await fetchFirestorePage(next);
        if (pn.documents) docs.push(...pn.documents);
        next = pn.nextPageToken;
      } catch (err) {
        console.warn('[EV] Page fetch warn:', err.message);
        break;
      }
    }

    const stations = docs.map(d => {
      const f = d.fields || {};
      const lat = f.lat ? (f.lat.doubleValue || parseFloat(f.lat.stringValue || 0)) : 0;
      const lng = f.lng ? (f.lng.doubleValue || parseFloat(f.lng.stringValue || 0)) : 0;
      if (!lat || !lng) return null;

      const operator = f.operatorId ? f.operatorId.stringValue : 'EV Network';
      const city = f.cityKa ? f.cityKa.stringValue : '';
      const addr = f.addrKa ? f.addrKa.stringValue : (f.addrEn ? f.addrEn.stringValue : '');
      
      let maxKw = 0;
      let connectorTypes = [];
      let priceGEL = null;

      if (f.connectors && f.connectors.arrayValue && f.connectors.arrayValue.values) {
        f.connectors.arrayValue.values.forEach(v => {
          const cf = v.mapValue ? v.mapValue.fields : null;
          if (cf) {
            const kw = cf.kw ? parseInt(cf.kw.integerValue || cf.kw.doubleValue || 0, 10) : 0;
            if (kw > maxKw) maxKw = kw;
            const t = cf.type ? cf.type.stringValue : null;
            if (t && !connectorTypes.includes(t)) connectorTypes.push(t);
            if (cf.pricePerKwh && cf.pricePerKwh.doubleValue != null && priceGEL === null) {
              priceGEL = cf.pricePerKwh.doubleValue;
            }
          }
        });
      }

      const name = addr ? (city ? city + ', ' + addr : addr) : (city || (operator + ' Charger'));

      return enrichStationTariff({
        lat: Math.round(lat * 1000000) / 1000000,
        lng: Math.round(lng * 1000000) / 1000000,
        name: name,
        city: city,
        address: addr,
        operator: operator,
        power: maxKw ? maxKw + ' kW' : 'Standard',
        type: connectorTypes.join(', ') || 'CCS2 / Type 2',
        price: priceGEL ? priceGEL + ' ₾/kWh' : 'სტანდარტული ტარიფი',
        hours: f.openingHours && f.openingHours.stringValue ? f.openingHours.stringValue : null // AUDIT FIX: no fake 24/7
      });
    }).filter(Boolean);

    const dedupedStations = deduplicateStations(stations, 30);
    if (dedupedStations.length > 0) {
      cachedLiveChargers = dedupedStations;
      lastChargersFetch = now;
      console.log(`[EV] Successfully synced ${dedupedStations.length} live EV charging stations across Georgia (${stations.length} raw stations deduplicated)!`);

      // Persist to disk for high-speed instant load & offline resilience
      fs.writeFile(CHARGERS_LIVE_FILE, JSON.stringify({
        source: 'dachar.ge & Revolt Georgia (GPS კოორდინატები); GeoCharge.ge (ტარიფები)',
        count: dedupedStations.length,
        timestamp: now,
        stations: dedupedStations
      }, null, 2), 'utf8', (err) => {
        if (err) console.warn('[EV] Cache file write notice:', err.message);
      });
    }
    return cachedLiveChargers || [];
  } catch (err) {
    console.warn('[EV] Failed to refresh live chargers:', err.message);
    return cachedLiveChargers || [];
  }
}

// Background automatic EV chargers synchronization (every 30 mins, only when running as server)
if (require.main === module) {
  setInterval(() => {
    getLiveGeorgiaChargers(true).catch(e => console.warn('[EV Auto-Sync] Error:', e.message));
  }, CHARGERS_CACHE_TTL);

  // v3.10.74: keep the free Render instance awake. It sleeps after 15 idle minutes and then needs 30-60 s to wake, which made
  // the car wait. Render sets RENDER_EXTERNAL_URL; asking our own public /healthz every 10 minutes goes through Render's proxy
  // and counts as traffic (one always-on free instance = ~744 h/month, inside the 750 free hours). KEEP_AWAKE=0 turns it off.
  const selfUrl = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (selfUrl && process.env.KEEP_AWAKE !== '0') {
    setInterval(() => {
      try {
        const r = https.get(selfUrl + '/healthz', { timeout: 20000, headers: { 'User-Agent': 'TeslaNav-keepalive' } }, (res) => res.resume());
        r.on('error', () => {});
        r.on('timeout', () => r.destroy());
      } catch (_) {}
    }, 10 * 60 * 1000).unref();
    console.log('[keepalive] pinging ' + selfUrl + '/healthz every 10 min');
  }

  // a deploy stops the old server with SIGTERM: write the last lastSeen times first
  process.on('SIGTERM', () => { AUTH.flush().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
  // signed-in devices: if Upstash could not be read at start, keep trying (until then signed cookies are accepted)
  setInterval(() => { if (AUTH.degraded) AUTH.retry().then((ok) => { if (ok) console.log('[auth] store readable again'); }); }, 60000);

  // GeoCharge tariff medians: soon after start, then once a day
  setTimeout(() => { refreshTariffs().catch(() => {}); }, 10000);
  setInterval(() => { refreshTariffs().catch(() => {}); }, TARIFFS_REFRESH_MS);

  // Initial background sync after 3 seconds
  setTimeout(() => {
    getLiveGeorgiaChargers(false).catch(() => {});
  }, 3000);
}

// Server-side Geocoding Proxy (OSM Nominatim) with caching & rate limiting
const searchCache = new Map();
const SEARCH_CACHE_TTL = 24 * 60 * 60 * 1000;
let lastNominatimRequestTime = 0;
const MAX_SEARCH_QUEUE_MS = 8000;       // never queue more than ~8 pending Nominatim calls
const searchHits = new Map();           // per-IP: max 30 searches/minute
function searchRateLimited(ip) {
  const now = Date.now();
  if (searchHits.size > 2000) searchHits.clear();
  const r = searchHits.get(ip);
  if (!r || now > r.expireAt) { searchHits.set(ip, { count: 1, expireAt: now + 60000 }); return false; }
  r.count++;
  return r.count > 30;
}

// Typeahead suggestions (v3.10.52): Photon (photon.komoot.io, OSM, built for search-as-you-type; "please be fair"), through
// this proxy so every car shares one 24 h cache and the public server sees at most ~4 calls a second from us.
const suggestCache = new Map();
const suggestHits = new Map();
let lastPhotonRequestTime = 0;
function suggestRateLimited(ip) {
  const now = Date.now();
  if (suggestHits.size > 2000) suggestHits.clear();
  const r = suggestHits.get(ip);
  if (!r || now > r.expireAt) { suggestHits.set(ip, { count: 1, expireAt: now + 60000 }); return false; }
  r.count++;
  return r.count > 120;
}
function photonSuggest(query, bias) {
  return new Promise((resolve) => {
    const q = (query || '').trim();
    if (q.length < 3) return resolve([]);
    const key = q.toLowerCase() + (bias ? '|' + bias.lat.toFixed(1) + ',' + bias.lon.toFixed(1) : '');
    const cached = suggestCache.get(key);
    if (cached && Date.now() - cached.t < SEARCH_CACHE_TTL) return resolve(cached.data);
    // <= 4 calls a second to the public server: a call that comes too soon waits its turn (never more than ~1 s of queue)
    const now = Date.now();
    const waitMs = Math.max(0, lastPhotonRequestTime + 250 - now);
    if (waitMs > 1000) return resolve(cached ? cached.data : []);
    lastPhotonRequestTime = now + waitMs;
    setTimeout(() => photonFetch(q, bias, key, cached, resolve), waitMs);
  });
}

function photonFetch(q, bias, key, cached, resolve) {
  // Georgia and the neighbours the Nominatim search also covers (TR, AM, AZ); the car position only ranks, it does not filter
  const url = 'https://photon.komoot.io/api/?limit=6&bbox=26,36,51,44&q=' + encodeURIComponent(q) + (bias ? '&lat=' + bias.lat.toFixed(4) + '&lon=' + bias.lon.toFixed(4) : '');
  const req = https.get(url, { headers: { 'User-Agent': 'TeslaNav/3.10 (+https://apev.onrender.com; automotive navigation client)' }, timeout: 4000 }, (res) => {
    if (res.statusCode !== 200) { res.resume(); return resolve(cached ? cached.data : []); }
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      try {
        const data = SearchUtil.photonToResults(JSON.parse(body));
        suggestCache.set(key, { t: Date.now(), data });
        if (suggestCache.size > 300) suggestCache.delete(suggestCache.keys().next().value);
        resolve(data);
      } catch (_) { resolve(cached ? cached.data : []); }
    });
  });
  req.on('error', () => resolve(cached ? cached.data : []));
  req.on('timeout', () => { req.destroy(); resolve(cached ? cached.data : []); });
}

// ---- Fixed speed cameras (v3.10.54; OpenStreetMap via Overpass): fetched by the server once a day, never by the browser ----
const SpeedCameras = require('./speed-cameras.js');
const CAMERAS_FILE = path.join(PUBLIC_DIR, 'cameras-cache.json');
const CAMERAS_TTL_MS = 24 * 3600 * 1000;
const CAMERAS_QUERY = '[out:json][timeout:90];node["highway"="speed_camera"](41.0,40.0,43.6,46.8);out;'; // whole of Georgia
// OVERPASS_ENDPOINTS (comma list) overrides the servers; the tests point it at a local fake
const CAMERAS_ENDPOINTS = (process.env.OVERPASS_ENDPOINTS || '').split(',').map((x) => x.trim()).filter(Boolean).length
  ? process.env.OVERPASS_ENDPOINTS.split(',').map((x) => x.trim()).filter(Boolean)
  : ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
let camerasCache = { t: 0, cameras: [] };
let camerasPending = null;
try {
  if (fs.existsSync(CAMERAS_FILE)) {
    const saved = JSON.parse(fs.readFileSync(CAMERAS_FILE, 'utf8'));
    if (saved && Array.isArray(saved.cameras)) camerasCache = { t: Number(saved.t) || 0, cameras: saved.cameras };
  }
} catch (e) { console.warn('[cameras] cache file ignored:', e.message); }

function overpassPost(endpoint, query) {
  return new Promise((resolve, reject) => {
    const body = 'data=' + encodeURIComponent(query);
    const u = new URL(endpoint);
    const req = (u.protocol === 'http:' ? http : https).request({
      method: 'POST', hostname: u.hostname, port: u.port || undefined, path: u.pathname, timeout: 100000,   // the public server needs ~45 s for this (measured 2026-10-20)
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'TeslaNav/3.10 (+https://apev.onrender.com)' }
    }, resp => {
      let data = '';
      resp.setEncoding('utf8');
      resp.on('data', c => { data += c; if (data.length > 5 * 1024 * 1024) resp.destroy(); });
      resp.on('end', () => {
        if (resp.statusCode !== 200) return reject(new Error('HTTP ' + resp.statusCode));
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('bad JSON')); }
      });
      resp.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body); req.end();
  });
}

// v3.10.68 (audit M4): Render's disk is wiped on every deploy, and the Overpass query takes ~45 s or fails when Overpass is
// busy, so the list is also kept in Upstash (<UPSTASH_REDIS_KEY>_cameras) and read from there after a restart. A stale list
// is served at once and refreshed in the background; only with no list at all does a request wait for Overpass.
const CAMERAS_STORE = (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_cameras', timeoutMs: 6000 })
  : null;
let camerasStoreRead = null;
let camerasNextTry = 0;
function readCamerasStore() {
  if (!camerasStoreRead) {
    camerasStoreRead = (CAMERAS_STORE ? CAMERAS_STORE.load() : Promise.resolve(null)).then((v) => {
      if (v && Array.isArray(v.cameras) && v.cameras.length && (Number(v.t) || 0) > camerasCache.t) {
        camerasCache = { t: Number(v.t) || 0, cameras: v.cameras };
        console.log(`[cameras] ${v.cameras.length} speed cameras restored from Upstash`);
      }
    }, (e) => console.warn('[cameras] Upstash read failed:', e.message));
  }
  return camerasStoreRead;
}

function refreshCameras() {
  if (camerasPending) return camerasPending;
  camerasPending = (async () => {
    let lastErr = null;
    for (const ep of CAMERAS_ENDPOINTS) {
      try {
        const cams = SpeedCameras.parseOverpass(await overpassPost(ep, CAMERAS_QUERY));
        if (cams.length) {
          camerasCache = { t: Date.now(), cameras: cams };
          try { fs.writeFileSync(CAMERAS_FILE, JSON.stringify(camerasCache)); } catch (_) {}
          if (CAMERAS_STORE) CAMERAS_STORE.save(camerasCache).catch(() => {});
          console.log(`[cameras] ${cams.length} speed cameras loaded from ${new URL(ep).hostname}`);
          return camerasCache;
        }
      } catch (e) { lastErr = e; }
    }
    console.warn('[cameras] Overpass unavailable, serving the previous list:', lastErr && lastErr.message);
    camerasNextTry = Date.now() + 5 * 60 * 1000;   // try again in 5 minutes
    return camerasCache;
  })().finally(() => { camerasPending = null; });
  return camerasPending;
}

// ---- v3.10.157 (83): cafe / toilets / shop near the DC chargers, once a day (file cache only: no Upstash write) ----
const AMEN_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'charger-amenities.json');
const AMEN_TTL_MS = 24 * 3600 * 1000;
let amenCache = { t: 0, map: {} }, amenPending = null, amenNextTry = 0;
try { if (fs.existsSync(AMEN_FILE)) { const v = JSON.parse(fs.readFileSync(AMEN_FILE, 'utf8')); if (v && v.map) amenCache = { t: Number(v.t) || 0, map: v.map }; } } catch (_) {}
/** DC chargers (> 22 kW) as unique [lat, lng] points, keyed like the browser (4 decimals). */
function amenityPoints(stations) {
  const seen = new Map();
  for (const st of stations || []) {
    const kw = parseFloat(String(st.power || '').replace(',', '.')) || 0;
    const lat = Number(st.lat), lng = Number(st.lng != null ? st.lng : st.lon);
    if (kw <= 22 || !isFinite(lat) || !isFinite(lng)) continue;
    const key = lat.toFixed(4) + ',' + lng.toFixed(4);
    if (!seen.has(key)) seen.set(key, [lat, lng]);
  }
  return seen;
}
function amenityQuery(points) {
  const parts = [];
  for (const [lat, lng] of points.values()) parts.push('nwr(around:200,' + lat.toFixed(5) + ',' + lng.toFixed(5) + ')[~"^(amenity|shop)$"~"^(cafe|restaurant|fast_food|toilets|supermarket|convenience)$"];');
  return '[out:json][timeout:90];(' + parts.join('') + ');out tags center;';
}
/** { key: "cws" subset } for every charger with something within 210 m. */
function amenityMap(points, elements) {
  const pois = [];
  for (const el of elements || []) {
    const lat = typeof el.lat === 'number' ? el.lat : el.center && el.center.lat, lon = typeof el.lon === 'number' ? el.lon : el.center && el.center.lon;
    const t = el.tags || {};
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;
    const k = /^(cafe|restaurant|fast_food)$/.test(t.amenity || '') ? 'c' : t.amenity === 'toilets' ? 'w' : /^(supermarket|convenience)$/.test(t.shop || '') ? 's' : '';
    if (k) pois.push([lat, lon, k]);
  }
  const out = {};
  for (const [key, [lat, lng]] of points) {
    const kx = 111320 * Math.cos(lat * Math.PI / 180);
    let f = '';
    for (const [a, b, k] of pois) {
      if (f.includes(k) || Math.abs(a - lat) > 0.003) continue;
      if (Math.hypot((a - lat) * 110540, (b - lng) * kx) <= 210) f += k;
    }
    if (f) out[key] = ['c', 'w', 's'].filter((x) => f.includes(x)).join('');
  }
  return out;
}
function refreshAmenities() {
  if (amenPending) return amenPending;
  amenPending = (async () => {
    const points = amenityPoints(await getLiveGeorgiaChargers().catch(() => []));
    if (!points.size) { amenNextTry = Date.now() + 6 * 3600 * 1000; return amenCache; }
    const q = amenityQuery(points);
    for (const ep of CAMERAS_ENDPOINTS) {
      try {
        const j = await overpassPost(ep, q);
        amenCache = { t: Date.now(), map: amenityMap(points, j && j.elements) };
        try { fs.writeFileSync(AMEN_FILE, JSON.stringify(amenCache)); } catch (_) {}
        console.log('[amenities] ' + Object.keys(amenCache.map).length + ' of ' + points.size + ' DC chargers have something near');
        return amenCache;
      } catch (_) {}
    }
    amenNextTry = Date.now() + 6 * 3600 * 1000;   // Overpass busy: try again in 6 h, keep the old list meanwhile
    return amenCache;
  })().finally(() => { amenPending = null; });
  return amenPending;
}

// ---- Overpass tile cache for the speed limit and traffic light tiles (v3.10.69, audit H2) ----
// The car used to ask the public Overpass servers itself and gave up after 12-20 s; Overpass often needs longer or answers
// 429 when busy. Now the car asks /api/overpass?data=<the same query> first: the server waits up to 100 s, keeps every
// answer for 7 days (served stale up to 30 days when Overpass fails) and shares it between devices. Only the two tile
// queries of speed-limit.js and traffic-signals.js over a small box in the region are accepted: no open proxy.
const OVERPASS_TILE_RE = /^\[out:json\]\[timeout:\d{1,3}\];(way\[highway~"\^\(motorway\|trunk\|primary\|secondary\|tertiary\|unclassified\|residential\|living_street\)\(_link\)\?\$"\]|node\[highway=traffic_signals\])\((-?\d{1,3}\.\d{1,7}),(-?\d{1,3}\.\d{1,7}),(-?\d{1,3}\.\d{1,7}),(-?\d{1,3}\.\d{1,7})\);out (tags geom|500);$/;
const OVERPASS_FRESH_MS = 7 * 24 * 3600 * 1000, OVERPASS_STALE_MS = 30 * 24 * 3600 * 1000, OVERPASS_CACHE_BYTES = 60 * 1024 * 1024;

// v3.10.118: the traffic light tile also asks for speed bumps, railway level crossings and schools (TrafficSignalsEngine.tileQuery);
// the same box four times, nothing else
const OVERPASS_HAZ_RE = /^\[out:json\]\[timeout:\d{1,3}\];\(node\[highway=traffic_signals\](\((-?\d{1,3}\.\d{1,7}),(-?\d{1,3}\.\d{1,7}),(-?\d{1,3}\.\d{1,7}),(-?\d{1,3}\.\d{1,7})\));node\[traffic_calming~"\^\(bump\|hump\|table\|cushion\)\$"\]\1;node\[railway=level_crossing\]\1;nwr\[amenity=school\]\1;\);out center 600;(?:node\[highway=crossing\]\[crossing!~"\^\(traffic_signals\|no\)\$"\]\1;out 300;)?$/;   // v3.10.157 (72): + pedestrian crossings, own cap

/** The cache key of an allowed tile query (the [timeout:N] part removed), or null for anything else. */
function overpassTileKey(q) {
  const m = OVERPASS_TILE_RE.exec(String(q || '')) || OVERPASS_HAZ_RE.exec(String(q || ''));
  if (!m) return null;
  const s = +m[2], w = +m[3], n = +m[4], e = +m[5];
  if (!(n > s && e > w && n - s <= 0.02 && e - w <= 0.03 && s >= 36 && n <= 46 && w >= 26 && e <= 51)) return null;
  return String(q).replace(/^\[out:json\]\[timeout:\d+\];/, '');
}

const overpassCache = new Map();   // key -> { t, body }
let overpassCacheBytes = 0;
const overpassInflight = new Map();
let overpassActive = 0;
const overpassWaiting = [];
function overpassSlot() {
  if (overpassActive < 2) { overpassActive++; return Promise.resolve(); }
  return new Promise((r) => overpassWaiting.push(r));
}
function overpassRelease() {
  const next = overpassWaiting.shift();
  if (next) next(); else overpassActive--;
}
function overpassRemember(key, body) {
  const old = overpassCache.get(key);
  if (old) { overpassCacheBytes -= old.body.length; overpassCache.delete(key); }
  overpassCache.set(key, { t: Date.now(), body });
  overpassCacheBytes += body.length;
  while (overpassCacheBytes > OVERPASS_CACHE_BYTES && overpassCache.size) {
    const [k, v] = overpassCache.entries().next().value;
    overpassCache.delete(k); overpassCacheBytes -= v.body.length;
  }
}

/** The Overpass JSON text for an allowed tile query: cache, else Overpass (2 at a time, mirrors in turn). */
function overpassTile(q, key) {
  const hit = overpassCache.get(key);
  if (hit && Date.now() - hit.t < OVERPASS_FRESH_MS) return Promise.resolve(hit.body);
  if (overpassInflight.has(key)) return overpassInflight.get(key);
  const p = (async () => {
    await overpassSlot();
    try {
      let lastErr = null;
      const query = '[out:json][timeout:60];' + key;
      for (const ep of CAMERAS_ENDPOINTS) {
        try {
          const json = await overpassPost(ep, query);
          if (!json || !Array.isArray(json.elements)) throw new Error('bad answer');
          const body = JSON.stringify({ elements: json.elements });
          overpassRemember(key, body);
          return body;
        } catch (e) { lastErr = e; }
      }
      if (hit && Date.now() - hit.t < OVERPASS_STALE_MS) return hit.body;   // an old tile beats no tile
      throw lastErr || new Error('Overpass failed');
    } finally { overpassRelease(); }
  })().finally(() => overpassInflight.delete(key));
  overpassInflight.set(key, p);
  return p;
}

async function getSpeedCameras() {
  await readCamerasStore();
  const has = camerasCache.cameras.length > 0;
  if (has && Date.now() - camerasCache.t < CAMERAS_TTL_MS) return camerasCache;
  if (Date.now() < camerasNextTry) return camerasCache;
  if (has) { refreshCameras(); return camerasCache; }   // stale: answer now, refresh behind
  return refreshCameras();
}

// Google Maps share links from the phone (v3.10.53). A short link (maps.app.goo.gl) is resolved by reading only its redirect
// Location header (no Google page is downloaded, no Google API is called); the coordinates come from the URL itself.
// A link that holds only a place name falls back to our Nominatim search.
const mapsLinkCache = new Map();
function resolveShortMapsLink(link, hops) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(link); } catch (_) { return resolve(''); }
    if (SearchUtil.mapsLinkKind(u.href) !== 'short' || hops > 4) return resolve('');
    const req = https.request({ method: 'GET', hostname: u.hostname, path: u.pathname + u.search, timeout: 5000,
      headers: { 'User-Agent': 'TeslaNav/3.10 (+https://apev.onrender.com)' } }, (res) => {
      res.resume();   // only the redirect header is used; the body is never read
      const loc = res.headers.location;
      if (res.statusCode < 300 || res.statusCode >= 400 || !loc) return resolve('');
      const next = new URL(loc, u).href;
      const kind = SearchUtil.mapsLinkKind(next);
      if (kind === 'full') return resolve(next);
      if (kind === 'short') return resolveShortMapsLink(next, hops + 1).then(resolve);
      resolve('');
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
    req.end();
  });
}
async function resolveMapsLink(text, bias) {
  const link = SearchUtil.extractUrl(text);
  const kind = SearchUtil.mapsLinkKind(link);
  if (!kind) return { error: 'not_maps_link' };
  const cached = mapsLinkCache.get(link);
  if (cached && Date.now() - cached.t < SEARCH_CACHE_TTL) return cached.data;
  const full = kind === 'full' ? link : await resolveShortMapsLink(link, 0);
  const p = full ? SearchUtil.parseMapsUrl(full) : null;
  let data;
  if (p && p.lat != null) data = { name: p.name || 'Google Maps-ის ადგილი', lat: p.lat, lng: p.lng, approx: false };
  else if (p && p.name) {
    const r = (await searchNominatimProxy(p.name, bias))[0];
    data = r ? { name: p.name, lat: parseFloat(r.lat), lng: parseFloat(r.lon), approx: true, address: r.display_name } : { error: 'not_found', name: p.name };
  } else data = { error: full ? 'no_place' : 'unresolved' };
  if (!data.error || data.error === 'not_found') {
    mapsLinkCache.set(link, { t: Date.now(), data });
    if (mapsLinkCache.size > 200) mapsLinkCache.delete(mapsLinkCache.keys().next().value);
  }
  return data;
}

function searchNominatimProxy(query, bias) {
  return new Promise((resolve) => {
    // the result depends on the bias area, so it is part of the cache key (rounded to ~10 km)
    const biasKey = bias ? '|' + bias.lat.toFixed(1) + ',' + bias.lon.toFixed(1) : '';
    const qClean = (query || '').trim().toLowerCase() + biasKey;
    if (!query || query.trim().length < 2) return resolve([]);

    const cached = searchCache.get(qClean);
    if (cached && (Date.now() - cached.timestamp < SEARCH_CACHE_TTL)) {
      return resolve(cached.data);
    }

    const now = Date.now();
    const waitMs = Math.max(0, 1000 - (now - lastNominatimRequestTime));
    if (lastNominatimRequestTime - now > MAX_SEARCH_QUEUE_MS) return resolve(cached ? cached.data : []);
    lastNominatimRequestTime = now + waitMs;

    setTimeout(() => {
      const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&countrycodes=ge,am,tr,az&limit=6&addressdetails=1&extratags=1&accept-language=ka,en${bias ? `&viewbox=${(bias.lon - 0.5).toFixed(3)},${(bias.lat + 0.4).toFixed(3)},${(bias.lon + 0.5).toFixed(3)},${(bias.lat - 0.4).toFixed(3)}` : ''}`;   // viewbox = soft bias (not bounded) towards the car
      const req = https.get(url, {
        headers: {
          'User-Agent': 'TeslaNav/3.9 (+https://apev.onrender.com; automotive navigation client)'
        },
        timeout: 8000
      }, res => {
        if (res.statusCode !== 200) {
          return resolve(cached ? cached.data : []);
        }
        let body = '';
        res.setEncoding('utf8'); // keep multi-byte (Georgian) characters intact across chunks
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (Array.isArray(data)) {
              searchCache.set(qClean, { timestamp: Date.now(), data });
              if (searchCache.size > 200) {
                const oldest = searchCache.keys().next().value;
                searchCache.delete(oldest);
              }
              resolve(data);
            } else {
              resolve([]);
            }
          } catch (e) {
            resolve([]);
          }
        });
      });
      req.on('error', () => resolve(cached ? cached.data : []));
      req.on('timeout', () => { req.destroy(); resolve(cached ? cached.data : []); });
    }, waitMs);
  });
}

/** v3.10.116: the village / town name for a point (weather along the route: "near Gudauri"), Nominatim reverse at zoom 14,
 *  the same 1 request a second as the search, cached per ~1 km for a day. Resolves to "" on any problem. */
const reverseCache = new Map();
function reverseName(json) {
  const a = (json && json.address) || {};
  return String(a.village || a.town || a.city || a.hamlet || a.suburb || a.municipality || a.county || (json && json.name) || '').slice(0, 60);
}
function reverseNominatimProxy(lat, lon) {
  return new Promise((resolve) => {
    const key = lat.toFixed(2) + ',' + lon.toFixed(2);
    const cached = reverseCache.get(key);
    if (cached && Date.now() - cached.t < SEARCH_CACHE_TTL) return resolve(cached.name);
    const now = Date.now();
    const waitMs = Math.max(0, 1000 - (now - lastNominatimRequestTime));
    if (lastNominatimRequestTime - now > MAX_SEARCH_QUEUE_MS) return resolve('');
    lastNominatimRequestTime = now + waitMs;
    setTimeout(() => {
      const url = 'https://nominatim.openstreetmap.org/reverse?format=json&zoom=14&accept-language=ka,en&lat=' + lat.toFixed(5) + '&lon=' + lon.toFixed(5);
      const req = https.get(url, { headers: { 'User-Agent': 'TeslaNav/3.10 (+https://apev.onrender.com; automotive navigation client)' }, timeout: 8000 }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return resolve(''); }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let name = '';
          try { name = reverseName(JSON.parse(body)); } catch (_) {}
          reverseCache.set(key, { t: Date.now(), name });
          if (reverseCache.size > 500) reverseCache.delete(reverseCache.keys().next().value);
          resolve(name);
        });
      });
      req.on('error', () => resolve(''));
      req.on('timeout', () => { req.destroy(); resolve(''); });
    }, waitMs);
  });
}

/**
 * v3.10.117: trips planned on the phone for later ("tomorrow 9:00, airport"). The car is usually asleep then, so the plan waits
 * here, keyed by the pairing code, until the car's Google map opens and asks for it. One plan per code, from 10 min ago up to
 * 7 days ahead, dropped 3 h after its departure time. Kept in Upstash (<UPSTASH_REDIS_KEY>_plans) because Render's disk and
 * memory do not survive a restart; a local file without Upstash.
 */
const PLANS_STORE = quotaAdapter
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_plans', timeoutMs: 6000 })
  : null;
const PLANS_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'trip-plans.json');
const PLAN_KEEP_MS = 3 * 3600 * 1000, PLAN_AHEAD_MS = 7 * 864e5, MAX_PLANS = 1000;
let tripPlans = null;
function cleanPlan(d, now) {
  if (!d || typeof d !== 'object') return null;
  const lat = Number(d.lat), lng = Number(d.lng), departAt = Number(d.departAt);
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || !isFinite(departAt)) return null;
  if (departAt < now - 10 * 60000 || departAt > now + PLAN_AHEAD_MS) return null;
  return { name: String(d.name || 'დანიშნულება').slice(0, 80), fullName: String(d.fullName || '').slice(0, 200), lat, lng, departAt, t: now };
}
async function loadPlans() {
  if (tripPlans) return tripPlans;
  let v = null;
  try { v = PLANS_STORE ? await PLANS_STORE.load() : JSON.parse(fs.readFileSync(PLANS_FILE, 'utf8')); } catch (_) {}
  tripPlans = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  return tripPlans;
}
function prunePlans(now) {
  for (const k of Object.keys(tripPlans)) { const p = tripPlans[k]; if (!p || !(p.departAt + PLAN_KEEP_MS > now)) delete tripPlans[k]; }
}
function savePlans() {
  if (PLANS_STORE) return PLANS_STORE.save(tripPlans).catch(() => false);
  try { fs.writeFileSync(PLANS_FILE, JSON.stringify(tripPlans)); } catch (_) {}
  return Promise.resolve(true);
}

/**
 * v3.10.153: "📷 კამერა აქ" (the car's one-tap camera report). A tap stores the car's GPS point, heading and speed as a PENDING
 * report; nothing reaches the warnings until the owner confirms it in the devices panel (/api/admin/cameras). Confirmed reports
 * are added to /api/cameras next to the OSM list. A second tap near the same spot and direction counts on the same report (×2).
 * Kept in Upstash (<UPSTASH_REDIS_KEY>_camreports) because Render's disk is wiped on deploy; a local file without Upstash. A failed
 * read never becomes an empty list that a later write would save over the real one: the write is refused (503) instead.
 */
// v3.10.154 (owner's free-tier rule, also for Upstash: free plan 500K commands a month): the camera reports and the diagnostics
// may write to Upstash at most EXTRA_WRITES_PER_DAY times a day in all (300 × 31 = 9.3K a month, under 2 % of the free plan);
// over it they answer 429 instead of writing (fails closed). Reads: one per store per server start.
const EXTRA_WRITES_PER_DAY = 300;
let extraWrites = { day: '', n: 0 };
function extraWriteAllowed() {
  const day = new Date().toISOString().slice(0, 10);
  if (extraWrites.day !== day) extraWrites = { day, n: 0 };
  if (extraWrites.n >= EXTRA_WRITES_PER_DAY) return false;
  extraWrites.n++;
  return true;
}
const CAMREP_STORE = quotaAdapter
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_camreports', timeoutMs: 6000 })
  : null;
const CAMREP_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'camera-reports.json');
const CAMREP_MAX = 300, CAMREP_PER_DAY = 40, CAMREP_SAME_M = 40;
let camReports = null, camReportsLoading = null;
const hazardHits = new Map();       // ip -> { day, n } (v3.10.155)
const camReportHits = new Map();   // ip -> { day, n }
function loadCamReports() {
  if (camReports) return Promise.resolve(camReports);
  if (!camReportsLoading) {
    camReportsLoading = (async () => {
      let v = null;
      if (CAMREP_STORE) v = await CAMREP_STORE.load();   // rejects when Upstash cannot be read: then no list (and no write)
      else { try { v = JSON.parse(fs.readFileSync(CAMREP_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      const list = v && Array.isArray(v.list) ? v.list : [];
      camReports = { seq: Math.max(Number(v && v.seq) || 0, list.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0)), list };
      return camReports;
    })().finally(() => { camReportsLoading = null; });
  }
  return camReportsLoading;
}
function saveCamReports() {
  if (CAMREP_STORE) return CAMREP_STORE.save(camReports).catch(() => false);
  try { fs.writeFileSync(CAMREP_FILE, JSON.stringify(camReports)); } catch (_) { return Promise.resolve(false); }
  return Promise.resolve(true);
}
/** A report body from the car -> { lat, lon, dir, spd, acc } or null. Georgia and around only (the same box as the Overpass tiles). */
function cleanCamReport(d) {
  if (!d || typeof d !== 'object') return null;
  const lat = Number(d.lat), lon = Number(d.lon), dir = Number(d.dir), spd = Number(d.spd), acc = Number(d.acc);
  if (!(lat >= 36 && lat <= 46 && lon >= 26 && lon <= 51)) return null;
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  return {
    lat: r6(lat), lon: r6(lon),
    dir: isFinite(dir) && d.dir !== null && d.dir !== '' ? Math.round(((dir % 360) + 360) % 360) : null,
    spd: isFinite(spd) && spd >= 0 && spd < 300 ? Math.round(spd) : null,
    acc: isFinite(acc) && acc >= 0 && acc < 10000 ? Math.round(acc) : null
  };
}
/** Adds a report (or counts it on a report within 40 m facing the same way). Returns { report, merged }. */
function addCamReport(c, kind, now) {
  const near = camReports.list.find((r) => SpeedCameras.distanceM(r.lat, r.lon, c.lat, c.lon) <= CAMREP_SAME_M &&
    (r.dir == null || c.dir == null || SpeedCameras.angleDiff(r.dir, c.dir) <= 45));
  if (near) { near.n = (near.n || 1) + 1; near.last = now; return { report: near, merged: true }; }
  const report = Object.assign({ id: ++camReports.seq, t: now, last: now, n: 1, by: kind === 'master' ? 'master' : 'guest', ok: false }, c);
  camReports.list.push(report);
  return { report, merged: false };
}
/** Confirmed reports in the /api/cameras shape (ids "u<n>", so they never collide with OSM node ids). */
function confirmedCameras() {
  if (!camReports) return [];
  return camReports.list.filter((r) => r.ok).map((r) => ({ id: 'u' + r.id, lat: r.lat, lon: r.lon, ms: 0, dir: r.dir, avg: false, user: true }));
}

/**
 * v3.10.153: Content-Security-Policy-Report-Only. A full policy that BLOCKS NOTHING: the browser only reports what it would have
 * blocked to /api/csp-report, and the owner sees the counts in the devices panel (/api/admin/csp). When the car has run it for a
 * while without unexpected reports, the policy can be switched to enforcing. Only HTML pages carry it.
 */
const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://maps.googleapis.com https://maps.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https://*.googleapis.com https://*.gstatic.com https://*.google.com https://*.ggpht.com https://tiles.openfreemap.org https://tile.openstreetmap.org https://server.arcgisonline.com https://*.basemaps.cartocdn.com https://api.tomtom.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https://*.googleapis.com https://*.gstatic.com https://*.google.com https://router.project-osrm.org https://routing.openstreetmap.de https://tiles.openfreemap.org https://tile.openstreetmap.org https://server.arcgisonline.com https://*.basemaps.cartocdn.com https://overpass-api.de https://overpass.private.coffee https://maps.mail.ru https://api.open-meteo.com https://air-quality-api.open-meteo.com https://api.tomtom.com data: blob:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "media-src 'self' data: blob:",
  "manifest-src 'self'",
  "object-src 'none'", "base-uri 'self'", "frame-ancestors 'self'", "form-action 'self'",
  'report-uri /api/csp-report'
].join('; ');
const cspReports = new Map();   // "directive blocked" -> { directive, blocked, page, n, first, last }
let cspReportsTotal = 0;
/** One browser report (the old "csp-report" object or a Reporting API entry) -> { directive, blocked, page } or null. */
function parseCspReport(j) {
  const r = j && (j['csp-report'] || (j.body && typeof j.body === 'object' ? j.body : null) || j);
  if (!r || typeof r !== 'object') return null;
  const directive = String(r['effective-directive'] || r.effectiveDirective || r['violated-directive'] || r.violatedDirective || '').split(' ')[0].slice(0, 40);
  let blocked = String(r['blocked-uri'] || r.blockedURL || r.blockedUri || '').slice(0, 300);
  try { if (/^[a-z]+:\/\//i.test(blocked)) blocked = new URL(blocked).origin; } catch (_) {}
  let page = String(r['document-uri'] || r.documentURL || '').slice(0, 300);
  try { page = new URL(page).pathname; } catch (_) { page = ''; }
  if (!directive) return null;
  return { directive, blocked: blocked.slice(0, 80) || '(none)', page: page.slice(0, 40) };
}
function rememberCspReport(rep, now) {
  const key = rep.directive + ' ' + rep.blocked;
  const old = cspReports.get(key);
  cspReportsTotal++;
  if (old) { old.n++; old.last = now; return; }
  if (cspReports.size >= 100) return;   // a flood of new keys cannot grow memory
  cspReports.set(key, Object.assign({ n: 1, first: now, last: now }, rep));
  console.warn('[csp-report-only]', rep.directive, rep.blocked, 'on', rep.page || '?');
}

/**
 * v3.10.154: one-tap diagnostics ("🩺 დიაგნოსტიკის გაგზავნა" in the debug HUD and in the devices panel). The car sends what the
 * HUD shows (version, fps, GPS, Google counters, flags), its last JS errors and the last rotation test; the owner reads it in the
 * devices panel (/api/admin/diag) instead of photographing the HUD. Plain text only, 12 KB a report, the last 20 kept (Upstash
 * <UPSTASH_REDIS_KEY>_diag, a local file without it), 10 an hour per IP. No PIN, token or exact position goes in (the page
 * rounds the coordinates to ~1 km before sending).
 */
const DIAG_STORE = quotaAdapter
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_diag', timeoutMs: 6000 })
  : null;
const DIAG_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'diag-reports.json');
const DIAG_KEEP = 20, DIAG_MAX_TEXT = 12000, DIAG_PER_HOUR = 10;
let diagReports = null, diagLoading = null;
const diagHits = new Map();
function loadDiag() {
  if (diagReports) return Promise.resolve(diagReports);
  if (!diagLoading) {
    diagLoading = (async () => {
      let v = null;
      if (DIAG_STORE) v = await DIAG_STORE.load();
      else { try { v = JSON.parse(fs.readFileSync(DIAG_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      diagReports = { seq: Number(v && v.seq) || 0, list: v && Array.isArray(v.list) ? v.list : [] };
      return diagReports;
    })().finally(() => { diagLoading = null; });
  }
  return diagLoading;
}
function saveDiag() {
  if (DIAG_STORE) return DIAG_STORE.save(diagReports).catch(() => false);
  try { fs.writeFileSync(DIAG_FILE, JSON.stringify(diagReports)); } catch (_) { return Promise.resolve(false); }
  return Promise.resolve(true);
}
/** Keeps printable text only (tabs/newlines allowed), cut to the limit. */
function cleanDiagText(t) {
  return String(t == null ? '' : t).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').slice(0, DIAG_MAX_TEXT);
}

/** v3.10.154: 6-digit short codes for pairing the phone without the QR (in memory: a restart only means opening the window again). */
const PAIR_TTL_MS = 15 * 60 * 1000, PAIR_MAX = 500;
const pairCodes = new Map();   // short -> { code, exp }
function issuePairCode(code, now) {
  for (const [k, v] of pairCodes) if (v.exp < now) pairCodes.delete(k);
  for (const [k, v] of pairCodes) if (v.code === code) { v.exp = now + PAIR_TTL_MS; return { short: k, expiresAt: v.exp }; }
  if (pairCodes.size >= PAIR_MAX) return null;
  let short;
  do { short = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (pairCodes.has(short));
  pairCodes.set(short, { code, exp: now + PAIR_TTL_MS });
  return { short, expiresAt: now + PAIR_TTL_MS };
}
const pairTries = new Map();
let pairTriesAll = { win: 0, n: 0 };
function pairTriesLimited(ip) {
  const now = Date.now(), win = Math.floor(now / 600000);
  if (pairTriesAll.win !== win) pairTriesAll = { win, n: 0 };
  // v3.10.160 (audit): one address over its own 10 tries no longer counts towards the shared 300, so a single client cannot
  // lock the 6-digit pairing for everyone; the shared limit still stops a guess spread over many addresses
  if (pairTries.size > 5000) pairTries.clear();
  const r = pairTries.get(ip);
  if (r && r.win === win && r.n >= 10) { r.n++; return true; }
  if (pairTriesAll.n >= 300) return true;
  pairTriesAll.n++;
  if (!r || r.win !== win) pairTries.set(ip, { win, n: 1 }); else r.n++;
  return false;
}

/** v3.10.155: whose data this is: the owner's devices share one record, each guest PIN its own, the open mode one. */
function accountKey(req) {
  if (!RAW_PINS.length) return 'open';
  const me = currentDevice(req);
  if (!me) return null;
  return me.kind === 'master' ? 'master' : 'g:' + String(me.id || '').slice(0, 16);
}

/**
 * v3.10.155: temporary hazards (👮 police, 💥 crash, 🚧 road works): one tap in the car, shared with every signed-in device, gone by
 * themselves after 1-2 h. A second report of the same kind within 150 m refreshes it (×2). Kept in memory and in Upstash
 * (<UPSTASH_REDIS_KEY>_hazards, read once at start) under the shared daily write cap; the list is served from memory.
 */
const HAZARD_TTL_MIN = { police: 60, crash: 90, works: 120 };
const HAZARD_MAX = 200, HAZARD_SAME_M = 150;
const HAZARD_STORE = quotaAdapter
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_hazards', timeoutMs: 6000 })
  : null;
const HAZARD_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'hazards.json');
let hazards = null, hazardsLoading = null;
function loadHazards() {
  if (hazards) return Promise.resolve(hazards);
  if (!hazardsLoading) {
    hazardsLoading = (async () => {
      let v = null;
      if (HAZARD_STORE) v = await HAZARD_STORE.load();
      else { try { v = JSON.parse(fs.readFileSync(HAZARD_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      hazards = { seq: Number(v && v.seq) || 0, list: v && Array.isArray(v.list) ? v.list : [] };
      return hazards;
    })().finally(() => { hazardsLoading = null; });
  }
  return hazardsLoading;
}
function pruneHazards(now) { hazards.list = hazards.list.filter((h) => h.exp > now); }
function saveHazards() {
  if (HAZARD_STORE) return HAZARD_STORE.save(hazards).catch(() => false);
  try { fs.writeFileSync(HAZARD_FILE, JSON.stringify(hazards)); } catch (_) { return Promise.resolve(false); }
  return Promise.resolve(true);
}

/** v3.10.156 (50): OSM note text from a fixed list of reasons (English for the mappers, Georgian in brackets). */
const OSM_NOTE_REASONS = {
  limit: 'The speed limit here seems wrong (გზის ლიმიტი არასწორია)',
  closed: 'This road seems closed or does not exist (გზა დაკეტილია / არ არსებობს)',
  turn: 'A turn here seems not allowed / missing (მოხვევა არასწორია)',
  name: 'The street name or address seems wrong (სახელი / მისამართი არასწორია)'
};
const osmNotes = { day: '', n: 0 };
function buildOsmNote(p) {
  const lat = Number(p.lat), lon = Number(p.lon);
  if (!(lat >= 36 && lat <= 46 && lon >= 26 && lon <= 51) || !OSM_NOTE_REASONS[p.reason]) return null;
  let extra = '';
  if (p.reason === 'limit' && Number(p.shown) > 0 && Number(p.shown) <= 140) extra = ' The app showed ' + Math.round(Number(p.shown)) + ' km/h.';
  if (typeof p.road === 'string' && p.road.trim()) extra += ' Road: ' + p.road.replace(/[^\p{L}\p{N} .,'()\-]/gu, '').slice(0, 60) + '.';
  return { lat, lon, text: OSM_NOTE_REASONS[p.reason] + '.' + extra + ' Reported from a car while driving, please check on the ground or imagery. #apev' };
}

/**
 * v3.10.156 (42): "this charger worked / did not" with a date (not live status: there is no data for that). Signed-in devices only;
 * the owner's reports count as confirmed, a guest's are shown as a guest's. Last 5 per station, 400 stations at most. Upstash
 * <UPSTASH_REDIS_KEY>_chreports under the shared daily write cap; 20 a day per IP. A failed read never becomes an empty map.
 */
const CHREP_STORE = quotaAdapter
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_chreports', timeoutMs: 6000 })
  : null;
const CHREP_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'charger-reports.json');
const CHREP_KEY_RE = /^-?\d{1,3}\.\d{4},-?\d{1,3}\.\d{4}$/;   // the charger key the page uses: "lat,lon" to 4 decimals
let chReports = null, chReportsLoading = null;
const chReportHits = new Map();
function loadChReports() {
  if (chReports) return Promise.resolve(chReports);
  if (!chReportsLoading) {
    chReportsLoading = (async () => {
      let v = null;
      if (CHREP_STORE) v = await CHREP_STORE.load();
      else { try { v = JSON.parse(fs.readFileSync(CHREP_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      chReports = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
      return chReports;
    })().finally(() => { chReportsLoading = null; });
  }
  return chReportsLoading;
}
function saveChReports() {
  if (CHREP_STORE) return CHREP_STORE.save(chReports).catch(() => false);
  try { fs.writeFileSync(CHREP_FILE, JSON.stringify(chReports)); } catch (_) { return Promise.resolve(false); }
  return Promise.resolve(true);
}

/**
 * v3.10.155: home / work synced between the devices of one account (the owner's car, phone and PC; each guest its own), and shown
 * on the paired phone page. Upstash <UPSTASH_REDIS_KEY>_favs under the shared daily write cap; a local file without Upstash.
 */
const FAVS_STORE = quotaAdapter
  ? createUpstashRedisAdapter({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, key: (process.env.UPSTASH_REDIS_KEY || 'routes_usage_quota') + '_favs', timeoutMs: 6000 })
  : null;
const FAVS_FILE = path.join(process.env.DATA_DIR || PUBLIC_DIR, 'favorites.json');
let favs = null, favsLoading = null;
const sessionOwner = new Map();   // pairing code -> account key (set when the signed-in car asks its 6-digit code / syncs)
function loadFavs() {
  if (favs) return Promise.resolve(favs);
  if (!favsLoading) {
    favsLoading = (async () => {
      let v = null;
      if (FAVS_STORE) v = await FAVS_STORE.load();
      else { try { v = JSON.parse(fs.readFileSync(FAVS_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      favs = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
      return favs;
    })().finally(() => { favsLoading = null; });
  }
  return favsLoading;
}
function saveFavs() {
  if (FAVS_STORE) return FAVS_STORE.save(favs).catch(() => false);
  try { fs.writeFileSync(FAVS_FILE, JSON.stringify(favs)); } catch (_) { return Promise.resolve(false); }
  return Promise.resolve(true);
}
/** One place: { text, lat, lng, name } (coordinates optional: a typed address the car has not looked up yet). */
function cleanStars(list) {
  const out = [];
  for (const x of list.slice(0, 10)) {
    if (!x || typeof x !== 'object') continue;
    const lat = Number(x.lat), lng = Number(x.lng);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || x.lat == null || x.lng == null) continue;
    out.push({ title: String(x.title || '').slice(0, 80), subtitle: String(x.subtitle || '').slice(0, 120), lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 });
  }
  return out;
}
function cleanFav(f) {
  if (!f || typeof f !== 'object') return null;
  const text = String(f.text || '').trim().slice(0, 160);
  if (!text) return null;
  const lat = Number(f.lat), lng = Number(f.lng);
  const out = { text };
  if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && f.lat != null && f.lng != null) { out.lat = Math.round(lat * 1e6) / 1e6; out.lng = Math.round(lng * 1e6) / 1e6; }
  if (f.name) out.name = String(f.name).slice(0, 200);
  return out;
}

/**
 * v3.10.155: "where am I, when do I arrive" link for 30 minutes (/eta?t=...). Memory only (no Upstash, no Google): the car posts its
 * remaining time, distance and position every ~20 s; within 300 m of home / work / the trip start it sends no position (privacy
 * zone, decided in the car). Nobody can list the links; a link is 96 random bits.
 */
const ETA_TTL_MS = 30 * 60 * 1000, ETA_MAX = 200;
const etaShares = new Map();   // token -> { owner, name, etaAt, remainM, pos, updated, exp, arrived }
function pruneEta(now) { for (const [k, v] of etaShares) if (v.exp < now) etaShares.delete(k); }
function cleanEtaUpdate(p) {
  const o = {};
  if (p && p.name != null) o.name = String(p.name).slice(0, 80);
  const etaAt = Number(p && p.etaAt), remainM = Number(p && p.remainM);
  if (isFinite(etaAt) && etaAt > 0) o.etaAt = etaAt;
  if (isFinite(remainM) && remainM >= 0) o.remainM = Math.round(remainM);
  const pos = p && p.pos;
  if (p && 'pos' in p) o.pos = pos && Math.abs(Number(pos.lat)) <= 90 && Math.abs(Number(pos.lng)) <= 180 ? { lat: Math.round(pos.lat * 1e5) / 1e5, lng: Math.round(pos.lng * 1e5) / 1e5 } : null;
  if (p && p.arrived) o.arrived = true;
  return o;
}

const PIN_LOGIN_HTML = `<!DOCTYPE html>
<html lang="ka">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Tesla Nav - PIN დაცვა</title>
  <style>
    body {
      margin: 0; background: #0f1115; color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex; align-items: center; justify-content: center; height: 100vh; overflow: hidden;
    }
    .pin-card {
      background: #181b20; border: 1px solid #2a2f38; border-radius: 16px; padding: 28px 24px; width: 320px;
      text-align: center; box-shadow: 0 12px 36px rgba(0,0,0,0.6);
    }
    .pin-logo { font-size: 2.2rem; margin-bottom: 8px; }
    .pin-title { font-size: 1.2rem; font-weight: 700; margin-bottom: 6px; }
    .pin-desc { font-size: 0.85rem; color: #94a3b8; margin-bottom: 20px; }
    .pin-input {
      width: 100%; box-sizing: border-box; background: #0b0c0e; border: 2px solid #334155; border-radius: 10px;
      color: #fff; font-size: 1.6rem; text-align: center; letter-spacing: 8px; padding: 12px; margin-bottom: 16px; outline: none;
    }
    .pin-input:focus { border-color: #e82127; }
    .pin-btn {
      width: 100%; background: #e82127; color: #fff; border: none; border-radius: 10px; padding: 14px;
      font-size: 1rem; font-weight: 600; cursor: pointer; transition: background 0.2s;
    }
    .pin-btn:hover { background: #c5161b; }
    .pin-err { color: #f87171; font-size: 0.85rem; margin-top: 12px; min-height: 18px; }
  </style>
</head>
<body>
  <div class="pin-card">
    <div class="pin-logo">🔒</div>
    <div class="pin-title">Tesla Nav</div>
    <div class="pin-desc">შეიყვანეთ PIN კოდი წვდომისთვის</div>
    <input type="password" id="pin" class="pin-input" maxlength="12" autofocus placeholder="••••">
    <button id="btn" class="pin-btn">შესვლა</button>
    <div id="err" class="pin-err"></div>
  </div>
  <script>
    const pinEl = document.getElementById('pin');
    const errEl = document.getElementById('err');
    const btnEl = document.getElementById('btn');
    async function submitPin() {
      errEl.textContent = '';
      const pin = pinEl.value.trim();
      if (!pin) return;
      btnEl.disabled = true;
      try {
        const res = await fetch('/api/auth/pin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          window.location.reload();
        } else {
          errEl.textContent = data.error || 'არასწორი PIN კოდი';
          pinEl.value = '';
          pinEl.focus();
        }
      } catch (e) {
        errEl.textContent = 'კავშირის შეცდომა';
      } finally {
        btnEl.disabled = false;
      }
    }
    btnEl.addEventListener('click', submitPin);
    pinEl.addEventListener('keypress', (e) => { if (e.key === 'Enter') submitPin(); });
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  // the signed-in devices are read once at start (Upstash): requests that arrive before that wait for it (max ~4 s)
  if (!AUTH.isReady()) { AUTH.ready.then(() => server.emit('request', req, res)); return; }
  let urlObj, pathname;
  try {
    urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = decodeURIComponent(urlObj.pathname); // AUDIT FIX: malformed URI used to crash the server
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('400 Bad Request');
    return;
  }
  // AUDIT FIX: no wildcard CORS (same-origin only); basic hardening headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  // v3.10.72 (audit L5): a CSP that cannot break the app (no script/style limits: Google Maps, MapLibre workers and inline
  // code stay as they are) but blocks plugins, <base> hijacking and framing by other sites
  res.setHeader('Content-Security-Policy', "object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'");
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  // v3.10.153: the full policy in report-only mode, on the HTML pages only (it blocks nothing; see CSP_REPORT_ONLY)
  if (pathname === '/' || pathname === '/index.html' || pathname === '/remote.html' || pathname === '/p' || pathname === '/lite' || pathname === '/lite.html' || pathname === '/eta' || pathname === '/eta.html') res.setHeader('Content-Security-Policy-Report-Only', CSP_REPORT_ONLY);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Health check endpoint (for keep-alive pings / UptimeRobot)
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  // Telemetry: client window.onerror error logging
  if (pathname === '/api/telemetry/error') {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 2048) req.destroy(); });
      req.on('end', () => {
        try {
          const errData = JSON.parse(body);
          const clean = v => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200);
          if (!isRateLimitedTelemetry(clientIp(req))) {
            console.warn('[Telemetry Error]', clean(errData.message), 'at', clean(errData.filename), clean(errData.lineno));
          }
        } catch (_) {}
        res.writeHead(204);
        res.end();
      });
      return;
    }
  }

  // v3.10.155: GET /api/eta?t= - the public "when do I arrive" link (no PIN: the 96-bit token is the key; rate-limited per IP)
  if (pathname === '/api/eta') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (isRateLimitedTelemetry(clientIp(req))) return send(429, { error: 'rate' });
    pruneEta(Date.now());
    const v = etaShares.get(String(urlObj.searchParams.get('t') || ''));
    if (!v) return send(404, { error: 'expired' });
    return send(200, { name: v.name, etaAt: v.etaAt || null, remainM: v.remainM != null ? v.remainM : null, pos: v.pos || null, updated: v.updated, exp: v.exp, arrived: !!v.arrived });
  }

  // v3.10.153: CSP report-only violations from the browser (public: the PIN page reports too). Small bodies, rate-limited per IP,
  // at most 100 different kinds kept in memory; the owner reads them in the devices panel (/api/admin/csp).
  if (pathname === '/api/csp-report') {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      if (!isRateLimitedTelemetry(clientIp(req))) {
        try {
          const j = JSON.parse(body);
          for (const one of (Array.isArray(j) ? j.slice(0, 10) : [j])) { const r = parseCspReport(one); if (r) rememberCspReport(r, Date.now()); }
        } catch (_) {}
      }
      res.writeHead(204);
      res.end();
    });
    return;
  }

  // Authentication: PIN submission
  if (pathname === '/api/auth/pin') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }
    const ip = clientIp(req);
    if (isRateLimited(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ძალიან ბევრი მცდელობა. გთხოვთ სცადოთ 5 წუთში.' }));
      return;
    }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 512) req.destroy(); });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const result = attemptPinAuth(parsed && parsed.pin, req);
        if (result.success) {
          resetFailedAttempts(ip);
          rememberGoodIp(ip);
          const isHttps = req.headers['x-forwarded-proto'] === 'https';
          const cookieHeader = `tesla_auth=${result.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`;
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': cookieHeader
          });
          res.end(JSON.stringify({ success: true }));
        } else {
          recordFailedAttempt(ip);
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: result.error }));
        }
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'არასწორი მოთხოვნა' }));
      }
    });
    return;
  }

  // URL Key Authentication check: ?key=... sets cookie and 302 redirects to strip key from URL/Referer
  if (RAW_PINS.length > 0 && urlObj.searchParams.has('key')) {
    const keyParam = urlObj.searchParams.get('key');
    const keyIp = clientIp(req);
    if (isRateLimited(keyIp)) {
      res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Too many attempts. Try again in 5 minutes.');
      return;
    }
    const result = attemptPinAuth(keyParam, req);
    if (result.success) { resetFailedAttempts(keyIp); rememberGoodIp(keyIp); } else recordFailedAttempt(keyIp);
    if (result.success) {
      const isHttps = req.headers['x-forwarded-proto'] === 'https';
      const cookieHeader = `tesla_auth=${result.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`;
      urlObj.searchParams.delete('key');
      const cleanUrl = (urlObj.pathname + (urlObj.search ? urlObj.search : '')).replace(/^[\/\\]+/, '/'); // no open redirect (//evil.com)
      res.writeHead(302, {
        'Location': cleanUrl || '/',
        'Set-Cookie': cookieHeader
      });
      res.end();
      return;
    } else {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><body style="background:#0f1115;color:#f87171;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="background:#181b20;padding:24px;border-radius:12px;border:1px solid #334155;text-align:center;max-width:360px;"><h2>🔒 წვდომა შეზღუდულია</h2><p style="color:#cbd5e1;">${result.error}</p><a href="/" style="color:#e82127;">მთავარ გვერდზე დაბრუნება</a></div></body></html>`);
      return;
    }
  }

  // Auth Gatekeeper: if ACCESS_PIN is set and route is protected and user is not authenticated
  if (RAW_PINS.length > 0 && !isPublicAuthPath(pathname) && !(SESSION_GATED_PATHS.has(pathname) && hasActiveSession(urlObj)) && !isAuthenticated(req)) {
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Pin-Page': '1', 'Cache-Control': 'no-store' });
      res.end(PIN_LOGIN_HTML);
      return;
    }
    if (pathname.startsWith('/api/')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
  }

  // v3.10.67: opening the app renews the 30-day sign-in (sliding), so a device in daily use never has to type the PIN again
  if (RAW_PINS.length > 0 && (pathname === '/' || pathname === '/index.html')) {
    const tok = parseCookies(req.headers.cookie).tesla_auth;
    if (tok && currentDevice(req)) {
      const isHttps = req.headers['x-forwarded-proto'] === 'https';
      res.setHeader('Set-Cookie', `tesla_auth=${tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`);
    }
  }

  // API Endpoint: /api/admin/* - the owner's devices panel (v3.10.60). MASTER PIN devices only; a guest gets 403 for every call.
  // GET devices -> the list (no PINs, no tokens: short ids only); POST revoke {id} / revoke-others -> the new list.
  if (pathname.startsWith('/api/admin/')) {
    const send = (code, obj, extra) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extra || {})); res.end(JSON.stringify(obj)); };
    const me = RAW_PINS.length ? currentDevice(req) : null;
    if (!me || me.kind !== 'master') return send(403, { error: 'master-only' });
    // v3.10.153: CSP report-only counts and the "📷 კამერა აქ" reports (confirm / delete)
    if (pathname === '/api/admin/diag') {   // v3.10.154: GET the reports, POST {clear:true} empties the list
      if (req.method === 'GET') return loadDiag().then(() => send(200, { list: diagReports.list.slice().reverse() }), () => send(503, { error: 'store-unavailable' }));
      if (req.method !== 'POST') return send(405, { error: 'method' });
      try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
      if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
      return loadDiag().then(() => { diagReports.list = []; return saveDiag(); }).then((ok) => ok === false ? send(503, { error: 'store-unavailable' }) : send(200, { list: [] }), () => send(503, { error: 'store-unavailable' }));
    }
    if (pathname === '/api/admin/csp' && req.method === 'GET') {
      return send(200, { total: cspReportsTotal, list: Array.from(cspReports.values()).sort((a, b) => b.n - a.n).slice(0, 30) });
    }
    if (pathname === '/api/admin/cameras' || pathname === '/api/admin/camera') {
      const camView = () => {
        const osm = (camerasCache && camerasCache.cameras) || [];
        const list = camReports.list.slice().sort((a, b) => (a.ok - b.ok) || (b.last - a.last)).map((r) => Object.assign({}, r, {
          osmNear: osm.some((c) => Math.abs(c.lat - r.lat) < 0.001 && Math.abs(c.lon - r.lon) < 0.0015 && SpeedCameras.distanceM(c.lat, c.lon, r.lat, r.lon) <= 60)
        }));
        return { list, pending: list.filter((r) => !r.ok).length };
      };
      if (pathname === '/api/admin/cameras' && req.method === 'GET') {
        return loadCamReports().then(() => send(200, camView()), () => send(503, { error: 'store-unavailable' }));
      }
      if (req.method !== 'POST' || pathname !== '/api/admin/camera') return send(405, { error: 'method' });
      try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
      let cb = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { cb += c; if (cb.length > 256) req.destroy(); });
      req.on('end', () => {
        let p = {};
        try { p = JSON.parse(cb || '{}'); } catch (_) { return send(400, { error: 'json' }); }
        loadCamReports().then(() => {
          const i = camReports.list.findIndex((r) => r.id === Number(p.id));
          if (i < 0) return send(404, { error: 'unknown' });
          if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
          if (p.action === 'ok') { camReports.list[i].ok = true; camReports.list[i].okAt = Date.now(); }
          else if (p.action === 'del') camReports.list.splice(i, 1);
          else return send(400, { error: 'action' });
          return saveCamReports().then((saved) => saved === false ? send(503, { error: 'store-unavailable' }) : send(200, camView()));
        }, () => send(503, { error: 'store-unavailable' }));
      });
      return;
    }
    const st = AUTH.state;
    const view = (cur) => {
      const masters = Object.keys(st.masters).map((t) => {
        const r = st.masters[t];
        return { id: AuthStore.shortId(t), label: AuthStore.deviceLabel(r.ua), ip: AuthStore.maskIp(r.ip), createdAt: r.createdAt || 0, lastSeen: r.lastSeen || 0, current: t === cur.deviceToken };
      }).sort((a, b) => b.lastSeen - a.lastSeen);
      if (!st.legacyOff) masters.push({ id: 'legacy', label: 'ძველი შესვლები (v3.10.60-მდე, ყველა ერთად)', ip: '', createdAt: 0, lastSeen: 0, current: !!cur.legacy });
      const guests = guestSlots().map((sl) => {
        const g = st.guests[sl.id];
        return { id: 'guest-' + sl.n, n: sl.n, bound: !!g, changedAt: sl.changedAt || 0, label: g ? AuthStore.deviceLabel(g.ua) : '', ip: g ? AuthStore.maskIp(g.ip) : '', boundAt: g ? g.boundAt || 0 : 0, lastSeen: g ? g.lastSeen || 0 : 0 };
      });
      return { masters, guests, guestSource: Array.isArray(st.guestPins) ? 'panel' : 'render', maxGuests: MAX_GUESTS, store: AUTH.storeName, degraded: AUTH.degraded };
    };
    if (pathname === '/api/admin/devices' && req.method === 'GET') return send(200, view(me));
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    if (AUTH.degraded) return send(503, { error: 'store-unavailable' });
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 512) req.destroy(); });
    req.on('end', () => {
      let p = {};
      try { p = JSON.parse(body || '{}'); } catch (_) { return send(400, { error: 'json' }); }
      // signing out the old shared cookies would sign this device out too if it still uses one: give it its own token first
      let cur = me, cookie = null, newPin = null;
      const upgradeMe = () => {
        if (!cur.legacy) return;
        const d = newMasterDevice(req);
        const isHttps = req.headers['x-forwarded-proto'] === 'https';
        cookie = `tesla_auth=${d.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`;
        cur = { kind: 'master', pin: MASTER_PIN, deviceToken: d.deviceToken };
      };
      if (pathname === '/api/admin/revoke') {
        const id = String(p.id || '');
        if (id === 'legacy') { upgradeMe(); st.legacyOff = true; }
        else if (/^guest-\d+$/.test(id)) {
          const sl = guestSlots().find((x) => x.n === parseInt(id.slice(6), 10));
          if (!sl) return send(404, { error: 'unknown' });
          delete st.guests[sl.id];
        } else {
          const t = Object.keys(st.masters).find((k) => AuthStore.shortId(k) === id);
          if (!t) return send(404, { error: 'unknown' });
          if (t === cur.deviceToken) return send(409, { error: 'current-device' });
          delete st.masters[t];
        }
      } else if (pathname === '/api/admin/revoke-others') {
        upgradeMe();
        Object.keys(st.masters).forEach((t) => { if (t !== cur.deviceToken) delete st.masters[t]; });
        st.legacyOff = true;
        st.guests = {};
      } else if (pathname === '/api/admin/guest-pin' || pathname === '/api/admin/guest-add' || pathname === '/api/admin/guest-remove') {
        // v3.10.61: guest PINs managed here. The first change copies the ACCESS_PIN guests into the store (as ids), and from
        // then on the panel's list is used (the guest part of ACCESS_PIN is ignored; the master PIN stays in Render only).
        if (!Array.isArray(st.guestPins)) st.guestPins = guestSlots().map((x) => ({ n: x.n, id: x.id }));
        const list = st.guestPins;
        const slotN = parseInt(String(p.id || '').slice(6), 10);
        if (pathname === '/api/admin/guest-remove') {
          const i = list.findIndex((x) => x.n === slotN);
          if (i < 0) return send(404, { error: 'unknown' });
          delete st.guests[list[i].id];
          list.splice(i, 1);
        } else {
          const pin = p.generate ? newGuestPin() : String(p.pin || '').trim();
          const bad = guestPinProblem(pin, pathname === '/api/admin/guest-pin' ? slotN : 0);
          if (bad) return send(400, { error: bad });
          let sl;
          if (pathname === '/api/admin/guest-add') {
            if (list.length >= MAX_GUESTS) return send(400, { error: 'too-many' });
            sl = { n: list.reduce((m, x) => Math.max(m, x.n), 0) + 1 };
            list.push(sl);
          } else {
            sl = list.find((x) => x.n === slotN);
            if (!sl) return send(404, { error: 'unknown' });
            delete st.guests[sl.id];   // the old PIN's device is signed out
          }
          sl.id = guestIdOf(pin);
          sl.changedAt = Date.now();
          if (p.generate) newPin = pin;   // shown once to the owner, never stored
        }
      } else return send(404, { error: 'unknown' });
      AUTH.flush().then(() => send(200, Object.assign(view(cur), newPin ? { newPin } : {}), cookie ? { 'Set-Cookie': cookie } : null));
    });
    return;
  }

  // (v3.10.70, audit L1: the server-side Google Routes proxy /api/route was removed; since v3.10.42 the page calls Routes
  // itself after a permit from /api/route-permit, and GOOGLE_ROUTES_KEY is no longer used.)

  // API Endpoint: /api/google-permit?sku=routes|mapload|autocomplete|details|nearby - one paid Google call from the page = one permit.
  // (/api/route-permit = sku routes, kept for older pages.) The page calls Google itself (Routes answers 503 "Deadline expired" from
  // Render), the caps stay here. Behind the PIN gate. 200 {ok,sku,day,month,dayCap,monthCap,warn,resetsOn} | 429 {error:'cap',...}.
  if (pathname === '/api/google-permit' || pathname === '/api/route-permit') {
    res.setHeader('Cache-Control', 'no-store');
    const sendJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    const permitParams = new URL(req.url, 'http://x').searchParams;
    const sku = pathname === '/api/route-permit' ? 'routes' : permitParams.get('sku');
    const quota = Object.prototype.hasOwnProperty.call(GOOGLE_QUOTAS, sku) ? GOOGLE_QUOTAS[sku] : null;
    if (!quota) return sendJson(400, { error: 'bad-sku' });
    if (RAW_PINS.length > 0 && !isAuthenticated(req) && !PHONE_SKUS.has(sku)) return sendJson(401, { error: 'pin' });
    const gate = quota.tryConsume(permitParams.get('reason') || '');   // v3.10.151: why (start/reroute/check/reload/plan), per day
    const snap = quota.snapshot();
    const resets = quotaResetDates(Date.now());
    if (!gate.ok && gate.reason === 'store') {
      console.warn('[google-cap] ' + sku + ' refused: the counter store is not readable/writable (' + (quota.status().lastError || 'not read yet') + ')');
      return sendJson(503, { error: 'store', sku });
    }
    if (!gate.ok) {
      console.warn('[google-cap] ' + sku + ' ' + gate.reason + ' cap reached (' + (gate.reason === 'day' ? snap.dayCap : snap.monthCap) + ')');
      return sendJson(429, { error: 'cap', sku, reason: gate.reason, day: snap.day, month: snap.month, dayCap: snap.dayCap, monthCap: snap.monthCap, resetsOn: gate.reason === 'day' ? resets.day : resets.month });
    }
    return sendJson(200, { ok: true, sku, day: gate.day, month: gate.month, dayCap: snap.dayCap, monthCap: snap.monthCap, warn: gate.month >= 0.8 * snap.monthCap, resetsOn: resets.month });
  }

  // API Endpoint: /api/google-usage - this month's counts against our caps and Google's free caps (behind the PIN gate).
  if (pathname === '/api/google-usage') {
    const out = {};
    for (const sku of Object.keys(GOOGLE_QUOTAS)) out[sku] = Object.assign(GOOGLE_QUOTAS[sku].snapshot(), { googleFreeMonthly: GOOGLE_FREE_MONTHLY[sku] });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    const storage = { upstashUrlSet: !!process.env.UPSTASH_REDIS_REST_URL, upstashTokenSet: !!process.env.UPSTASH_REDIS_REST_TOKEN };
    for (const sku of Object.keys(GOOGLE_QUOTAS)) storage[sku] = GOOGLE_QUOTAS[sku].status();
    res.end(JSON.stringify({ resets: quotaResetDates(Date.now()), usage: out, storage }));
    return;
  }

  // API Endpoint: /api/gmaps-config - hands the (referrer-restricted) Google Maps browser key to the signed-in page.
  // Behind the PIN gate above (not a public path). The key is never logged. Without GOOGLE_MAPS_KEY the Google mode stays off.
  if (pathname === '/api/gmaps-config') {
    const key = (process.env.GOOGLE_MAPS_KEY || '').trim();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    // GOOGLE_MAP_ID (optional): a vector Map ID from Google Cloud for the heading-up test map; without it the page uses DEMO_MAP_ID
    const mapId = (process.env.GOOGLE_MAP_ID || '').trim();
    // v3.10.130 GOOGLE_MAP_ID_CLEAN (optional): a second Map ID whose Cloud style hides the places (shops, cafes); the 📍 button
    // on the Google panel switches between the two (a Map ID map ignores runtime styles, so this is the only way to hide them)
    const mapIdClean = (process.env.GOOGLE_MAP_ID_CLEAN || '').trim();
    res.end(JSON.stringify(key ? { enabled: true, key, mapId, mapIdClean } : { enabled: false }));
    return;
  }

  // API Endpoint: /api/tiles-config (v3.10.90) - the CARTO Basemaps key (free, non-commercial; env CARTO_BASEMAPS_KEY) for the
  // label-free picture map behind ?labels=upright. It is a browser key (it ends up in every tile URL), kept out of the public repo.
  if (pathname === '/api/tiles-config') {
    const cartoKey = (process.env.CARTO_BASEMAPS_KEY || '').trim();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ cartoKey: /^[A-Za-z0-9_-]{8,200}$/.test(cartoKey) ? cartoKey : '' }));
    return;
  }

  // API Endpoint: /api/info (Network info and IP)
  if (pathname === '/api/info') {
    const hostHeader = String(req.headers.host || '');
    const lanHost = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostHeader);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    // expose internal IPs only when accessed over a private network
    res.end(JSON.stringify(lanHost
      ? { port: PORT, localIps: getLocalIpAddresses(), host: hostHeader }
      : { host: hostHeader }));
    return;
  }

  // API Endpoint: /api/chargers/live (Live 600+ EV stations across Georgia from dachar.ge aggregator)
  if (pathname === '/api/chargers/live') {
    getLiveGeorgiaChargers().then(stations => {
      const payload = JSON.stringify({
        source: 'dachar.ge (Live Georgia EV Network)',
        count: stations.length,
        timestamp: lastChargersFetch,
        stations: stations
      });

      const acceptEncoding = req.headers['accept-encoding'] || '';
      if (/\bgzip\b/.test(acceptEncoding)) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Cache-Control': 'public, max-age=600'
        });
        zlib.gzip(Buffer.from(payload), (err, zipped) => {
          if (err) {
            res.end(payload);
          } else {
            res.end(zipped);
          }
        });
      } else {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=600'
        });
        res.end(payload);
      }
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message, stations: [] }));
    });
    return;
  }

  // API Endpoint: /api/chargers/sync (Manual/Force trigger EV Chargers synchronization)
  if (pathname === '/api/chargers/sync') {
    if (!isLocal(req)) { res.writeHead(403); res.end('Forbidden'); return; } // AUDIT FIX: local only
    getLiveGeorgiaChargers(true).then(stations => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: true,
        count: stations.length,
        timestamp: lastChargersFetch,
        message: `Synced ${stations.length} stations across Georgia`
      }));
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    });
    return;
  }

  // API Endpoint: /api/search (Server-side geocoding proxy with 24h cache & 1s rate-limiting)
  if (pathname === '/api/search') {
    const q = (urlObj.searchParams.get('q') || '').trim().slice(0, 200);
    if (!q) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([]));
      return;
    }
    if (searchRateLimited(clientIp(req))) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60' });
      res.end(JSON.stringify([]));
      return;
    }
    const bLat = parseFloat(urlObj.searchParams.get('lat')), bLon = parseFloat(urlObj.searchParams.get('lon'));
    const bias = (Math.abs(bLat) <= 90 && Math.abs(bLon) <= 180) ? { lat: bLat, lon: bLon } : null;
    searchNominatimProxy(q, bias).then(results => {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(JSON.stringify(results));
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([]));
    });
    return;
  }

  // API Endpoint: /api/reverse?lat=&lon= (v3.10.116) - a place name for the weather along the route, behind the PIN gate
  if (pathname === '/api/reverse') {
    const lat = parseFloat(urlObj.searchParams.get('lat')), lon = parseFloat(urlObj.searchParams.get('lon'));
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, max-age=86400' }); res.end(JSON.stringify(obj)); };
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return send(400, { name: '' });
    if (searchRateLimited(clientIp(req))) return send(429, { name: '' });
    reverseNominatimProxy(lat, lon).then((name) => send(200, { name }));
    return;
  }

  // API Endpoint: /api/suggest?q=&lat=&lon= - Photon typeahead (behind the PIN gate like /api/search); [] on any problem.
  // API Endpoint: /api/overpass?data=<tile query> (v3.10.69) - cached speed-limit / traffic-light tiles, behind the PIN gate
  if (pathname === '/api/overpass') {
    const q = urlObj.searchParams.get('data') || '';
    const key = overpassTileKey(q);
    if (!key) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'query not allowed' })); return; }
    overpassTile(q, key).then((body) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, max-age=86400' });
      res.end(body);
    }, (e) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'overpass unavailable', detail: String(e && e.message).slice(0, 80) }));
    });
    return;
  }

  // API Endpoint: /api/cameras (fixed speed cameras, OSM data cached 24 h; behind the PIN gate)
  if (pathname === '/api/cameras') {
    // v3.10.153: + the owner's confirmed "📷 კამერა აქ" reports (ids "u<n>"); a failed report read leaves only the OSM list
    Promise.all([getSpeedCameras(), loadCamReports().catch(() => null)]).then(([c]) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, max-age=3600' });
      res.end(JSON.stringify({ updated: c.t, cameras: c.cameras.concat(confirmedCameras()) }));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ updated: 0, cameras: [] }));
    });
    return;
  }

  // API Endpoint: POST /api/camera-report {lat, lon, dir, spd, acc} - the car's "📷 კამერა აქ" button (v3.10.153). Behind the PIN
  // gate (any signed-in device); the report waits for the owner's OK in the devices panel. 40 a day per IP, 300 kept in all.
  if (pathname === '/api/camera-report') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 512) req.destroy(); });
    req.on('end', () => {
      let c = null;
      try { c = cleanCamReport(JSON.parse(body || '{}')); } catch (_) {}
      if (!c) return send(400, { error: 'position' });
      const ip = clientIp(req), day = new Date().toISOString().slice(0, 10);
      const h = camReportHits.get(ip);
      if (h && h.day === day && h.n >= CAMREP_PER_DAY) return send(429, { error: 'too-many' });
      loadCamReports().then(() => {
        const now = Date.now();
        if (camReports.list.length >= CAMREP_MAX && !camReports.list.some((r) => SpeedCameras.distanceM(r.lat, r.lon, c.lat, c.lon) <= CAMREP_SAME_M)) return send(429, { error: 'full' });
        if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
        const me = RAW_PINS.length ? currentDevice(req) : null;
        const { report, merged } = addCamReport(c, me ? me.kind : 'master', now);
        if (camReportHits.size > 2000) camReportHits.clear();
        camReportHits.set(ip, { day, n: (h && h.day === day ? h.n : 0) + 1 });
        return saveCamReports().then((saved) => {
          if (saved !== false) return send(200, { ok: true, id: report.id, n: report.n, merged });
          if (merged) report.n--; else camReports.list.splice(camReports.list.indexOf(report), 1);   // not saved: not kept (the car retries)
          send(503, { error: 'store-unavailable' });
        });
      }, () => send(503, { error: 'store-unavailable' }));
    });
    return;
  }

  // API Endpoint: POST /api/diag {text} - the car's one-tap diagnostics (v3.10.154). Behind the PIN gate; read in the devices panel.
  if (pathname === '/api/diag') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    const ip = clientIp(req), hour = Math.floor(Date.now() / 3600000);
    const h = diagHits.get(ip);
    if (h && h.hour === hour && h.n >= DIAG_PER_HOUR) return send(429, { error: 'too-many' });
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > DIAG_MAX_TEXT * 2 + 512) req.destroy(); });
    req.on('end', () => {
      let p = null;
      try { p = JSON.parse(body || '{}'); } catch (_) {}
      const text = cleanDiagText(p && p.text);
      if (!text.trim()) return send(400, { error: 'empty' });
      if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
      loadDiag().then(() => {
        const me = RAW_PINS.length ? currentDevice(req) : null;
        const ua = String(req.headers['user-agent'] || '');
        const rep = { id: ++diagReports.seq, t: Date.now(), device: AuthStore.deviceLabel(ua) + (me && me.kind === 'guest' ? ' (სტუმარი)' : ''), version: String((p && p.version) || '').slice(0, 20), text };
        diagReports.list.push(rep);
        while (diagReports.list.length > DIAG_KEEP) diagReports.list.shift();
        if (diagHits.size > 2000) diagHits.clear();
        diagHits.set(ip, { hour, n: (h && h.hour === hour ? h.n : 0) + 1 });
        return saveDiag().then((ok) => ok === false ? send(503, { error: 'store-unavailable' }) : send(200, { ok: true, id: rep.id }));
      }, () => send(503, { error: 'store-unavailable' }));
    });
    return;
  }

  // API Endpoint: POST /api/pair-code {code} (v3.10.154) - the car's pairing window asks a 6-digit short code for its pairing code.
  // Behind the PIN gate (only a signed-in car can make one). The same code gets the same short code while it is valid.
  if (pathname === '/api/pair-code') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 256) req.destroy(); });
    req.on('end', () => {
      let p = null;
      try { p = JSON.parse(body || '{}'); } catch (_) {}
      const code = String((p && p.code) || '').toUpperCase().trim();
      if (!CODE_RE.test(code)) return send(400, { error: 'bad-code' });
      const r = issuePairCode(code, Date.now());
      const ak = accountKey(req);   // v3.10.155: the paired phone may show this account's home / work
      if (ak) { if (sessionOwner.size > 2000) sessionOwner.clear(); sessionOwner.set(code, ak); }
      if (!r) return send(503, { error: 'full' });
      send(200, r);
    });
    return;
  }

  // ---- v3.10.155: hazards, favorites, ETA share (behind the PIN gate) ----
  if (pathname === '/api/hazards' || pathname === '/api/hazard' || pathname === '/api/hazard-gone') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (pathname === '/api/hazards') {
      return loadHazards().then(() => { pruneHazards(Date.now()); send(200, { list: hazards.list }); }, () => send(200, { list: [], degraded: true }));
    }
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 512) req.destroy(); });
    req.on('end', () => {
      let p = null;
      try { p = JSON.parse(body || '{}'); } catch (_) {}
      if (!p) return send(400, { error: 'json' });
      const ip = clientIp(req), day = new Date().toISOString().slice(0, 10);   // 40 reports a day per IP, like camera reports
      if (hazardHits.size > 5000) hazardHits.clear();
      const hh = hazardHits.get(ip);
      if (hh && hh.day === day && hh.n >= 40) return send(429, { error: 'too-many' });
      if (!hh || hh.day !== day) hazardHits.set(ip, { day, n: 1 }); else hh.n++;
      loadHazards().then(() => {
        const now = Date.now();
        pruneHazards(now);
        if (pathname === '/api/hazard-gone') {
          const i = hazards.list.findIndex((h) => h.id === Number(p.id));
          if (i < 0) return send(404, { error: 'unknown' });
          if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
          hazards.list.splice(i, 1);
          return saveHazards().then((ok) => ok === false ? send(503, { error: 'store-unavailable' }) : send(200, { list: hazards.list }));
        }
        const type = String(p.type || '');
        const lat = Number(p.lat), lon = Number(p.lon), dir = Number(p.dir);
        if (!HAZARD_TTL_MIN[type] || !(lat >= 36 && lat <= 46 && lon >= 26 && lon <= 51)) return send(400, { error: 'bad' });
        const same = hazards.list.find((h) => h.type === type && SpeedCameras.distanceM(h.lat, h.lon, lat, lon) <= HAZARD_SAME_M);
        if (!same && hazards.list.length >= HAZARD_MAX) return send(429, { error: 'full' });
        if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
        const exp = now + HAZARD_TTL_MIN[type] * 60000;
        let h;
        if (same) { same.exp = exp; same.n = (same.n || 1) + 1; same.t = now; h = same; }
        else {
          h = { id: ++hazards.seq, type, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, dir: isFinite(dir) && p.dir != null ? Math.round(((dir % 360) + 360) % 360) : null, t: now, exp, n: 1 };
          hazards.list.push(h);
        }
        return saveHazards().then((ok) => ok === false ? send(503, { error: 'store-unavailable' }) : send(200, { ok: true, hazard: h, list: hazards.list }));
      }, () => send(503, { error: 'store-unavailable' }));
    });
    return;
  }

  // v3.10.156 (50): POST /api/osm-note { lat, lon, reason, extra } -> a public OpenStreetMap note (anonymous, as OSM allows), so mappers
  // fix the map at the source. The owner's PIN only, 5 a day; the text is built here from a fixed list (no free text from the page).
  if (pathname === '/api/osm-note') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    if (RAW_PINS.length && accountKey(req) !== 'master') return send(403, { error: 'owner-only' });
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 512) req.destroy(); });
    req.on('end', () => {
      let p = null;
      try { p = JSON.parse(body || '{}'); } catch (_) {}
      const note = p && buildOsmNote(p);
      if (!note) return send(400, { error: 'bad' });
      const day = new Date().toISOString().slice(0, 10);
      if (osmNotes.day !== day) { osmNotes.day = day; osmNotes.n = 0; }
      if (osmNotes.n >= 5) return send(429, { error: 'daily-cap' });
      osmNotes.n++;
      const form = 'lat=' + note.lat.toFixed(6) + '&lon=' + note.lon.toFixed(6) + '&text=' + encodeURIComponent(note.text);
      const r2 = https.request({ host: 'api.openstreetmap.org', path: '/api/0.6/notes.json', method: 'POST', timeout: 10000,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form), 'User-Agent': 'TeslaNav/3.10 (+https://apev.onrender.com; automotive navigation client)' } }, (rs) => {
        let d = ''; rs.setEncoding('utf8'); rs.on('data', (c) => { if (d.length < 20000) d += c; });
        rs.on('end', () => {
          let id = null; try { id = JSON.parse(d).properties.id; } catch (_) {}
          if (rs.statusCode >= 200 && rs.statusCode < 300) send(200, { ok: true, id, url: id ? 'https://www.openstreetmap.org/note/' + id : null });
          else send(502, { error: 'osm-' + rs.statusCode });
        });
      });
      r2.on('error', () => send(502, { error: 'osm-unreachable' }));
      r2.on('timeout', () => { r2.destroy(); });
      r2.end(form);
    });
    return;
  }

  // v3.10.157 (83): GET /api/charger-amenities -> { t, map: { "lat4,lng4": "cws" } } (☕ cafe/restaurant, WC, 🛒 shop within 200 m
  // of each DC charger). One Overpass query a day for all of them, made by the server; the car never asks Overpass for this.
  if (pathname === '/api/charger-amenities') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, max-age=3600' }); res.end(JSON.stringify(obj)); };
    if (Date.now() - amenCache.t > AMEN_TTL_MS && Date.now() > amenNextTry) refreshAmenities().catch(() => {});
    return send(200, amenCache);
  }

  // v3.10.156 (42): GET /api/charger-reports -> { key: [{ t, ok, guest? }] }; POST /api/charger-report { key, ok }
  if (pathname === '/api/charger-reports' || pathname === '/api/charger-report') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (pathname === '/api/charger-reports') return loadChReports().then(() => send(200, chReports), () => send(200, {}));
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 256) req.destroy(); });
    req.on('end', () => {
      let p = null;
      try { p = JSON.parse(body || '{}'); } catch (_) {}
      const key = p && String(p.key || '');
      if (!p || !CHREP_KEY_RE.test(key) || typeof p.ok !== 'boolean') return send(400, { error: 'bad' });
      const ip = clientIp(req), day = new Date().toISOString().slice(0, 10);
      if (chReportHits.size > 5000) chReportHits.clear();
      const hh = chReportHits.get(ip);
      if (hh && hh.day === day && hh.n >= 20) return send(429, { error: 'too-many' });
      if (!hh || hh.day !== day) chReportHits.set(ip, { day, n: 1 }); else hh.n++;
      loadChReports().then(() => {
        if (!chReports[key] && Object.keys(chReports).length >= 400) return send(429, { error: 'full' });
        if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
        const guest = accountKey(req) !== 'master' && accountKey(req) !== 'open';
        const list = (chReports[key] || []).concat([guest ? { t: Date.now(), ok: p.ok, guest: true } : { t: Date.now(), ok: p.ok }]).slice(-5);
        chReports[key] = list;
        return saveChReports().then((ok) => ok === false ? send(503, { error: 'store-unavailable' }) : send(200, { key, list }));
      }, () => send(503, { error: 'store-unavailable' }));
    });
    return;
  }

  if (pathname === '/api/favorites') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    const key = accountKey(req);
    if (!key) return send(401, { error: 'Unauthorized' });
    if (req.method === 'GET') return loadFavs().then(() => send(200, favs[key] || { t: 0 }), () => send(503, { error: 'store-unavailable' }));
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 6144) req.destroy(); });   // v3.10.157: room for 10 stars
    req.on('end', () => {
      let p = null;
      try { p = JSON.parse(body || '{}'); } catch (_) {}
      if (!p) return send(400, { error: 'json' });
      if (p.code && CODE_RE.test(String(p.code).toUpperCase())) {   // a code bound to one account is not taken over by another (the owner may)
        const cu = String(p.code).toUpperCase(), had = sessionOwner.get(cu);
        if (!had || had === key || key === 'master') { if (sessionOwner.size > 2000) sessionOwner.clear(); sessionOwner.set(cu, key); }
      }
      if (p.registerOnly) return send(200, { ok: true });
      loadFavs().then(() => {
        const cur = favs[key] || { t: 0 };
        // the server's clock stamps every version (device clocks differ). base = the version the device last synced (0 = never):
        // a device that never synced does not overwrite what another device saved; a local edit after a sync does.
        const base = Number(p.base) || 0;
        if (!base && cur.t) return send(200, Object.assign({ accepted: false }, cur));
        // v3.10.157 (75): + up to 10 starred places; a device without stars in its request (an old page) keeps the saved ones
        const rec = { home: cleanFav(p.home), work: cleanFav(p.work), stars: Array.isArray(p.stars) ? cleanStars(p.stars) : (cur.stars || []), t: Math.max(Date.now(), (cur.t || 0) + 1) };
        if (JSON.stringify([rec.home, rec.work, rec.stars]) === JSON.stringify([cur.home || null, cur.work || null, cur.stars || []])) return send(200, Object.assign({ accepted: true }, cur));
        if (!extraWriteAllowed()) return send(429, { error: 'daily-cap' });
        favs[key] = rec;
        return saveFavs().then((ok) => ok === false ? send(503, { error: 'store-unavailable' }) : send(200, Object.assign({ accepted: true }, rec)));
      }, () => send(503, { error: 'store-unavailable' }));
    });
    return;
  }

  if (pathname === '/api/eta-share') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { error: 'method' });
    try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: 'origin' }); } catch (_) { return send(403, { error: 'origin' }); }
    const owner = accountKey(req);
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 1024) req.destroy(); });
    req.on('end', () => {
      let p = null;
      try { p = JSON.parse(body || '{}'); } catch (_) {}
      if (!p) return send(400, { error: 'json' });
      const now = Date.now();
      pruneEta(now);
      const tok = String(p.token || '');
      const cur = tok ? etaShares.get(tok) : null;
      if (tok && (!cur || cur.owner !== owner)) return send(404, { error: 'unknown' });
      if (p.stop) { if (cur) etaShares.delete(tok); return send(200, { ok: true }); }
      if (cur) { Object.assign(cur, cleanEtaUpdate(p), { updated: now }); return send(200, { token: tok, exp: cur.exp }); }
      if (etaShares.size >= ETA_MAX) return send(503, { error: 'full' });
      const token = crypto.randomBytes(12).toString('hex');
      etaShares.set(token, Object.assign({ owner, name: 'დანიშნულება', updated: now, exp: now + ETA_TTL_MS }, cleanEtaUpdate(p)));
      send(200, { token, exp: now + ETA_TTL_MS, url: '/eta?t=' + token });
    });
    return;
  }

  // API Endpoint: /api/maps-link?url=&lat=&lon= - a shared Google Maps link -> { name, lat, lng } (behind the PIN gate)
  if (pathname === '/api/maps-link') {
    const link = (urlObj.searchParams.get('url') || '').trim().slice(0, 1000);
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (suggestRateLimited(clientIp(req))) return send(429, { error: 'rate_limited' });
    const bLat = parseFloat(urlObj.searchParams.get('lat')), bLon = parseFloat(urlObj.searchParams.get('lon'));
    const bias = (Math.abs(bLat) <= 90 && Math.abs(bLon) <= 180) ? { lat: bLat, lon: bLon } : null;
    resolveMapsLink(link, bias).then((d) => send(d.error && d.error !== 'not_found' ? 400 : 200, d)).catch(() => send(500, { error: 'failed' }));
    return;
  }

  if (pathname === '/api/suggest') {
    const q = (urlObj.searchParams.get('q') || '').trim().slice(0, 200);
    const sendRows = (code, rows) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(rows)); };
    if (q.length < 3) return sendRows(200, []);
    if (suggestRateLimited(clientIp(req))) return sendRows(429, []);
    const bLat = parseFloat(urlObj.searchParams.get('lat')), bLon = parseFloat(urlObj.searchParams.get('lon'));
    const bias = (Math.abs(bLat) <= 90 && Math.abs(bLon) <= 180) ? { lat: bLat, lon: bLon } : null;
    photonSuggest(q, bias).then((rows) => sendRows(200, rows));
    return;
  }

  // API Endpoint: /api/session/listen (SSE endpoint for Tesla car screen)
  if (pathname === '/api/session/listen') {
    // v3.10.158 (audit #1): only a signed-in car may open a listening session. A listening code opens the PIN gate for the
    // phone (search, maps link, Google key + search permits), so a stranger with a self-made code could read the Google key.
    if (RAW_PINS.length > 0 && !isAuthenticated(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const code = (urlObj.searchParams.get('code') || '').toUpperCase().trim();
    if (!CODE_RE.test(code)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid or missing session code' }));
      return;
    }

    if (sseTotal >= MAX_SSE_TOTAL || (sessions.get(code) && sessions.get(code).size >= MAX_SSE_PER_CODE)) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(JSON.stringify({ error: 'Too many open connections' }));
      return;
    }
    sseTotal++;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });

    if (!sessions.has(code)) {
      sessions.set(code, new Set());
    }
    const clientSet = sessions.get(code);
    clientSet.add(res);
    // v3.10.159 (audit #5): a signed-in car's code is known to the server (a plan may be written for it, also after the car left)
    { const ak = accountKey(req); if (ak && !sessionOwner.has(code)) { if (sessionOwner.size > 2000) sessionOwner.clear(); sessionOwner.set(code, ak); } }

    sendSSE(res, 'init', { status: 'listening', code: code });

    // Keep-alive heartbeat every 15 seconds
    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseTotal = Math.max(0, sseTotal - 1);
      clientSet.delete(res);
      if (clientSet.size === 0) {
        sessions.delete(code);
      }
    });
    return;
  }

  // API Endpoint: /api/session/plan?code= (v3.10.117) - GET the waiting plan, POST {code, data} a new one (phone), DELETE when
  // the car has used it. Public like the other /api/session/* paths: the 64-bit pairing code is the key.
  if (pathname === '/api/session/plan') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    const now = Date.now();
    // v3.10.159 (audit #5): this path is public (the phone has no PIN), so a write needs a code a signed-in car has used
    // (or that already has a plan), stays under the shared Upstash daily write cap, and DELETE is rate limited too.
    // Before, anyone could write 43k times a day with made-up codes and fill all 1000 plan slots.
    const knownCode = (c) => sessionOwner.has(c) || (sessions.has(c) && sessions.get(c).size > 0) || !!(tripPlans && tripPlans[c]);
    if (req.method === 'POST' || req.method === 'DELETE') {
      if (searchRateLimited(clientIp(req))) return send(429, { error: 'rate' });
    }
    if (req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; if (body.length > MAX_BODY) req.destroy(); });
      req.on('end', async () => {
        let p = null;
        try { p = JSON.parse(body || '{}'); } catch (_) {}
        const code = String((p && p.code) || '').toUpperCase().trim();
        const plan = cleanPlan(p && p.data, now);
        if (!CODE_RE.test(code) || !plan) return send(400, { error: 'bad-plan' });
        await loadPlans();
        prunePlans(now);
        if (!knownCode(code)) return send(403, { error: 'unknown-code' });
        if (!extraWriteAllowed()) return send(503, { error: 'write-cap' });
        if (!tripPlans[code] && Object.keys(tripPlans).length >= MAX_PLANS) return send(503, { error: 'full' });
        tripPlans[code] = plan;
        await savePlans();
        send(200, { success: true, plan });
      });
      return;
    }
    const code = (urlObj.searchParams.get('code') || '').toUpperCase().trim();
    if (!CODE_RE.test(code)) return send(400, { error: 'bad-code' });
    loadPlans().then(async () => {
      prunePlans(now);
      if (req.method === 'DELETE') {
        if (!tripPlans[code]) return send(200, { success: true });   // nothing to delete: no store write
        if (!extraWriteAllowed()) return send(503, { error: 'write-cap' });
        delete tripPlans[code]; await savePlans(); return send(200, { success: true });
      }
      send(200, { plan: tripPlans[code] || null });
    });
    return;
  }

  // API Endpoint: GET /api/session/pair?short=NNNNNN (v3.10.154, public like the other session paths) - the phone typed the 6 digits
  // the car shows (apev.onrender.com/p) instead of scanning the QR: answers the pairing code. 10 tries per 10 min per IP, 300 in all,
  // so guessing one of the few live 6-digit codes (15 min each) is out of reach.
  if (pathname === '/api/session/pair') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (pairTriesLimited(clientIp(req))) return send(429, { error: 'rate' });
    const short = String(urlObj.searchParams.get('short') || '').replace(/\D/g, '');
    const hit = /^\d{6}$/.test(short) ? pairCodes.get(short) : null;
    if (!hit || hit.exp < Date.now()) return send(404, { error: 'unknown' });
    return send(200, { code: hit.code });
  }

  // v3.10.155: GET /api/session/favorites?code= - the paired phone shows the car account's home / work (only while that car listens)
  if (pathname === '/api/session/favorites') {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    const code = (urlObj.searchParams.get('code') || '').toUpperCase().trim();
    const key = CODE_RE.test(code) && sessions.has(code) ? sessionOwner.get(code) : null;
    if (!key) return send(200, { home: false, work: false });
    // only whether home / work exist, never the address or coordinates: the code holder (any phone that once scanned the QR) must
    // not learn where the owner lives; the phone sends { fav: 'home' } and the car resolves its own saved place
    return loadFavs().then(() => { const f = favs[key] || {}; send(200, { home: !!f.home, work: !!f.work }); }, () => send(200, { home: false, work: false }));
  }

  // API Endpoint: /api/session/status (Check if a car screen is listening)
  if (pathname === '/api/session/status') {
    const code = (urlObj.searchParams.get('code') || '').toUpperCase().trim();
    const hasListeners = CODE_RE.test(code) && sessions.has(code) && sessions.get(code).size > 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: code, active: hasListeners }));
    return;
  }

  // API Endpoint: /api/session/send (Phone sends destination or GPS to car screen)
  if (pathname === '/api/session/send' && req.method === 'POST') {
    let bodyStr = '';
    let tooBig = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      bodyStr += chunk;
      if (bodyStr.length > MAX_BODY && !tooBig) {
        tooBig = true;
        res.writeHead(413);
        res.end();
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      try {
        const payload = JSON.parse(bodyStr || '{}');
        const code = (payload.code || '').toUpperCase().trim();
        const type = payload.type; // 'destination', 'gps'
        const data = payload.data;

        if (!CODE_RE.test(code) || !ALLOWED_EVENT_TYPES.has(type) || typeof data !== 'object' || data === null) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid payload: valid code, allowed type, and data object required' }));
          return;
        }

        // coordinates must be sane for gps / destination events
        if ((type === 'gps' || type === 'destination') &&
            !(Math.abs(Number(data.lat)) <= 90 && Math.abs(Number(data.lng)) <= 180)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid coordinates' }));
          return;
        }

        const listeners = sessions.get(code);
        if (!listeners || listeners.size === 0) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Car screen is not connected or session expired' }));
          return;
        }

        for (const clientRes of listeners) {
          sendSSE(clientRes, type, data);
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, receivers: listeners.size }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Malformed JSON payload' }));
      }
    });
    return;
  }

  // Static File Serving (with Native Gzip Compression & HTTP Caching)
  let reqPath = pathname;
  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
  if (reqPath === '/p') reqPath = '/remote.html';      // v3.10.154: the short address the pairing window shows for the 6-digit code
  if (reqPath === '/lite') reqPath = '/lite.html';     // v3.10.154: the spare light page
  if (reqPath === '/eta') reqPath = '/eta.html';       // v3.10.155: the 30-minute arrival link

  // AUDIT FIX: whitelist by bare file name or audio pack file; any directory traversal is rejected
  const name = reqPath.slice(1);
  const isAudioFile = name.startsWith('audio/') && /^[a-z0-9_\-\.\/]+$/i.test(name) && !name.includes('..');
  if (!STATIC_WHITELIST.has(name) && !isAudioFile) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const filePath = path.join(PUBLIC_DIR, name);
  const ext = path.extname(filePath).toLowerCase();

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const acceptEncoding = req.headers['accept-encoding'] || '';
    const canGzip = /\bgzip\b/.test(acceptEncoding) && (
      ext === '.html' || ext === '.css' || ext === '.js' || ext === '.json' || ext === '.svg'
    );

    // Caching headers: no-cache for app code (HTML, JS, CSS) to ensure instant Tesla updates
    const isCode = ext === '.html' || ext === '.js' || ext === '.css';
    const cacheControl = isCode
      ? 'no-cache, no-store, must-revalidate, max-age=0'
      : 'public, max-age=86400, stale-while-revalidate=3600';

    const headers = {
      'Content-Type': contentType,
      'Cache-Control': cacheControl
    };

    if (name === 'sw.js') {
      headers['Service-Worker-Allowed'] = '/';
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    }

    if (canGzip) {
      headers['Content-Encoding'] = 'gzip';
      res.writeHead(200, headers);
      const rawStream = fs.createReadStream(filePath);
      const gzip = zlib.createGzip({ level: 6 });
      rawStream.pipe(gzip).pipe(res);
    } else {
      headers['Content-Length'] = stats.size;
      res.writeHead(200, headers);
      const rawStream = fs.createReadStream(filePath);
      rawStream.pipe(res);
    }
  });
});

const HOST = process.env.HOST || '0.0.0.0'; // set HOST=127.0.0.1 to keep it private
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    if (RAW_PINS.length === 0) console.warn('[Security] ACCESS_PIN is not set: the site is OPEN to everyone. Set ACCESS_PIN (and AUTH_SECRET) in production.');
    if (!process.env.AUTH_SECRET && RAW_PINS.length > 0) console.warn('[Security] AUTH_SECRET is not set: logins are invalidated on every restart. Set AUTH_SECRET in production.');
    const localIps = getLocalIpAddresses();
    console.log('====================================================');
    console.log('⚡ Tesla Model 3 Navigation Web Server is Running! ⚡');
    console.log('====================================================');
    console.log(`Local Access:   http://localhost:${PORT}`);
    if (localIps.length > 0) {
      console.log('\n🚗 Open in Tesla Model 3 Browser (via Wi-Fi / Hotspot):');
      localIps.forEach(ip => {
        console.log(`👉 http://${ip}:${PORT}`);
      });
    } else {
      console.log(`Network Access: http://<your-ip>:${PORT}`);
    }
    console.log('====================================================');
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    GEOCHARGE_TARIFF_MEDIANS,
    applyTariffs,
    overpassTileKey,
    amenityPoints,
    amenityQuery,
    amenityMap,
    haversineMeters,
    deduplicateStations,
    isDuplicateStation,
    enrichStationTariff,
    server
  };
}
