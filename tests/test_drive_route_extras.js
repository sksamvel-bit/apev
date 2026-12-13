// v3.10.155: drive-extras.js (sun, privacy zone, learned roads, hazards ahead), route-extras.js (climbs, charger on the way),
// OSRM lanes (routing.js), unpaved roads (speed-limit.js) and the server's hazards / favorites / ETA-share endpoints.
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const DX = require('../drive-extras.js');
const RX = require('../route-extras.js');

let fails = 0;
const ok = (c, m) => { if (!c) { fails++; process.exitCode = 1; } console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const PINS = ['Owner-Pin-8x', 'guestOne11'];
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'teslanav-extras-'));
const PORT = 5300 + Math.floor(Math.random() * 400);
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
  // ---- sun (Tbilisi 41.72, 44.79) ----
  const noon = DX.sunPosition(new Date('2026-06-21T08:50:00Z'), 41.72, 44.79);   // solar noon ~12:50 local (UTC+4)
  ok(Math.abs(noon.elev - 71.7) < 1.5 && Math.abs(noon.az - 180) < 10, 'summer solar noon in Tbilisi: ~72° high, south (' + noon.elev.toFixed(1) + '°, ' + noon.az.toFixed(0) + '°)');
  const eve = DX.sunPosition(new Date('2026-12-13T13:30:00Z'), 41.72, 44.79);  // 17:30 local in December: after sunset (~17:05)
  ok(eve.elev < 0 && eve.az > 200 && eve.az < 260, 'December 17:30: the sun is down in the south-west');
  const morn = DX.sunPosition(new Date('2026-03-20T04:00:00Z'), 41.72, 44.79);  // 08:00 local near the equinox (sunrise ~07:05): low in the east
  ok(morn.elev > 0 && morn.elev < 12 && Math.abs(morn.az - 90) < 15, 'equinox 08:00: low sun in the east (glare zone)');

  // ---- privacy zone ----
  const home = { lat: 41.7, lng: 44.8 };
  ok(DX.isPrivate({ lat: 41.7015, lng: 44.8 }, [home]) === true, '~170 m from home is private');
  ok(DX.isPrivate({ lat: 41.705, lng: 44.8 }, [home]) === false, '~550 m from home is not');
  ok(DX.isPrivate(null, [home]) === true, 'no position: treated as private (nothing is saved)');

  // ---- learned roads ----
  const t0 = 1_000_000;
  ok(DX.learnedFrom({ startAt: t0, plannedSec: 1800, reroutes: 1, destName: 'X' }, t0 + 1500 * 1000).savedMin === 5, 'left the route and arrived 5 min sooner: learned');
  ok(DX.learnedFrom({ startAt: t0, plannedSec: 1800, reroutes: 0 }, t0 + 1500 * 1000) === null, 'no reroute: nothing learned');
  ok(DX.learnedFrom({ startAt: t0, plannedSec: 1800, reroutes: 2 }, t0 + 1770 * 1000) === null, '30 s sooner is noise');

  // ---- hazards ahead ----
  const pos = { lat: 41.7, lng: 44.8 }, now = Date.now();
  const north = { id: 1, type: 'police', lat: 41.704, lon: 44.8, exp: now + 60000 };
  ok(DX.hazardAhead([north], pos, 0, 700, now) && DX.hazardAhead([north], pos, 0, 700, now).h.id === 1, 'police 450 m ahead (heading north): found');
  ok(DX.hazardAhead([north], pos, 180, 700, now) === null, 'the same one behind the car: skipped');
  ok(DX.hazardAhead([Object.assign({}, north, { exp: now - 1 })], pos, 0, 700, now) === null, 'expired hazard: skipped');
  ok(DX.hazardAhead([Object.assign({}, north, { dir: 180 })], pos, 0, 700, now) === null, 'reported for the opposite lane: skipped');
  ok(DX.hazardAhead([Object.assign({}, north, { lat: 41.71 })], pos, 0, 700, now) === null, '1.1 km away: not yet');

  // ---- climbs (route-extras) ----
  const c = RX.climb([500, 501, 520, 700, 690, 1200, 1199, 900]);
  ok(c.up === 710 && c.down === 310, 'climb: +710 / −310 m, steps under 3 m ignored (' + c.up + '/' + c.down + ')');
  ok(Math.abs(RX.climbKwh({ up: 1000, down: 0 }) - 5.9) < 0.2, '1000 m up with ~1950 kg: ~5.9 kWh');
  ok(RX.climbKwh({ up: 0, down: 1000 }) < 0, 'mostly downhill: some energy back');
  const line = [[41.7, 44.8], [41.8, 44.8], [41.9, 44.8]];
  const sp = RX.samplePoints(line, 5);
  ok(sp.length === 5 && Math.abs(sp[2][0] - 41.8) < 1e-6 && Math.abs(sp[4][0] - 41.9) < 1e-6, 'samplePoints: evenly spaced, ends included');

  // ---- charger on the way ----
  const route = []; for (let i = 0; i <= 100; i++) route.push([41.7 + i * 0.01, 44.8]);   // ~111 km north
  const chargers = [
    { lat: 41.75, lon: 44.801, name: 'Near slow', power: '22 kW' },
    { lat: 42.0, lon: 44.805, name: 'Mid fast', power: '120 kW' },
    { lat: 42.6, lon: 44.801, name: 'Too far', power: '150 kW' },
    { lat: 42.0, lon: 44.9, name: 'Off route', power: '150 kW' }
  ];
  // 30 % now, 57.5 kWh usable, 16 kWh/100 km: 111 km uses ~31 % -> arrival ~-1 %
  const s = RX.suggestCharger(route, chargers, 30, 57.5, 16, 0);
  ok(s && s.st.name === 'Mid fast' && s.kw === 120 && s.socThere >= 8, 'picks the most powerful charger near the route that is still reached (' + (s && s.st.name) + ', ~' + (s && s.socThere) + '%)');
  ok(RX.suggestCharger(route, chargers.slice(2), 30, 57.5, 16, 0) === null, 'only unreachable / off-route chargers: none');

  // ---- OSRM lanes ----
  const vm = require('vm');
  global.window = global.window || {};
  vm.runInThisContext(read('routing.js'));
  vm.runInThisContext(read('speed-limit.js'));
  const RoutingEngine = window.RoutingEngine;
  const la = RoutingEngine.laneArrows([{ indications: ['left'], valid: true }, { indications: ['straight'], valid: false }, { indications: ['straight', 'right'], valid: false }]);
  ok(la.length === 3 && la[0].recommended && !la[1].recommended, 'lanes: the left lane is recommended for a left turn');
  ok(RoutingEngine.laneArrows([{ indications: ['straight'], valid: true }, { indications: ['straight'], valid: true }]).length === 0, 'every lane is fine: no lane hint');
  ok(RoutingEngine.laneArrows(undefined).length === 0, 'no lane data in OSM: nothing shown');

  const evs = [];
  window.dispatchEvent = (e) => { evs.push(e.type); return true; };
  global.CustomEvent = global.CustomEvent || function (type, o) { this.type = type; this.detail = o && o.detail; };
  const re = Object.create(RoutingEngine.prototype);
  re.isNavigating = true; re._navQuiet = true; re.clearAlternatives = () => {}; re.setRouteData = () => {}; re.steps = [];
  re.clearRoute();
  ok(!evs.includes('nav:stop'), 'a reroute replaces the route without a trip "stop"');
  re._navQuiet = false; re.isNavigating = true; re.clearRoute();
  ok(evs.includes('nav:stop'), 'a real cancel still sends "stop"');

  // ---- unpaved roads ----
  const SpeedLimitEngine = window.SpeedLimitEngine;
  ok(SpeedLimitEngine.isUnpaved('gravel') && SpeedLimitEngine.isUnpaved('dirt') && !SpeedLimitEngine.isUnpaved('asphalt'), 'surface: gravel / dirt unpaved, asphalt not');
  ok(SpeedLimitEngine.isUnpaved('', 'track', 'grade3') && !SpeedLimitEngine.isUnpaved('', 'track', 'grade1'), 'track grade3 unpaved, grade1 (paved track) not');
  const fake = { onUnpaved: null, routeAhead: () => [], osmLookup: () => ({ unpaved: true, id: 7, name: 'სოფლის გზა' }) };
  const calls = [];
  fake.onUnpaved = (u) => calls.push(u);
  const chk = SpeedLimitEngine.prototype.checkUnpaved;
  chk.call(fake, 41.7, 44.8, 0, 1e6);
  ok(calls.length === 0, 'parked on a dirt road: no warning yet');
  chk.call(fake, 41.7, 44.8, 30, 1e6 + 6000);
  ok(calls.length === 1 && calls[0].ahead === 0, 'driving onto it: one warning');
  chk.call(fake, 41.7, 44.8, 30, 1e6 + 12000);
  ok(calls.length === 1, 'the same road again within 10 min: quiet');

  // ---- wiring ----
  const html = read('index.html'), app = read('app.js'), server = read('server.js'), sw = read('sw.js');
  ok(/route-extras\.js\?v=/.test(html) && /'route-extras\.js'/.test(server) && /\/route-extras\.js\?v=/.test(sw), 'route-extras.js: loaded, whitelisted, precached');
  ok(/RouteExtras\.enhance\(route\)/.test(app), 'the preview card asks route-extras for climbs / a charger');
  ok(/id="preview-charger-row"[^>]*hidden/.test(html), 'charger row hidden until needed');

  // ---- server ----
  const env = Object.assign({}, process.env, { PORT: String(PORT), ACCESS_PIN: PINS.join(','), AUTH_SECRET: 'test-secret-extras', DATA_DIR: DATA });
  delete env.UPSTASH_REDIS_REST_URL; delete env.UPSTASH_REDIS_REST_TOKEN;
  const srv = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: 'ignore' });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { await wait(200); up = (await req('GET', '/healthz')).status === 200; }
    ok(up, 'server starts');
    const M = await login(PINS[0]), G = await login(PINS[1]);

    ok((await req('GET', '/api/hazards')).status === 401, 'hazards: not signed in -> 401');
    let r = await req('POST', '/api/hazard', { cookie: M, body: { type: 'police', lat: 41.7, lon: 44.8, dir: 90 } });
    ok(r.status === 200 && r.json.hazard.type === 'police' && r.json.hazard.exp - Date.now() > 55 * 60000, 'police report: kept ~60 min');
    const id = r.json.hazard.id;
    r = await req('POST', '/api/hazard', { cookie: G, body: { type: 'police', lat: 41.7005, lon: 44.8 } });
    ok(r.status === 200 && r.json.hazard.id === id && r.json.hazard.n === 2, 'a second report 55 m away merges and extends it');
    ok((await req('POST', '/api/hazard', { cookie: M, body: { type: 'ufo', lat: 41.7, lon: 44.8 } })).status === 400, 'unknown type -> 400');
    ok((await req('POST', '/api/hazard', { cookie: M, body: { type: 'crash', lat: 10, lon: 10 } })).status === 400, 'outside Georgia -> 400');
    r = await req('GET', '/api/hazards', { cookie: G });
    ok(r.status === 200 && r.json.list.length === 1, 'every device sees the hazard');
    r = await req('POST', '/api/hazard-gone', { cookie: G, body: { id } });
    ok(r.status === 200 && r.json.list.length === 0, '"gone" removes it');

    r = await req('POST', '/api/favorites', { cookie: M, body: { home: { text: 'სახლი', lat: 41.7, lng: 44.8 }, work: null, base: 0 } });
    ok(r.status === 200 && r.json.accepted && r.json.home && r.json.home.text === 'სახლი', 'favorites saved for the owner (first device)');
    const t1 = r.json.t;
    r = await req('POST', '/api/favorites', { cookie: M, body: { home: { text: 'ძველი', lat: 41, lng: 44 }, base: 0 } });
    ok(!r.json.accepted && r.json.home.text === 'სახლი', 'a device that never synced does not overwrite: it gets the saved copy');
    r = await req('POST', '/api/favorites', { cookie: M, body: { home: { text: 'ახალი', lat: 41.71, lng: 44.81 }, base: t1 - 999999 } });
    ok(r.json.accepted && r.json.home.text === 'ახალი' && r.json.t > t1, 'a local edit after a sync wins, stamped by the server clock');
    ok((await req('GET', '/api/favorites', { cookie: G })).json.t === 0, 'a guest PIN has its own (empty) favorites');

    ok((await req('GET', '/api/session/favorites?code=ABCDEF')).json.home === false, 'phone: no listening car for the code -> nothing');
    ok(!/home: f\.home \|\| null/.test(read('server.js')) && /home: !!f\.home/.test(read('server.js')), 'phone gets only "home exists", never the address or coordinates');

    r = await req('POST', '/api/eta-share', { cookie: M, body: { name: 'გუდაური', etaAt: Date.now() + 1800000, remainM: 30000 } });
    ok(r.status === 200 && /^[0-9a-f]{24}$/.test(r.json.token), 'ETA link created (96-bit token)');
    const tok = r.json.token;
    r = await req('GET', '/api/eta?t=' + tok);
    ok(r.status === 200 && r.json.name === 'გუდაური' && r.json.remainM === 30000, 'the link works without a PIN');
    ok((await req('POST', '/api/eta-share', { cookie: G, body: { token: tok, stop: true } })).status === 404, 'another account cannot stop it');
    await req('POST', '/api/eta-share', { cookie: M, body: { token: tok, stop: true } });
    ok((await req('GET', '/api/eta?t=' + tok)).status === 404, 'stopped: the link is dead');
    ok((await req('GET', '/eta?t=x')).status === 200, '/eta page is public');
    // v3.10.156: charger reports (42) and OSM notes (50, no call to OSM in these cases)
    r = await req('POST', '/api/charger-report', { cookie: G, body: { key: '41.7151,44.8271', ok: true } });
    ok(r.status === 200 && r.json.list.length === 1 && r.json.list[0].guest === true, '42: a guest report is stored as a guest\'s');
    r = await req('POST', '/api/charger-report', { cookie: M, body: { key: '41.7151,44.8271', ok: false } });
    ok(r.status === 200 && r.json.list.length === 2 && !r.json.list[1].guest, '42: the owner\'s report');
    ok((await req('POST', '/api/charger-report', { cookie: M, body: { key: 'x', ok: true } })).status === 400, '42: bad key -> 400');
    ok((await req('GET', '/api/charger-reports')).status === 401, '42: reports need the PIN');
    ok((await req('POST', '/api/osm-note', { cookie: G, body: { lat: 41.7, lon: 44.8, reason: 'limit' } })).status === 403, '50: a guest cannot send OSM notes');
    ok((await req('POST', '/api/osm-note', { cookie: M, body: { lat: 41.7, lon: 44.8, reason: 'free text' } })).status === 400, '50: only the fixed reasons');
    r = await req('POST', '/api/eta-share', { cookie: M, body: { name: 'A', pos: { lat: 41.8, lng: 44.9 } } });
    const tok2 = r.json.token;
    await req('POST', '/api/eta-share', { cookie: M, body: { token: tok2, name: 'B' } });
    ok((await req('GET', '/api/eta?t=' + tok2)).json.pos.lat === 41.8, 'an update without a position keeps the last one');
  } finally {
    srv.kill();
  }
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
})();
