// Routes API spending guard + the /api/route proxy contract in server.js. No network.
const fs = require('fs'), os = require('os'), path = require('path');
let fails = 0; process.on('exit', () => { if (fails) process.exitCode = 1; });
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const { createRouteQuota, tbilisiStamp } = require('../route-quota.js');

let now = Date.UTC(2026, 9, 19, 10, 0, 0);
const q = createRouteQuota({ dayCap: 3, monthCap: 5, now: () => now });
ok(q.tryConsume().ok && q.tryConsume().ok && q.tryConsume().ok, 'first 3 calls allowed');
let r = q.tryConsume();
ok(!r.ok && r.reason === 'day', '4th call refused by the day cap');
now += 24 * 3600 * 1000;
ok(q.tryConsume().ok && q.tryConsume().ok, 'next day: counter reset (calls 4-5 of the month)');
r = q.tryConsume();
ok(!r.ok && r.reason === 'month', 'month cap refuses even on a fresh day');
now = Date.UTC(2026, 10, 2, 10, 0, 0);
ok(q.tryConsume().ok, 'next month: reset');
ok(tbilisiStamp(Date.UTC(2026, 9, 19, 20, 30, 0)).day === '2026-10-20', 'day rolls over at midnight Tbilisi time (UTC+4)');

const f = path.join(os.tmpdir(), 'rq-test-' + process.pid + '.json');
const a = createRouteQuota({ file: f, dayCap: 2, monthCap: 9, now: () => now });
a.tryConsume(); a.tryConsume();
const b = createRouteQuota({ file: f, dayCap: 2, monthCap: 9, now: () => now });
ok(!b.tryConsume().ok, 'counters survive a restart (file)');
try { fs.unlinkSync(f); } catch (_) {}
ok(createRouteQuota({ file: '/nonexistent-dir/x.json', dayCap: 1, now: () => now }).tryConsume().ok, 'unwritable file does not break the guard');

const srv = fs.readFileSync(__dirname + '/../server.js', 'utf8');
ok(!/pathname === '\/api\/route'\)/.test(srv) && !/process\.env\.GOOGLE_ROUTES_KEY/.test(srv), 'the unused server-side /api/route proxy and GOOGLE_ROUTES_KEY are gone (v3.10.70)');
ok(!/PUBLIC_AUTH_PATHS[^;]*api\/route/.test(srv), '/api/route-permit is behind the PIN gate');
ok(!/console\.(log|warn|error)\([^)]*ROUTES_KEY/.test(srv), 'routes key is never logged');
ok(!/'route-quota\.js'/.test(srv.match(/STATIC_WHITELIST = new Set\(\[([\s\S]*?)\]\)/)[1]), 'route-quota.js is not served to browsers');
const cli = fs.readFileSync(__dirname + '/../gmap.js', 'utf8');
ok(/pathname === '\/api\/route-permit'/.test(srv) && !/PUBLIC_AUTH_PATHS[^;]*route-permit/.test(srv), 'server has /api/route-permit behind the PIN gate');
ok(/pathname === '\/api\/google-permit'[\s\S]*?quota\.tryConsume\(/.test(srv) && /routes: ROUTE_QUOTA/.test(srv), 'the permit endpoint spends one call of the SKU cap (routes = the existing route guard)');
ok(!/PUBLIC_AUTH_PATHS[^;]*google-(permit|usage)/.test(srv), '/api/google-permit and /api/google-usage are behind the PIN gate');
{
  // every cap stays under Google's free monthly usage, even if the daily cap is used up on every day of a 31-day month
  const free = {}; for (const m of srv.match(/GOOGLE_FREE_MONTHLY = \{([^}]*)\}/)[1].matchAll(/(\w+): (\d+)/g)) free[m[1]] = +m[2];
  const caps = { routes: [100, 4000] }; for (const m of srv.matchAll(/skuQuota\('(\w+)', (\d+), (\d+)\)/g)) caps[m[1]] = [+m[2], +m[3]];
  const skus = Object.keys(caps);
  ok(skus.length === 6 && skus.every((s) => free[s] > 0), 'caps for routes, routes_traffic, mapload, autocomplete, details, nearby, each with its Google free cap');
  ok(skus.every((s) => caps[s][1] <= 0.8 * free[s] && caps[s][0] * 31 <= free[s]), 'monthly caps <= 80 % of free and daily caps x 31 days < free: ' + skus.map((s) => s + ' ' + caps[s].join('/') + ' of ' + free[s]).join(', '));
  const resets = eval('(' + srv.match(/function quotaResetDates[\s\S]*?\n\}/)[0] + ')');
  const r = resets(Date.UTC(2026, 9, 31, 21, 0));   // 01:00 on 1 November in Tbilisi
  ok(r.day === '2026-11-02' && r.month === '2026-12-01', 'reset dates follow Tbilisi time (1 Nov 01:00 -> day resets 2 Nov, month 1 Dec)');
}
{
  const f = cli.slice(cli.indexOf('async function fetchGoogleRoutes'), cli.indexOf('function fallbackNote'));
  ok(f.indexOf('permit("routes", quiet, reason)') > -1 && f.indexOf('permit("routes", quiet, reason)') < f.indexOf('routes.googleapis.com'), 'browser asks the server for a permit before every Routes call (cap stays server-side)');
  const pre = (call, sku) => { const i = cli.indexOf(call); return i > -1 && cli.lastIndexOf('permit("' + sku + '")', i) > cli.lastIndexOf('async function', i); };
  ok(pre('fetchAutocompleteSuggestions(', 'autocomplete') && pre('fetchFields(', 'details'), 'search and place details each ask for a permit first');
  ok(!cli.includes('searchNearby('), 'the ⚡ chip no longer calls Google Nearby Search (Pro): it shows our own charger database');
  const calls = [...cli.matchAll(/createMap\(/g)].map((m) => m.index).filter((i) => cli.slice(i - 9, i) !== 'function ');
  ok(calls.length === 2 && calls.every((i) => cli.lastIndexOf('permit("mapload")', i) > i - 400), 'every new Google map (open, 3D/night rebuild) asks for a map-load permit');
  ok(/fetchFields\(\{ fields: \["formattedAddress", "location"\] \}\)/.test(cli), 'place details ask only Essentials fields (no displayName = 10,000 free instead of 5,000)');
  ok(/X-Goog-Api-Key": S\.key/.test(f), 'browser Routes call uses the referrer-restricted Maps key from /api/gmaps-config');
}

// Persistent Adapter Tests (Mock)
(async () => {
  const ts = tbilisiStamp(now);
  // 1. Sync custom adapter (e.g. key-value store or database)
  let mockStore = { day: ts.day, dayCount: 2, month: ts.month, monthCount: 15 };
  let savedState = null;
  const syncAdapter = {
    name: 'mock-sync',
    load() { return Object.assign({}, mockStore); },
    save(st) { savedState = Object.assign({}, st); mockStore = Object.assign({}, st); }
  };
  const qSync = createRouteQuota({ adapter: syncAdapter, dayCap: 5, monthCap: 50, now: () => now });
  ok(qSync.tryConsume().ok, 'adapter loaded initial state and allows consumption');
  ok(savedState && savedState.dayCount === 3, 'adapter.save received updated dayCount');
  
  // Verify persistence across new instance using same adapter
  const qSync2 = createRouteQuota({ adapter: syncAdapter, dayCap: 5, monthCap: 50, now: () => now });
  ok(qSync2.tryConsume().ok, 'second instance continues from saved state');
  ok(savedState.dayCount === 4, 'second instance increments saved state');

  // 2. Async adapter (e.g. Upstash Redis / remote cloud REST)
  let asyncStore = { day: ts.day, dayCount: 4, month: ts.month, monthCount: 20 };
  const asyncAdapter = {
    name: 'mock-async',
    async load() { return Promise.resolve(Object.assign({}, asyncStore)); },
    async save(st) { asyncStore = Object.assign({}, st); return Promise.resolve(true); }
  };
  const qAsync = createRouteQuota({ adapter: asyncAdapter, dayCap: 5, monthCap: 50, now: () => now });
  await qAsync.init();
  const resAsync1 = qAsync.tryConsume();
  ok(resAsync1.ok && resAsync1.day === 5, 'async adapter hydrates state and reaches limit');
  const resAsync2 = qAsync.tryConsume();
  ok(!resAsync2.ok && resAsync2.reason === 'day', 'async adapter enforces cap when hydrated');

  // 3. Fault-tolerant error handling (failing adapter does not crash server)
  const faultyAdapter = {
    name: 'mock-faulty',
    load() { throw new Error('database connection failed'); },
    save() { throw new Error('write failed'); }
  };
  const qFaulty = createRouteQuota({ adapter: faultyAdapter, dayCap: 2, now: () => now });
  ok(qFaulty.tryConsume().ok, 'failing adapter falls back to in-memory guard without throwing');

  // 4. Upstash adapter factory validation
  const { createUpstashRedisAdapter } = require('../route-quota.js');
  ok(createUpstashRedisAdapter() === null, 'Upstash adapter returns null when env credentials missing');
  const upstash = createUpstashRedisAdapter({ url: 'https://example.upstash.io', token: 'secret' });
  ok(upstash && upstash.name === 'upstash', 'Upstash adapter instantiates cleanly with url and token');

  // 5. A call before the slow store answers: nothing is written until the store was read, then the counts are added up
  {
    let cloud = { day: ts.day, dayCount: 90, month: ts.month, monthCount: 900 }, writes = [], answer;
    const slow = { load() { return new Promise((r) => { answer = () => r(Object.assign({}, cloud)); }); }, save(st) { writes.push(Object.assign({}, st)); cloud = Object.assign({}, st); } };
    const q = createRouteQuota({ adapter: slow, dayCap: 100, now: () => now });
    ok(q.tryConsume().ok && writes.length === 0, 'early call is counted in memory but not written over the stored count');
    answer(); await q.init();
    const s = q.snapshot();
    ok(s.day === 91 && s.month === 901 && cloud.dayCount === 91, 'after the read: stored 90 + early 1 = 91 (cap not reset by a fresh instance)');
  }

  // 6. Store unreachable at start: no write ever replaces the real count, and the read is retried later
  {
    let cloud = { day: ts.day, dayCount: 99, month: ts.month, monthCount: 99 }, writes = 0, reads = 0, clock = now;
    const flaky = { load() { reads++; return reads === 1 ? Promise.reject(new Error('timeout')) : Promise.resolve(Object.assign({}, cloud)); }, save(st) { writes++; cloud = Object.assign({}, st); } };
    const q = createRouteQuota({ adapter: flaky, dayCap: 100, now: () => clock, retryMs: 60000 });
    await q.init();
    ok(q.tryConsume().ok && writes === 0 && cloud.dayCount === 99 && !q.isSynced(), 'failed read: keeps counting in memory, the stored 99 is not overwritten with 1');
    clock += 61000; q.tryConsume(); await new Promise((r) => setTimeout(r, 0));
    ok(q.isSynced() && reads === 2, 'the read is retried on a later call after retryMs');
    ok(q.snapshot().day === 101 && !q.tryConsume().ok, 'after the retry the cap counts stored 99 + 2 local calls and refuses');
  }

  // 6b. v3.10.149 strict (the server): fail closed while the store is unread or its last write failed
  {
    let reads = 0, clock = now, cloud = { day: ts.day, dayCount: 3, month: ts.month, monthCount: 3 };
    const flaky = { load() { reads++; return reads === 1 ? Promise.reject(new Error('timeout')) : Promise.resolve(Object.assign({}, cloud)); }, save(st) { cloud = Object.assign({}, st); return true; } };
    const q = createRouteQuota({ strict: true, adapter: flaky, dayCap: 100, now: () => clock, retryMs: 60000 });
    await q.init();
    const r1 = q.tryConsume();
    ok(!r1.ok && r1.reason === 'store' && q.snapshot().day === 0, 'strict: store unread -> refused, nothing counted');
    clock += 61000; q.tryConsume(); await new Promise((r) => setTimeout(r, 0));
    ok(q.isSynced() && q.tryConsume().ok && cloud.dayCount === 4, 'strict: after a good read calls pass and are written');
    let good = true; const w = { load() { return Promise.resolve(null); }, save() { return Promise.resolve(good); } };
    const q2 = createRouteQuota({ strict: true, adapter: w, dayCap: 100, now: () => now });
    await q2.init(); await new Promise((r) => setTimeout(r, 0));
    good = false; ok(q2.tryConsume().ok, 'strict: a call passes while the store works');
    await new Promise((r) => setTimeout(r, 0));
    const r2 = q2.tryConsume();
    ok(!r2.ok && r2.reason === 'store', 'strict: after a failed write the next call is refused');
    good = true; let passed = false;
    for (let k = 0; k < 4 && !passed; k++) { await new Promise((r) => setTimeout(r, 0)); passed = q2.tryConsume().ok; }   // refused calls retry the write
    ok(passed, 'strict: once the retried write succeeds calls pass again');
    const srv2 = fs.readFileSync(__dirname + '/../server.js', 'utf8');
    ok((srv2.match(/strict: true/g) || []).length >= 2 && /gate\.reason === 'store'[\s\S]{0,300}sendJson\(503/.test(srv2), 'server: every Google SKU guard is strict; a store failure answers 503 (the page falls back)');
  }

  // 7. Upstash adapter: an unreachable server rejects (not "empty"), so the guard cannot mistake it for a fresh store
  {
    const dead = createUpstashRedisAdapter({ url: 'https://127.0.0.1:1', token: 'x', timeoutMs: 1500 });
    let rejected = false;
    try { await dead.load(); } catch (_) { rejected = true; }
    ok(rejected, 'Upstash load rejects when the store cannot be reached');
  }

  // 7b. A token pasted with a line break / quotes / NAME= prefix (Render's multi-line field) still makes a valid header
  {
    const http = require('http');
    let seen = null;
    const srv = http.createServer((req, res) => { seen = req.headers.authorization; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"result":null}'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    // http:// test server: swap the https module for http only inside this check
    const https = require('https'); const orig = https.request; https.request = http.request;
    try {
      const a = createUpstashRedisAdapter({ url: ' "http://127.0.0.1:' + port + '/"\n', token: 'UPSTASH_REDIS_REST_TOKEN="AXabc123\nxyz"\r\n' });
      let err = null; try { await a.load(); } catch (e) { err = e; }
      ok(!err && seen === 'Bearer AXabc123xyz', 'token with line break, quotes and NAME= prefix is cleaned (header: ' + seen + (err ? ', error ' + err.message : '') + ')');
    } finally { https.request = orig; srv.close(); }
  }

  // 8. A refused write (e.g. read-only token) shows up in status() instead of passing silently
  {
    const ro = { name: 'mock-ro', lastError: '', load() { return Promise.resolve(null); }, save() { this.lastError = 'upstash write HTTP 401: NOPERM'; return Promise.resolve(false); } };
    const q = createRouteQuota({ adapter: ro, dayCap: 5, now: () => now });
    await q.init(); await new Promise((r) => setTimeout(r, 0));
    const s1 = q.status();
    ok(s1.store === 'mock-ro' && s1.synced && /401/.test(s1.lastError) && s1.lastSavedAt === null, 'status() reports the refused write: ' + s1.lastError);
    const okStore = { name: 'mock-ok', load() { return Promise.resolve(null); }, save() { return Promise.resolve(true); } };
    const q2 = createRouteQuota({ adapter: okStore, dayCap: 5, now: () => now });
    await q2.init(); await new Promise((r) => setTimeout(r, 0));
    ok(q2.status().lastError === '' && !!q2.status().lastSavedAt, 'a successful write clears the error and records the time');
  }
})();

// v3.10.103: the phone (session code, no PIN) searches with Google Places too, under the same caps, search SKUs only
{
  const srv3 = fs.readFileSync(__dirname + '/../server.js', 'utf8');
  ok(/SESSION_GATED_PATHS = new Set\(\[[^\]]*'\/api\/gmaps-config'[^\]]*'\/api\/google-permit'/.test(srv3), 'v3.10.103: key + permit reachable with an active session code');
  ok(/PHONE_SKUS = new Set\(\['autocomplete', 'details'\]\)/.test(srv3) && /!isAuthenticated\(req\) && !PHONE_SKUS\.has\(sku\)\) return sendJson\(401/.test(srv3), 'v3.10.103: without a PIN only autocomplete/details permits (no routes, map loads, nearby)');
  const rem = fs.readFileSync(__dirname + '/../remote.html', 'utf8');
  ok(/googlePermit\('autocomplete'\)[\s\S]*?places:autocomplete/.test(rem) && /googlePermit\('details'\)[\s\S]*?'X-Goog-FieldMask': 'formattedAddress,location'/.test(rem), 'v3.10.103: phone asks a permit before each Google call; details with Essentials fields only');
  ok(/source: 'gmaps'/.test(rem) && /\/api\/search\?q=/.test(rem) && /textContent = 'Google Maps'/.test(rem), 'v3.10.103: Google place goes to the car Google mode; OSM search stays as fallback; Google attribution shown');
}

// v3.10.151: each permit says why (start / reroute / check / reload / plan); the reasons are counted per day and survive the store
{
  let clock = Date.UTC(2026, 11, 7, 6, 0, 0);
  const saved = [];
  const store = { name: 'mock', load() { return { day: '2026-12-07', dayCount: 2, month: '2026-12', monthCount: 10, dayReasons: { start: 2 } }; }, save(s) { saved.push(JSON.parse(JSON.stringify(s))); return true; } };
  const q = createRouteQuota({ adapter: store, dayCap: 25, now: () => clock });
  q.tryConsume('start'); q.tryConsume('check'); q.tryConsume('check'); q.tryConsume('reroute'); q.tryConsume(); q.tryConsume('Bad Word!');
  const snap = q.snapshot();
  ok(snap.day === 8 && snap.dayReasons.start === 3 && snap.dayReasons.check === 2 && snap.dayReasons.reroute === 1 && Object.keys(snap.dayReasons).length === 3,
    'v3.10.151: reasons counted per day on top of the stored ones; a missing or malformed reason only counts in the total: ' + JSON.stringify(snap.dayReasons));
  ok(saved.length > 0 && saved[saved.length - 1].dayReasons.check === 2, 'v3.10.151: the reasons are written to the store with the counts');
  clock += 24 * 3600 * 1000;
  ok(JSON.stringify(q.snapshot().dayReasons) === '{}' && q.snapshot().month === 16, 'v3.10.151: a new day starts with no reasons; the month total goes on');
  const srv4 = fs.readFileSync(__dirname + '/../server.js', 'utf8');
  ok(/quota\.tryConsume\(permitParams\.get\('reason'\) \|\| ''\)/.test(srv4), 'v3.10.151: the permit endpoint passes ?reason= to the counter');
  const gm = fs.readFileSync(__dirname + '/../gmap.js', 'utf8');
  ok(/"&reason=" \+ encodeURIComponent\(reason\)/.test(gm) && /0, true, true, "check"\)/.test(gm) && /0, true, false, "reroute"\)/.test(gm) &&
    /routeToPlace\(undefined, "reload"\)/.test(gm) && /, "plan"\);/.test(gm) && /reason : "start"/.test(gm), 'v3.10.151: the page names start / reroute / check / reload / plan');
}

// v3.10.151: the debug HUD (5 taps on the speed) shows today's Google counters and the route reasons, read only while it is open
{
  const app = fs.readFileSync(__dirname + '/../app.js', 'utf8');
  const a = app.indexOf('function googleLines(u)'), b = app.indexOf('function render()', a);
  const googleLines = new Function(app.slice(a, b) + '; return googleLines;')();
  const u = { usage: { routes_traffic: { day: 9, dayCap: 25, month: 17, monthCap: 800, dayReasons: { start: 2, check: 5 } }, routes: { day: 1, dayCap: 100, month: 8, monthCap: 4000, dayReasons: { check: 1 } },
    mapload: { day: 2, dayCap: 300 }, autocomplete: { day: 5, dayCap: 300 }, details: { day: 3, dayCap: 300 }, nearby: { day: 0, dayCap: 120 } } };
  const L = googleLines(u);
  ok(L.length === 2 && /traffic 9\/25  routes 1\/100  map 2\/300  search 5\/300  det 3\/300  near 0\/120/.test(L[0]) && /start 2  check 6/.test(L[1]) && /traffic 17\/800  routes 8\/4000/.test(L[1]),
    'v3.10.151: HUD lines: ' + L.join(' | '));
  ok(/n\/a \(HTTP 401\)/.test(googleLines({ error: 'HTTP 401' })[0]) && googleLines(null)[0] === 'google: reading...', 'v3.10.151: HUD says plainly when the counters cannot be read');
  ok(/fetchGoogleUsage\(\);/.test(app.slice(app.indexOf('function render()', a), app.indexOf('function render()', a) + 200)) && /Date\.now\(\) - gUsageAt < 30000/.test(app), 'v3.10.151: fetched only from the open HUD, at most every 30 s');
}

// v3.10.152: two permits close together must not let the older write land last (lost count: autocomplete 15 -> 14 live)
(async () => {
  let stored = { day: '2026-12-07', dayCount: 4, month: '2026-12', monthCount: 14 };
  const delays = [0, 80, 10];   // the store write after the read, then a slow first permit write and a fast second one
  let n = 0, inFlight = 0, maxInFlight = 0;
  const adapter = { name: 'mock', load() { return Promise.resolve(JSON.parse(JSON.stringify(stored))); },
    save(s) { const copy = JSON.parse(JSON.stringify(s)); const d = delays[n++] || 0; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((r) => setTimeout(() => { stored = copy; inFlight--; r(true); }, d)); } };
  const q = createRouteQuota({ adapter, strict: true, dayCap: 300, monthCap: 8000, now: () => Date.UTC(2026, 11, 7, 5, 42) });
  await q.init(); await new Promise((r) => setTimeout(r, 5));
  q.tryConsume('start'); q.tryConsume('start'); q.tryConsume('start');
  await new Promise((r) => setTimeout(r, 300));
  ok(stored.monthCount === 17 && q.snapshot().month === 17 && maxInFlight === 1 && stored.dayReasons.start === 3,
    'v3.10.152: one write at a time, the newest count is what the store keeps (store ' + stored.monthCount + ', in flight max ' + maxInFlight + ')');
})();
