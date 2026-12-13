// v3.10.156: robaq-inspired ideas 23-55 (built from scratch): pure parts and wiring.
const fs = require('fs'), vm = require('vm'), path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; process.exitCode = 1; } console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
global.window = global.window || {};
vm.runInThisContext(read('routing.js'));
vm.runInThisContext(read('speed-limit.js'));
vm.runInThisContext(read('speech.js'));
const RE = window.RoutingEngine, SL = window.SpeedLimitEngine;

// 23: heading-bound reroute
const q = RE.osrmQuery({ lat: 41.7, lng: 44.8 }, { lat: 41.8, lng: 44.9 }, false, 271.6);
ok(/&bearings=272,45;&continue_straight=true$/.test(q), '23: reroute query leaves in the car\'s direction, no U-turn start');
ok(!/bearings/.test(RE.osrmQuery({ lat: 41.7, lng: 44.8 }, { lat: 41.8, lng: 44.9 }, true, null)), '23: a preview has no heading');
ok(/opts\.heading != null[\s\S]{0,200}osrmQuery\(start, end, wantAlt, null, via\)/.test(read('routing.js')), '23: no road in that direction -> once more without the heading');

// 26: destination side
ok(RE.destSide('left') === 'left' && RE.destSide('slight right') === 'right' && RE.destSide('straight') === null, '26: arrive modifier -> side');

// 27: lower confirmed limit ahead
const mk = (cur, ways) => {
  const e = Object.create(SL.prototype);
  e.currentLimit = cur; e.osmHeading = 90;
  let i = 0;
  e.routeAhead = () => [100, 200, 300, 400].map((a) => ({ lat: 0, lng: 0, ahead: a }));
  e.osmLookup = () => ways[Math.min(i++, ways.length - 1)];
  return e;
};
let r = mk(60, [{ limit: 60, confidence: 'confirmed' }, { limit: 60, confidence: 'confirmed' }, { limit: 40, confidence: 'confirmed' }]).checkLimitAhead(0, 0, 1e7);
ok(r && r.limit === 40 && r.ahead === 300, '27: 40 confirmed 300 m ahead of a 60 road');
r = mk(60, [{ limit: 60, confidence: 'confirmed' }, { limit: 40, confidence: 'estimate' }]).checkLimitAhead(0, 0, 1e7);
ok(r === null, '27: never from an estimate');
r = mk(null, [{ limit: 40, confidence: 'confirmed' }]).checkLimitAhead(0, 0, 1e7);
ok(r === null, '27: today\'s limit unknown: nothing');
r = mk(60, [{ limit: 50, confidence: 'confirmed' }]).checkLimitAhead(0, 0, 1e7);
ok(r && r.limit === 50, '27: 10 lower counts');
const e27 = mk(60, [{ limit: 40, confidence: 'confirmed' }]); e27.checkLimitAhead(0, 0, 1e7);
ok(e27.osmHeading === 90, '27: the heading preference is restored');

// 25: voice modes
const sp = new window.SpeechAssistant();
const said = []; sp.sayNow = (t) => said.push(t);
sp.setVoiceMode('alerts');
sp.speak('500 მეტრში მოუხვიეთ მარჯვნივ'); sp.speak('ყურადღება, სიჩქარის კამერა');
ok(said.length === 1 && /კამერა/.test(said[0]) && sp.voiceMode() === 'alerts', '25: alerts only: the camera is said, the turn is not');
sp.setVoiceMode('mute'); ok(sp.voiceMode() === 'mute' && sp.isMuted, '25: mute');
sp.setVoiceMode('all'); ok(sp.voiceMode() === 'all' && !sp.isMuted && !sp.alertsOnly, '25: back to everything');

// 35: connector filter
const CL = require('../charger-list.js');
ok(CL.plugOk('CCS2, GBT', 'eu') && !CL.plugOk('GBT', 'eu') && CL.plugOk('GBT, Type 1, Type 2', 'eu'), '35: EU = CCS2 / Type 2');
ok(CL.plugOk('CCS2, NACS', 'nacs') && !CL.plugOk('CCS2, GBT', 'nacs'), '35: NACS only for a US car');
ok(CL.plugOk('', 'eu') && CL.plugOk('GBT', 'all'), '35: unknown type / "all" passes');
const list = CL.buildList([{ lat: 41.7, lon: 44.8, type: 'GBT', power: '60 kW' }, { lat: 41.71, lon: 44.8, type: 'CCS2', power: '60 kW' }], { lat: 41.7, lng: 44.8 }, { plug: 'eu' });
ok(list.length === 1 && list[0].st.type === 'CCS2', '35: the drawer list follows the filter');

// 48: gusts and fog
const { WeatherEngine } = require('../weather.js');
const w = new WeatherEngine();
let a = w.alertsFor({ temp: 10, gustKmh: 72, visibilityM: 180 });
ok(a.some((x) => x.kind === 'wind') && a.some((x) => x.kind === 'fog' && /150|200/.test(x.text)), '48: gusts 72 and fog 180 m warned');
ok(w.alertsFor({ temp: 10, gustKmh: 75, visibilityM: 150 }).length === 0, '48: once per episode');
w.alertsFor({ temp: 10, gustKmh: 30, visibilityM: 2000 });
ok(w.alertsFor({ temp: 10, gustKmh: 65, visibilityM: 2000 }).length === 1, '48: again after it eased');
ok(/wind_gusts_10m,wind_direction_10m,visibility/.test(read('weather.js')), '48: same single weather request, 3 more fields');

// 24 + wiring
const dx = read('drive-extras.js');
ok(/ახალი მარშრუტი: " \+ \(dm > 0/.test(dx), '24: reroute delta toast');
ok(/id="speed-limit-ahead"/.test(read('index.html')), '27: the ahead chip exists');

// ---- group 2 ----
const RX = require('../route-extras.js');
// 36: charge calculator
let ce = RX.chargeEstimate(20, 80, 57.5, 120, 170, '0.85 ₾/kWh');
ok(ce && Math.abs(ce.kwh - 37.5) < 0.2 && ce.gel === 31.9 && ce.min > 15 && ce.min < 40, '36: 20→80 % at 120 kW: ~37.5 kWh, ~32 ₾, ' + (ce && ce.min) + ' min');
const ac = RX.chargeEstimate(20, 100, 57.5, 22, 170, '');
ok(ac && ac.min > 240 && ac.min < 270 && ac.gel === null, '36: AC capped at the car\'s 11 kW, no price -> no ₾');
ok(RX.chargeEstimate(85, 80, 57.5, 120) === null, '36: already above the target: nothing');
ok(RX.carPeakKw({ name: 'Model 3 RWD (2021-2023)', chemistry: 'LFP' }) === 170 && RX.carPeakKw({ name: 'Model 3 Long Range' }) === 250, '36: car peak from the model');
// 38: conditions
const cf = RX.conditionFactor(-5, 100, 20);
ok(Math.abs(cf.parts.temp - 0.3) < 0.01 && Math.abs(cf.parts.speed - 0.18) < 0.01 && Math.abs(cf.parts.wind - 0.12) < 0.01, '38: −5°, 100 km/h, 20 km/h head wind: +30 / +18 / +12 %');
ok(RX.conditionFactor(20, 60, 0).factor === 1, '38: mild, city speed, no wind: flat');
ok(RX.conditionFactor(15, 60, -20).parts.wind === -0.08, '38: tail wind gives back at most 8 %');
ok(Math.abs(RX.headwind(20, 0, 0) - 20) < 0.01 && Math.abs(RX.headwind(20, 180, 0) + 20) < 0.01, '38: wind from the north against a car going north = head wind');
// 54 + 47
const pth = RX.profilePath([500, 800, 1200, 900]);
ok(/^M0\.0 /.test(pth) && /Z$/.test(pth), '54: profile path');
let pt = RX.passText({ h: 2380 }, new Date(2026, 0, 5, 15, 40).getTime(), { temp: -6, snowCm: 1.2, gust: 65, visM: 200 });
ok(pt.bad && /2380 მ, ~15:40: −?-6° · ❄ 1.2 სმ\/სთ · 💨 65 კმ\/სთ · 🌫 200 მ/.test(pt.text), '47: pass text ' + pt.text);
ok(!RX.passText({ h: 1300 }, Date.now(), { temp: 8, snowCm: 0, gust: 20, visM: 20000 }).bad, '47: a mild pass is not flagged');
// 29: Latin-typed Georgian
const SU = require('../search.js');
ok(SU.latinToGeorgian('rustavelis gamziri') === 'რუსთაველის გამზირი' && SU.latinToGeorgian('kutaisi') === 'ქუთაისი', '29: rustavelis / kutaisi');
ok(SU.latinToGeorgian("ts'mindasameba") === 'წმინდასამება' && SU.latinToGeorgian('chavchavadze') === 'ჩავჩავაძე', '29: digraphs and ejectives');
ok(SU.latinToGeorgian('ბათუმი') === null && SU.matches('rustav', 'რუსთაველის გამზირი, თბილისი'), '29: local match through the transliteration');
// 28: roundabout exit / then
ok(RE.hudStreet({ exit: 2, streetName: 'ვაჟა-ფშაველა', then: 'მარცხნივ' }) === 'მე-2 გასასვლელი · ვაჟა-ფშაველა · ↳ შემდეგ მარცხნივ', '28: exit number + then');
ok(RE.hudStreet({ exit: 1, streetName: 'X' }).startsWith('1-ლი'), '28: 1-ლი');
// 55: stops
const q2 = RE.osrmQuery({ lat: 1, lng: 2 }, { lat: 5, lng: 6 }, false, 90, [{ lat: 3, lng: 4 }]);
ok(q2.startsWith('2,1;4,3;6,5?') && /bearings=90,45;;&/.test(q2), '55: stop in the OSRM query, one bearing slot per point');
const legs = [{ steps: [{ maneuver: { type: 'depart' } }, { maneuver: { type: 'arrive' } }] }, { steps: [{ maneuver: { type: 'depart' } }, { maneuver: { type: 'turn' } }, { maneuver: { type: 'arrive' } }] }];
const js = RE.joinLegs(legs);
ok(js.length === 4 && js[1]._stop && !js[3]._stop, '55: legs joined, the stop marked, the second depart dropped');
ok(/addStopToPreview/.test(read('route-extras.js')) && /window\.addStopToPreview = addStopToPreview/.test(read('app.js')), '55: the charger offer adds a stop');
ok(/filter\(\(v\) => !v\.done\)/.test(read('routing.js')), '55: a reroute keeps only the stops not reached');
// 33
ok(/movingMs >= 2 \* 3600e3/.test(read('drive-extras.js')), '33: break after 2 h of moving');

// ---- group 3 ----
// 30: sharp curves: 300 m straight north, a quarter circle of r = 40 m to the east, 300 m east
const pts = [];
const R0 = 6371000, dLat = (m) => m / R0 * 180 / Math.PI, dLng = (m, lat) => m / (R0 * Math.cos(lat * Math.PI / 180)) * 180 / Math.PI;
const lat0 = 41.7, lng0 = 44.8;
for (let y = 0; y <= 300; y += 10) pts.push([lat0 + dLat(y), lng0]);
for (let a = 0; a <= 90; a += 5) { const r = 40, rad = a * Math.PI / 180; pts.push([lat0 + dLat(300 + r * Math.sin(rad)), lng0 + dLng(r - r * Math.cos(rad), lat0)]); }
for (let x = 10; x <= 300; x += 10) pts.push([lat0 + dLat(340), lng0 + dLng(40 + x, lat0)]);
const cumc = [0]; for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i]; const dy = (b[0] - a[0]) * Math.PI / 180 * R0, dx = (b[1] - a[1]) * Math.PI / 180 * R0 * Math.cos(lat0 * Math.PI / 180); cumc.push(cumc[i - 1] + Math.hypot(dx, dy)); }
const cv = RE.sharpCurves(pts, cumc, [0, cumc[cumc.length - 1]]);
ok(cv.length === 1 && cv[0].atM > 280 && cv[0].atM < 380 && cv[0].vKmh <= 45, '30: one sharp curve found at ~' + (cv[0] && cv[0].atM) + ' m, safe ~' + (cv[0] && cv[0].vKmh) + ' km/h');
ok(RE.sharpCurves(pts, cumc, [320]).length === 0, '30: a curve at a maneuver is the turn itself: skipped');
const rc = Object.create(RE.prototype); rc.curves = [{ atM: 500, r: 40, vKmh: 40 }]; rc.curveWarned = new Set(); rc.say = () => {};
ok(rc.checkCurve(300, 80) && !rc.checkCurve(310, 80) && Object.assign(rc, { curveWarned: new Set() }).checkCurve(300, 50) === null, '30: 80 km/h 200 m before a 40 km/h curve: one warning; 50 km/h: none');
// 31
ok(RE.hudStreet({ atSignal: true, streetName: 'კოსტავა' }) === '🚦 შუქნიშანზე · კოსტავა', '31: turn at a traffic light');
vm.runInThisContext(read('traffic-signals.js'));
const TS = window.TrafficSignalsEngine && (window.TrafficSignalsEngine.TrafficSignalsEngine || window.TrafficSignalsEngine);
const ts = Object.create(TS.prototype); ts.tileLat = 0.05; ts.tileLng = 0.05; ts.tiles = new Map();
ts.tiles.set(ts.tileKey(...ts.tileIndex(41.7, 44.8)), { sigs: [{ lat: 41.7001, lon: 44.8 }] });
ok(ts.signalNear(41.7, 44.8, 30) && !ts.signalNear(41.701, 44.8, 30), '31: a light 11 m away counts, 110 m does not');
// 37 + 41
ok(RX.medianPrice([{ price: '0.85 ₾/kWh' }, { price: '0.65 ₾/kWh' }, { price: '0.75 ₾/kWh' }, { price: '' }]) === 0.75, '37: median DC price');
ok(RX.costText(9, 0.3, 0.8) === '🏠 ~3.0 ₾ · DC ~8.0 ₾' && RX.costText(9, NaN, null) === '', '37: trip cost text (with 10 % charging losses)');
// 44
vm.runInThisContext(read('battery.js'));
ok(['m3_hl_rwd', 'm3_hl_lr', 'm3_hl_perf', 'my_jn_rwd', 'my_jn_lr'].every((k) => window.TESLA_MODELS && window.TESLA_MODELS[k] && window.TESLA_MODELS[k].usableKwh > 50) && /value="my_jn_lr"/.test(read('index.html')), '44: Highland / Juniper in the model list');
// 45 + 46
ok(SL.hasBusLane({ 'lanes:bus': '1' }) && SL.hasBusLane({ 'bus:lanes': 'no|designated' }) && SL.hasBusLane({ busway: 'lane' }) && !SL.hasBusLane({ lanes: '2' }), '45: bus lane tags');
ok(SL.roadHazard('falling_rocks') === 'ქვაცვენა' && SL.roadHazard('xyz') === null, '46: hazard tags');
const wn = Object.create(SL.prototype); const notes = [];
wn.onWayNote = (n) => notes.push(n); wn.routeAhead = () => [{ lat: 0, lng: 0, ahead: 250 }];
let call = 0; wn.osmLookup = () => (call++ === 0 ? { id: 1, bus: true, name: 'X' } : { id: 2, haz: 'ქვაცვენა', name: 'Y' });
wn.checkWayNotes(0, 0, 30, 1e7); call = 0; wn.checkWayNotes(0, 0, 30, 1e7 + 6000);
ok(notes.length === 2 && notes[0].kind === 'bus' && notes[1].kind === 'hazard' && notes[1].ahead === 250, '45/46: bus lane here, falling rocks 250 m ahead');
call = 0; wn.checkWayNotes(0, 0, 30, 1e7 + 12000); call = 0; wn.checkWayNotes(0, 0, 30, 1e7 + 18000);
ok(notes.length === 2, '45/46: each road once per 15 min');
// 52
ok(RX.isAbroad('Kars, Türkiye') && RX.isAbroad('ერევანი, სომხეთი') && !RX.isAbroad('ბათუმი, საქართველო') && !RX.isAbroad('ვაკე'), '52: abroad from the address');
const lc = RX.lastChargerOnRoute(Array.from({ length: 101 }, (_, i) => [41.7 + i * 0.002, 44.8]), [{ lat: 41.75, lon: 44.801, name: 'A' }, { lat: 41.88, lon: 44.8005, name: 'B' }, { lat: 41.9, lon: 45.2, name: 'far' }]);
ok(lc && lc.st.name === 'B', '52: the last charger along the route');
// 40, 51, 53 wiring
const dx2 = read('drive-extras.js');
ok(/tempExact < 8/.test(dx2) && /tesla_nav_precond/.test(dx2), '40: precondition note for a DC charger in the cold, once per trip');
ok(/air-quality-api\.open-meteo\.com/.test(dx2) && /air-quality-api\.open-meteo\.com/.test(read('server.js')), '51: air quality (CSP allows it)');
ok(/function sosCard/.test(dx2) && /🆘 112/.test(dx2), '53: 112 card from the hazard menu');
ok(/if \(e\.key && e\.key\.length === 1\) return/.test(read('app.js')), '44: the key probe never records typed text');

// ---- group 4 ----
// 32: point along the route
const pr = Object.create(RE.prototype); pr.activeRoute = { coordinates: [[41.7, 44.8], [41.701, 44.8], [41.701, 44.802]] };
pr.cumDist = [0, 111, 111 + 166];
const p32 = pr.pointAtDistance(55.5);
ok(Math.abs(p32.lat - 41.7005) < 1e-6 && Math.abs(p32.heading) < 1, '32: half way up the first segment, heading north');
ok(Math.abs(pr.pointAtDistance(200).heading - 90) < 1 && pr.pointAtDistance(9999).lng === 44.802, '32: second segment heads east; clamped at the end');
ok(/tunnelRun\.kmh \/ 3\.6 \* dt/.test(read('app.js')) && /dt > 90/.test(read('app.js')) && /Math\.min\(2000/.test(read('app.js')), '32: tunnel mode ≤ 90 s / 2 km at the last speed');
// 34, 39, 43
const dx3 = read('drive-extras.js');
ok(/travelmode=walking/.test(dx3) && /distanceM\(from, dest\) < 60/.test(dx3), '34: walking QR when the place is 60+ m from the road');
ok(/f \* 0\.7 \+ f \* ratio \* 0\.3/.test(dx3) && /Math\.max\(0\.7, Math\.min\(1\.5/.test(dx3) && /consumptionCalibration\(\)/.test(read('route-extras.js')), '39: SoC ages with the trip, corrections calibrate the consumption (0.7–1.5)');
ok(/prefetchRoute\(coords, 30, 60\)/.test(dx3), '43: mountain pack on a 20+ km start while parked');
(async () => {
  const pk = Object.create(SL.prototype); pk.osmEnabled = true; pk.osmTiles = new Map(); pk.osmTileLat = 0.005; pk.osmTileLng = 0.007;
  const asked = []; pk.fetchTile = async (i, j) => { asked.push(i + ',' + j); return {}; };
  const line = Array.from({ length: 200 }, (_, i) => [41.7 + i * 0.001, 44.8]);   // ~22 km north
  const n = await pk.prefetchRoute(line, 5, 60, 0);
  ok(n === asked.length && n >= 9 && n <= 12, '43: ~5 km of route -> ' + n + ' limit tiles, each once');
  // 42
  vm.runInThisContext(read('chargers.js'));
  const CE = window.ChargersEngine, now = Date.UTC(2026, 11, 13, 12);
  ok(CE.reportText([{ t: now - 86400000 * 3, ok: true }, { t: now - 3600e3, ok: false, guest: true }], now) === '❌ არ მუშაობდა: დღეს (სტუმარი) · სულ 1/2 ✅', '42: dated report text');
  ok(CE.reportText([], now) === '', '42: no reports: nothing');
  // 49
  const D = (x) => new Date(x);
  ok(RX.isOpenAt('Mo-Fr 09:00-18:00; Sa 10:00-14:00', D('2026-12-14T10:00')) === true && RX.isOpenAt('Mo-Fr 09:00-18:00; Sa 10:00-14:00', D('2026-12-13T10:00')) === false, '49: weekday open, Sunday closed');
  ok(RX.isOpenAt('18:00-02:00', D('2026-12-14T01:00')) === true && RX.isOpenAt('24/7', D('2026-12-14T03:00')) === true, '49: past midnight, 24/7');
  ok(RX.isOpenAt('Mo-Su 08:00-20:00; PH off', D('2026-12-14T10:00')) === null, '49: unknown forms -> nothing shown');
  ok(/extratags=1/.test(read('server.js')), '49: Nominatim asked for opening_hours');
  // 50
  const srv = read('server.js');
  ok(/accountKey\(req\) !== 'master'\) return send\(403, \{ error: 'owner-only' \}\)/.test(srv) && /osmNotes\.n >= 5/.test(srv) && /OSM_NOTE_REASONS\[p\.reason\]/.test(srv), '50: OSM note: owner only, 5 a day, fixed reasons only');
  // review fixes
  ok(/querySelector\("\.popup-dest-btn"\)/.test(read('chargers.js')), 'fix: the popup route button is the route button (not a report button)');
  ok(/try \{ ageSoc\(trip\); \} catch \(_\) \{\}[\s\S]{0,80}trip = null; saveTrip\(\);/.test(dx3), 'fix: the battery % ages before the trip is cleared');
  const dr = Object.create(RE.prototype);
  ok(/!this\.arrivalFired && !this\.deadReckoning/.test(read('routing.js')) && /next - 30/.test(read('app.js')), 'fix: tunnel guesses never arrive, never pass the next maneuver');
  ok(/!response\.ok && opts\.heading != null/.test(read('routing.js')), 'fix: OSRM 400 for the heading -> retry without it');
  ok(/onViaDone/.test(read('app.js')) && /this\.onViaDone\(\)/.test(read('routing.js')), 'fix: a reached stop is saved (not restored after a reload)');
  const wn2 = Object.create(SL.prototype); const n2 = [];
  wn2.onWayNote = (n) => n2.push(n); wn2.routeAhead = () => [];
  let wid = 0; wn2.osmLookup = () => ({ id: ++wid, bus: true, name: 'რუსთაველის გამზირი' });
  for (let k = 0; k < 6; k++) wn2.checkWayNotes(0, 0, 30, 2e7 + k * 6000);
  ok(n2.length === 1, 'fix: one avenue split into many OSM ways warns once');
  ok(fs.existsSync(path.join(root, 'icon-192.png')) && fs.existsSync(path.join(root, 'icon-512.png')), 'fix: the app icons are there (precache needs them)');
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
})();

