// v3.10.154: one-tap diagnostics (/api/diag -> /api/admin/diag), the 6-digit phone pairing code (/api/pair-code ->
// /api/session/pair), the local trip log (trip-log.js), the MCU2 detection and the spare /lite page.
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const DP = require('../devices-panel.js');
const { TripLog, summary } = require('../trip-log.js');

let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const PINS = ['Owner-Pin-8x', 'guestOne11'];
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'teslanav-diag-'));
const PORT = 4900 + Math.floor(Math.random() * 400);
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

function req(method, p, { cookie, body, headers = {} } = {}) {
  return new Promise((resolve) => {
    const h = Object.assign({}, headers);
    if (cookie) h.Cookie = 'tesla_auth=' + cookie;
    if (body) h['Content-Type'] = 'application/json';
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: h }, (res) => {
      let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, headers: res.headers, body: d, json: j }); });
    });
    r.on('error', () => resolve({ status: 0, headers: {}, body: '', json: null }));
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const cookieOf = (res) => { const c = (res.headers['set-cookie'] || [])[0] || ''; const m = /tesla_auth=([^;]+)/.exec(c); return m ? m[1] : null; };
const login = async (pin) => cookieOf(await req('POST', '/api/auth/pin', { body: { pin }, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140' } }));

(async () => {
  // ---- trip log (pure) ----
  const mem = () => { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; }, _m: m }; };
  const s1 = mem();
  let ended = null;
  const T = new TripLog({ storage: s1, onEnd: (t) => { ended = t; } });
  const t0 = 1.8e12;
  // 10 minutes at 36 km/h (10 m/s) north, 1 fix a second, then 6 minutes parked
  for (let i = 0; i <= 600; i++) T.update({ t: t0 + i * 1000, lat: 41.7 + (i * 10) / 111195, lng: 44.8, kmh: 36, acc: 5 });
  ok(!ended && T.cur && Math.abs(T.cur.distM - 6000) < 30, 'trip running: ~6 km after 10 min at 36 km/h');
  T.update({ t: t0 + 601000, lat: 41.7 + 6000 / 111195, lng: 44.8, kmh: 0, acc: 5 });
  T.update({ t: t0 + 700000, lat: 41.7 + 6000 / 111195, lng: 44.8, kmh: 0, acc: 300 });   // a bad fix is ignored
  for (let i = 0; i < 400; i += 10) T.update({ t: t0 + 610000 + i * 1000, lat: 41.7 + 6000 / 111195, lng: 44.8, kmh: 0, acc: 5 });
  ok(ended && ended.km === 6 && ended.avgKmh === 36 && ended.min === 10 && ended.maxKmh === 36, 'trip ends after 5 min parked: 6.0 km, 10 min, avg 36 (' + (ended && summary(ended)) + ')');
  ok(JSON.parse(s1._m.tesla_nav_trips).length === 1 && !('tesla_nav_trip_cur' in s1._m), 'kept in localStorage only; the running trip is cleared');
  const T2 = new TripLog({ storage: mem() });
  T2.update({ t: t0, lat: 41.7, lng: 44.8, kmh: 20, acc: 5 });
  T2.update({ t: t0 + 1000, lat: 41.71, lng: 44.8, kmh: 20, acc: 5 });   // 1.1 km in 1 s: a GPS jump
  ok(T2.cur.distM === 0, 'a GPS jump is not counted');
  T2.update({ t: t0 + 400000, lat: 41.71, lng: 44.8, kmh: 0, acc: 5 });
  ok(T2.trips.length === 0, 'a trip under 300 m is not kept');
  // a trip left open by a closed app ends at the next start
  const s3 = mem();
  const T3 = new TripLog({ storage: s3 });
  for (let i = 0; i <= 60; i++) T3.update({ t: t0 + i * 1000, lat: 41.7 + (i * 15) / 111195, lng: 44.8, kmh: 54, acc: 5 });
  T3.flush();
  const T4 = new TripLog({ storage: s3 });
  T4.checkStale(t0 + 3600000);
  ok(T4.trips.length === 1 && T4.trips[0].km === 0.9, 'a trip left open (app closed) is saved at the next start');
  const tr = DP.tripRows([{ start: t0, km: 6, min: 10, movingMin: 10, avgKmh: 36, maxKmh: 36 }]);
  ok(/6\.0 კმ · 10 წთ/.test(tr[0].title) && /საშ\. 36/.test(tr[0].sub), 'trips view rows');
  const app = read('app.js'), html = read('index.html');
  ok(/if \(window\.__tripHook\) window\.__tripHook\(/.test(app) && /trip-log\.js\?v=/.test(html) && /trip-log\.js/.test(read('sw.js')), 'trip log is fed by the GPS handler, loaded and precached');
  ok(!/fetch\(/.test(read('trip-log.js')), 'trip-log.js never talks to the server');

  // ---- MCU2 detection (index.html inline script) ----
  const src = html.match(/<script>\s*\/\/ v3\.10\.154: MCU2[\s\S]*?<\/script>/)[0].replace(/<\/?script>/g, '');
  const run = (ua, renderer, store) => {
    const ls = { m: Object.assign({}, store || {}), getItem(k) { return k in this.m ? this.m[k] : null; }, setItem(k, v) { this.m[k] = String(v); } };
    const gl = { getExtension: (n) => (n === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 1 } : n === 'WEBGL_lose_context' ? { loseContext() { gl.lost = true; } } : null), getParameter: () => renderer, RENDERER: 2 };
    new Function('localStorage', 'navigator', 'document', 'location', src)(ls, { userAgent: ua }, { createElement: () => ({ getContext: () => gl }) }, { search: '' });
    return { m: ls.m, lost: gl.lost };
  };
  const CAR = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  let r = run(CAR, 'Mesa Intel(R) HD Graphics 505 (APL 3)');
  ok(r.m.tesla_nav_hw === 'mcu2' && r.m.teslaLite === '1' && r.m.teslaLiteAuto === '1' && r.lost, 'Intel in the car browser: MCU2, Lite on from the start, test context freed');
  r = run(CAR, 'AMD Radeon Graphics (radeonsi, navi23)');
  ok(r.m.tesla_nav_hw === 'mcu3' && !('teslaLite' in r.m), 'AMD: MCU3, nothing changed');
  r = run(CAR, 'Mesa Intel(R) HD Graphics 505', { teslaLite: '0' });
  ok(r.m.tesla_nav_hw === 'mcu2' && r.m.teslaLite === '0' && !('teslaLiteAuto' in r.m), 'MCU2 but the owner chose Lite off: the choice stays');
  r = run('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 'Apple GPU');
  ok(r.m.tesla_nav_hw === 'other' && !('teslaLite' in r.m), 'a phone: no WebGL test, no change');
  ok(/localStorage\.removeItem\("teslaLiteAuto"\)/.test(app), 'saving the settings makes Lite the owner\'s own choice');

  // ---- server: diagnostics, pairing code, /lite, /p ----
  const env = Object.assign({}, process.env, { PORT: String(PORT), ACCESS_PIN: PINS.join(','), AUTH_SECRET: 'test-secret-diag', DATA_DIR: DATA });
  delete env.UPSTASH_REDIS_REST_URL; delete env.UPSTASH_REDIS_REST_TOKEN;
  const srv = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { await wait(200); up = (await req('GET', '/healthz')).status === 200; }
  ok(up, 'server starts');
  const M = await login(PINS[0]), G = await login(PINS[1]);

  ok((await req('POST', '/api/diag', { body: { text: 'x' } })).status === 401, 'diagnostics: not signed in -> 401');
  const d1 = await req('POST', '/api/diag', { cookie: G, body: { version: '3.10.154', text: 'v3.10.154 DEBUG\nfps 12\u0000\u0007 end' } });
  ok(d1.status === 200 && d1.json.id === 1, 'diagnostics stored');
  ok((await req('POST', '/api/diag', { cookie: M, body: { text: '   ' } })).status === 400, 'empty report refused');
  ok((await req('GET', '/api/admin/diag', { cookie: G })).status === 403, 'guest cannot read diagnostics');
  let dl = await req('GET', '/api/admin/diag', { cookie: M });
  ok(dl.status === 200 && dl.json.list[0].text === 'v3.10.154 DEBUG\nfps 12   end' && /სტუმარი/.test(dl.json.list[0].device) && dl.json.list[0].version === '3.10.154', 'owner reads it (control characters removed, device + version)');
  for (let i = 0; i < 12; i++) await req('POST', '/api/diag', { cookie: M, body: { text: 'r' + i } });
  const lim = await req('POST', '/api/diag', { cookie: M, body: { text: 'more' } });
  ok(lim.status === 429, 'at most 10 an hour from one IP');
  dl = await req('GET', '/api/admin/diag', { cookie: M });
  ok(dl.json.list.length === 10 && dl.json.list[0].id > dl.json.list[1].id, 'newest first');
  ok((await req('POST', '/api/admin/diag', { cookie: M, body: { clear: true } })).json.list.length === 0, 'owner clears the list');
  ok(DP.diagRows({ list: [{ id: 2, device: 'Tesla', version: '3.10.154', t: Date.now(), text: 'abc' }] })[0].title.startsWith('🩺 #2 · Tesla · v3.10.154'), 'diagnostics rows');
  ok(/function collectDiagnostics/.test(app) && /toFixed\(dp\)/.test(app) && /const dp = coarse \? 2 : 5;/.test(app), 'the report rounds GPS positions to ~1 km');

  const CODE = 'ABCDEF0123456789';
  ok((await req('POST', '/api/pair-code', { body: { code: CODE } })).status === 401, 'pairing code: only a signed-in car makes one');
  const pc = await req('POST', '/api/pair-code', { cookie: M, body: { code: CODE } });
  ok(pc.status === 200 && /^\d{6}$/.test(pc.json.short), 'car gets a 6-digit code');
  ok((await req('POST', '/api/pair-code', { cookie: M, body: { code: CODE } })).json.short === pc.json.short, 'the same pairing code keeps its 6 digits');
  const pr = await req('GET', '/api/session/pair?short=' + pc.json.short);
  ok(pr.status === 200 && pr.json.code === CODE, 'phone (no PIN) turns the 6 digits into the pairing code');
  ok((await req('GET', '/api/session/pair?short=' + String((+pc.json.short + 1) % 1e6).padStart(6, '0'))).status === 404, 'a wrong code -> 404');
  let last = 0;
  for (let i = 0; i < 10; i++) last = (await req('GET', '/api/session/pair?short=000000')).status;
  ok(last === 429, 'guessing is cut after 10 tries per 10 min');
  const rp = read('remote.html');
  ok(/id="pair-form"/.test(rp) && /\/api\/session\/pair\?short=/.test(rp) && /id="remote-short-code"/.test(html) && /function showPairShortCode/.test(app), 'phone form and the code in the car\'s pairing window');
  const p = await req('GET', '/p');
  ok(p.status === 200 && /pair-form/.test(p.body), '/p serves the phone page without a PIN');

  const lite = await req('GET', '/lite');
  ok(lite.status === 200 && /მარტივი ნავიგაცია/.test(lite.body) && !/maps\.googleapis|maplibre/i.test(lite.body.replace(/<!--[\s\S]*?-->/g, '')), '/lite serves the spare page: no Google, no MapLibre');
  ok(!!lite.headers['content-security-policy-report-only'], '/lite carries the report-only CSP');
  srv.kill();
  process.exitCode = fails ? 1 : 0;
})();
