// v3.10.159: code audit items 6-11 (speed-limit box prefilter, "limit ahead" at junctions, route redraw rate, calibration, CSS).
const fs = require('fs'), vm = require('vm');
global.window = {};
vm.runInThisContext(fs.readFileSync(__dirname + '/../routing.js', 'utf8'));
vm.runInThisContext(fs.readFileSync(__dirname + '/../speed-limit.js', 'utf8'));
const SL = window.SpeedLimitEngine, RE = window.RoutingEngine;
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const read = (f) => fs.readFileSync(__dirname + '/../' + f, 'utf8');

// ---- #6: the box prefilter gives the same answers as the full scan ----
const mk = () => { const e = Object.create(SL.prototype); e.osmEnabled = true; e.osmTiles = new Map(); e.osmTileLat = 0.005; e.osmTileLng = 0.007; e.osmMatchMeters = 22; e.osmHeading = null; return e; };
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const ways = [];
for (let n = 0; n < 400; n++) {
  let la = 41.700 + rnd() * 0.005, lo = 44.800 + rnd() * 0.007; const pts = [[la, lo]];
  const h = rnd() * 2 * Math.PI;
  for (let k = 0; k < 10; k++) { la += Math.cos(h) * 0.00008; lo += Math.sin(h) * 0.0001; pts.push([la, lo]); }
  ways.push({ id: n, highway: 'residential', maxspeed: String(20 + (n % 7) * 10), pts });
}
const e1 = mk(), e2 = mk();
const [ti, tj] = e1.tileIndex(41.7025, 44.8035);
e1.osmTiles.set(e1.tileKey(ti, tj), SL.prototype.buildTile.call(e1, { elements: [] }) && { ways: ways.map((w) => Object.assign({}, w)) });
e2.osmTiles.set(e2.tileKey(ti, tj), { ways: ways.map((w) => Object.assign({}, w)) });
// e2: the old behaviour (no box): every way's box covers the whole world
for (const w of e2.osmTiles.get(e2.tileKey(ti, tj)).ways) w.bb = [-90, -180, 90, 180];
let same = true, sameB = true, sameL = true;
for (let n = 0; n < 300; n++) {
  const la = 41.7001 + rnd() * 0.0048, lo = 44.8001 + rnd() * 0.0068, hd = rnd() * 360;
  if (e1.tileIndex(la, lo).join() !== [ti, tj].join()) continue;
  const a = e1.osmLookup(la, lo), b = e2.osmLookup(la, lo);
  if ((a && a.id) !== (b && b.id)) same = false;
  if (e1.getRoadBearing(la, lo, hd) !== e2.getRoadBearing(la, lo, hd)) sameB = false;
  if (e1.legalWayNear(la, lo, hd) !== e2.legalWayNear(la, lo, hd)) sameL = false;
}
ok(same && sameB && sameL, 'box prefilter: osmLookup / getRoadBearing / legalWayNear answer the same as the full scan (300 random points)');
ok(Array.isArray(SL.prototype.buildTile.call(mk(), { elements: [{ type: 'way', id: 1, tags: { highway: 'primary' }, geometry: [{ lat: 1, lon: 2 }, { lat: 3, lon: 1 }] }] }).ways[0].bb), 'buildTile stores each way\'s box');

// ---- #7: "lower limit ahead" keeps to the route's road (not a crossing street), and the distance is the real one ----
const lat = 41.7012;
function aheadCase(mainAfter) {
  const e = mk(); e.currentLimit = 60; e.osmHeading = 90;
  const A = { id: 1, maxspeed: '60', highway: 'primary', name: 'Main', pts: [[lat, 44.8001], [lat, 44.8040]] };
  const A2 = { id: 3, maxspeed: mainAfter, highway: 'primary', name: 'Main', pts: [[lat, 44.8040], [lat, 44.8069]] };
  const B = { id: 2, maxspeed: '40', highway: 'residential', name: 'Side', pts: [[41.7001, 44.8040], [lat, 44.8040], [41.7049, 44.8040]] };
  const [i, j] = e.tileIndex(lat, 44.804); e.osmTiles.set(e.tileKey(i, j), { ways: [B, A, A2] });
  const coords = [[lat, 44.8001], [lat, 44.8040], [lat, 44.8069]];
  const re = new RE(null); re.activeRoute = { coordinates: coords }; re.isNavigating = true;
  const cum = [0]; for (let k = 1; k < coords.length; k++) cum.push(cum[k - 1] + re.haversineMeters(coords[k - 1][0], coords[k - 1][1], coords[k][0], coords[k][1]));
  re.cumDist = cum; re.progressMeters = () => cum[1] - 180;   // 180 m before the junction
  e.routingEngine = re;
  return e.checkLimitAhead(lat, 44.8018, 1e7);
}
ok(aheadCase('60') === null, 'a 40 side street crossing 180 m ahead: no false "→40" (was "→40 · 100 მ")');
const real = aheadCase('40');
ok(real && real.limit === 40 && real.ahead === 200, 'the road itself drops to 40 after the junction: "→40 · 200 მ" (first check point past it)');

// ---- #8: our route lines are rebuilt at most every 1.5 s ----
(async () => {
  const sets = []; const src = { setData: (d) => sets.push(d) };
  const pts = []; for (let la = 41.70; la <= 41.72001; la += 0.0002) pts.push([44.80, la]);
  global.fetch = async () => ({ ok: true, json: async () => ({ routes: [{ distance: 2200, duration: 200, geometry: { coordinates: pts }, legs: [{ steps: [
    { maneuver: { type: 'depart', location: [44.80, 41.70] }, name: 'x', distance: 2200, duration: 200 },
    { maneuver: { type: 'arrive', location: [44.80, 41.72] }, name: 'x', distance: 0, duration: 0 }] }] }] }) });
  const e = new RE({ fitBounds() { }, removeLayer() { }, getSource: () => src }, null, null, { speak() { } }, null);
  e.onManeuverUpdate = () => { }; e.onSummaryUpdate = () => { };
  await e.calculateRoute({ lat: 41.70, lng: 44.80 }, { lat: 41.72, lng: 44.82 }, true);
  const realNow = Date.now; let clock = realNow();
  Date.now = () => clock;
  sets.length = 0;
  for (let s = 0; s < 10; s++) { clock += 1000; e.updateVehiclePosition({ lat: 41.70 + (s * 25) / 111139, lng: 44.80 }, 90, 0); }
  Date.now = realNow;
  ok(sets.length / 2 <= 6 && sets.length >= 2, '10 fixes at 90 km/h, 1 s apart: route redrawn ' + sets.length / 2 + ' times (was 10)');

  // ---- #10 / #11: calibration ignores a % typed after charging; the pulses animate only transform / opacity ----
  const dx = read('drive-extras.js');
  ok(/used > 0 && used <= 2 \* \(a\.from - a\.to\)/.test(dx), 'calibration: only a reading below the start % (after charging it is ignored)');
  const css = read('style.css');
  const kf = (n) => (css.match(new RegExp('@keyframes ' + n + ' \\{[\\s\\S]*?\\n\\}')) || [''])[0];
  ok(kf('pulse-overspeed') && !/box-shadow|border-color/.test(kf('pulse-overspeed')), 'overspeed pulse: transform only');
  ok(kf('pulse-banner') && /opacity/.test(kf('pulse-banner')) && !/border-color/.test(kf('pulse-banner')), 'signal banner pulse: opacity only');

  process.exitCode = fails ? 1 : 0;
  console.log(fails ? fails + ' audit 159 tests FAILED' : 'audit 159 tests passed');
})();
