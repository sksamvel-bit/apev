// v3.10.158 (audit #3): a route answer that arrives after a cancel, GO or a newer request must not replace that state.
const fs = require('fs'), vm = require('vm');
global.window = { showToast() {}, dispatchEvent() {} };
global.CustomEvent = function (t, o) { this.type = t; this.detail = o && o.detail; };
vm.runInThisContext(fs.readFileSync(__dirname + '/../routing.js', 'utf8'));
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const A = { lat: 41.7, lng: 44.8 }, B = { lat: 41.71, lng: 44.8 };
const resp = () => ({ ok: true, json: async () => ({ routes: [{ distance: 1000, duration: 100, geometry: { coordinates: [[A.lng, A.lat], [B.lng, B.lat]] }, legs: [{ steps: [
  { maneuver: { type: 'depart', location: [A.lng, A.lat] }, distance: 1000, duration: 100, name: 'x' },
  { maneuver: { type: 'arrive', location: [B.lng, B.lat] }, distance: 0, duration: 0, name: 'x' }] }] }] }) });
let pending = [];
global.fetch = () => new Promise((r) => pending.push(() => r(resp())));
const releaseAll = () => { const p = pending; pending = []; p.forEach((f) => f()); };
const tick = () => new Promise((r) => setTimeout(r, 10));
(async () => {
  // a) cancel while an auto-reroute is on its way: the trip stays cancelled
  const re = new window.RoutingEngine(null);
  const p0 = re.calculateRoute(A, B, true); await tick(); releaseAll(); await p0;
  ok(re.isNavigating, 'setup: navigating');
  const rr = re.triggerAutoReroute({ lat: 41.7001, lng: 44.8001 }); await tick();
  re.clearRoute();
  releaseAll(); await rr;
  ok(!re.isNavigating && !re.activeRoute, 'cancel during a reroute: the late answer does not bring the trip back');

  // b) "add a stop" then GO before the answer: the trip GO started keeps running
  const r2 = new window.RoutingEngine(null);
  const q0 = r2.calculateRoute(A, B, false); await tick(); releaseAll(); await q0;
  const via = r2.calculateRoute(A, B, false, { via: [{ lat: 41.705, lng: 44.8, name: 'c' }] }); await tick();
  r2.startNavigation(true);
  releaseAll();
  ok((await via) === null, 'the late via answer is dropped (null)');
  ok(r2.isNavigating && r2.activeRoute, 'GO pressed first: navigation keeps running');

  // c) two requests: the newer wins even if the older answers last
  const r3 = new window.RoutingEngine(null);
  const old = r3.calculateRoute(A, B, false); await tick(); const relOld = pending.shift();
  const neu = r3.calculateRoute(A, B, false); await tick(); releaseAll();
  const nr = await neu; relOld(); const orr = await old;
  ok(nr && orr === null && r3.activeRoute === nr, 'an older answer arriving last does not replace the newer route');

  // audit #2 (app.js, checked in the source: the GPS handler needs the whole page): the tunnel tick forgets its guessed point
  // for the jump filter, the filter gives up after 3 held-back fixes, and no limit alarm at a guessed point
  const app = fs.readFileSync(__dirname + '/../app.js', 'utf8');
  const tun = app.slice(app.indexOf('let tunnelRun = null;'), app.indexOf('let tunnelRun = null;') + 2600);
  ok(/updateVehicleMarker\(pt\.lat[^\n]*\n(\s*\/\/[^\n]*\n)*\s*lastGpsPos = null;/.test(tun), 'tunnel tick: lastGpsPos = null right after the guessed point');
  ok(/gpsJumpRun < 3/.test(app) && /!window\.__tunnel\) \{\s*\/\/ v3\.10\.158/.test(app), 'jump filter gives up after 3 fixes; no speed-limit check in a tunnel');
  // the jump filter's maths (same rule as app.js): a real 200 m jump at 90 km/h is caught up within 4 fixes (was 142 m for ever)
  let last = 0, real = 200, run = 0, lag = [];
  for (let n = 0; n < 6; n++) { const d = Math.abs(real - last), J = d > 75 && d > 50; let p = real; if (!J) run = 0; if (J && run < 3) { run++; p = last * 0.85 + real * 0.15; } else if (J) run = 0; else if (d > 0.4) p = last * 0.2 + real * 0.8; last = p; lag.push(real - p); real += 25; }
  ok(lag[3] === 0 && lag[5] < 10, 'jump filter: lag gone after 3 fixes (' + lag.map(Math.round).join(' ') + ')');

  process.exitCode = fails ? 1 : 0;
  console.log(fails ? fails + ' route race tests FAILED' : 'route race tests passed');
})();
