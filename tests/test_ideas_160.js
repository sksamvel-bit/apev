// v3.10.160: ideas 85-104 (smooth Google glide, voice fixes, OSRM steps, prompt tiers, off-route while standing, cameras,
// overspeed hysteresis, toasts, battery estimate on the Google map, audit caps / pairing limit).
const fs = require('fs'), vm = require('vm');
let fails = 0; process.on('exit', () => { if (fails) process.exitCode = 1; });
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const read = (f) => fs.readFileSync(__dirname + '/../' + f, 'utf8');

const G = require('../gmap.js');
const U = require('../map-gl.js');
const TA = require('../turn-audio.js');
const { SpeechAssistant } = require('../speech.js');
const SC = require('../speed-cameras.js');

// ---- 86: the glide's heading through a bend changes a little every frame (no steps at the line's vertices) ----
{
  // a 90 deg bend made of 10 m segments: north 200 m, then east 200 m
  const coords = [], o = { lat: 41.7, lng: 44.8 };
  for (let k = 0; k <= 20; k++) coords.push({ lat: o.lat + k * 10 / 111320, lng: o.lng });
  const c0 = coords[coords.length - 1];
  for (let k = 1; k <= 20; k++) coords.push({ lat: c0.lat, lng: c0.lng + k * 10 / (111320 * Math.cos(c0.lat * Math.PI / 180)) });
  const cum = G.routeCum(coords);
  const run = (glide) => {
    const hs = [];
    let t = 0;
    for (let s = 0; s < 14; s++) {
      const along = 120 + s * 10;   // 10 m/s along the line, one fix per second
      const p = G.pointAlong(coords, cum, along, 0);
      glide.setFix({ lat: p.lat, lng: p.lng, headingDeg: p.bearing, speedMs: 10 }, t, { coords, cum, along });
      for (let f = 0; f < 20; f++) { t += 50; const r = glide.frame(t, 50); hs.push(r.heading); }
    }
    return hs;
  };
  const hs = run(G.createCarGlide(U));
  let maxStep = 0;
  for (let k = 1; k < hs.length; k++) maxStep = Math.max(maxStep, Math.abs(U.shortestDelta(hs[k], hs[k - 1])));
  const end = hs[hs.length - 1];
  ok(maxStep < 6 && Math.abs(U.shortestDelta(end, 90)) < 5, '86: through a 90 deg bend the heading moves < 6 deg per 50 ms frame and ends east (max step ' + maxStep.toFixed(1) + ', end ' + end.toFixed(0) + ')');
  // off the route: the turn rate carries the heading on between fixes
  const g2 = G.createCarGlide(U);
  g2.setFix({ lat: 41.7, lng: 44.8, headingDeg: 0, speedMs: 10 }, 0);
  for (let f = 1; f <= 20; f++) g2.frame(f * 50, 50);
  g2.setFix({ lat: 41.7001, lng: 44.8, headingDeg: 20, speedMs: 10 }, 1000);
  let r2 = null;
  for (let f = 1; f <= 20; f++) r2 = g2.frame(1000 + f * 50, 50);
  ok(r2.heading > 20 && r2.heading < 50, '86: off the route, turning 20 deg/s: a second after the fix the heading is past 20 (' + r2.heading.toFixed(1) + ')');
}

// ---- 85, 87, 89: the fix's own time, the zoom ease, the 1 s poll ----
{
  const src = read('gmap.js'), app = read('app.js');
  ok(/const fixT = isFinite\(fix\.t\) \? fix\.t : performance\.now\(\);/.test(src) && /S\.glide\.setFix\(fix, fixT\)/.test(src) && /window\.__onCarFix = \(\) =>/.test(src) && /setInterval\(syncCar, 1000\)/.test(src), '85/89: the glide starts from the fix time, app.js hands fixes over at once, the poll is 1 s');
  ok(/t: now \};[^\n]*\n\s*if \(typeof window\.__onCarFix === "function"\)/.test(app), '85: app.js stamps __carFix with its arrival time and calls __onCarFix');
  ok(/function easedZoom\(now\)/.test(src) && /moveCamera\(zStep != null \? \{ center, heading: f\.heading, zoom: zStep \}/.test(src) && /S\.noZoomEase = \/\[\?&\]gzoomease=0/.test(src), '87: the auto zoom eases inside the camera move (?gzoomease=0 = old step)');
}

// ---- 88: lighter GPS callback ----
{
  const app = read('app.js');
  ok(/Math\.abs\(shortestAngleDiff\(hs, savedHeadingVal\)\) >= 5/.test(app) && /lvl === gpsQualityShown/.test(app) && /setTimeout\(\(\) => \{\n\s*checkSpeedCameras\(\{ lat, lng \}, speed\);/.test(app), '88: heading saved on 5 deg / 10 s, GPS dot only on a change, checks after the arrow');
  ok(/rel="preconnect" href="https:\/\/maps\.googleapis\.com"/.test(read('index.html')), '90: preconnect to Google Maps');
}

// ---- 91: "then" never chooses the clip or the chime ----
{
  const ta = new TA.TurnAudioEngine({ basePath: '/a/' });
  const u = ta.resolveAudio('200 მეტრში, შეუხვიეთ მარჯვნივ რუსთაველზე, შემდეგ მარცხნივ');
  ok(u.length && /turn_right/.test(u.join()), '91: right turn + "then left" plays the right clip: ' + u.join());
  const u2 = ta.resolveAudio('მოუხვიეთ მარცხნივ, შემდეგ წრეზე');
  ok(u2.length === 1 && /turn_left/.test(u2[0]), '91: left turn + "then roundabout" plays the left clip: ' + u2.join());
  ok(TA.thenHead('ა, შემდეგ ბ') === 'ა', '91: thenHead');
}

// ---- 92: a line that plays nothing holds the voice only for the chime ----
{
  const sa = new SpeechAssistant({ turnAudio: { play: () => false } });
  sa.playChime = () => {};
  const t0 = Date.now();
  sa.speak('ყურადღება, სიჩქარის კამერა 300 მეტრში');
  ok(sa.busyUntil - t0 <= 800, '92: a camera line with no clip holds the voice <= 0.8 s (' + (sa.busyUntil - t0) + ' ms)');
  sa.speak('200 მეტრში, მოუხვიეთ მარჯვნივ');
  ok(sa.pending && sa.pending.text === '200 მეტრში, მოუხვიეთ მარჯვნივ', '92: the turn prompt waits only that long');
  clearTimeout(sa.pendingTimer);
}

// ---- 93, 98: OSRM steps as Google-style steps ----
{
  ok(/steps=true/.test(G.osrmUrl('https://r/', { lat: 1, lng: 2 }, { lat: 3, lng: 4 })), '93: OSRM fallback asks for steps');
  ok(G.osrmManeuver('turn', 'slight left') === 'TURN_SLIGHT_LEFT' && G.osrmManeuver('turn', 'sharp right') === 'TURN_SHARP_RIGHT' && G.osrmManeuver('fork', 'left') === 'FORK_LEFT' &&
    G.osrmManeuver('roundabout', 'right') === 'ROUNDABOUT_RIGHT' && G.osrmManeuver('continue', 'uturn') === 'UTURN_LEFT' && G.osrmManeuver('new name', 'straight') === 'STRAIGHT', '93/98: OSRM maneuvers map to Google names');
  const legs = [{ steps: [
    { maneuver: { type: 'depart', location: [44.8, 41.7] }, name: 'A', distance: 100 },
    { maneuver: { type: 'turn', modifier: 'right', location: [44.801, 41.701] }, name: 'რუსთაველის გამზ.', distance: 300 },
    { maneuver: { type: 'new name', modifier: 'straight', location: [44.802, 41.702] }, name: 'B', distance: 50 },
    { maneuver: { type: 'turn', modifier: 'slight left', location: [44.803, 41.703] }, name: '', distance: 80 },
    { maneuver: { type: 'arrive', location: [44.804, 41.704] }, name: '', distance: 0 }] }];
  const st = G.osrmSteps(legs);
  ok(st.length === 2 && st[0].maneuver === 'TURN_RIGHT' && st[0].text === 'მოუხვიეთ მარჯვნივ: რუსთაველის გამზ.' && st[0].loc.lat === 41.701 && st[1].text === 'ოდნავ მარცხნივ', '93: steps for the banner/voice (start, "new name" and arrival left out): ' + JSON.stringify(st.map((s) => s.text)));
  const ta = new TA.TurnAudioEngine({ basePath: '/a/' });
  ok(/in_200m_turn_right/.test(ta.resolveAudio('200 მეტრში, ' + st[0].text).join()), '93: the OSRM step text plays the recorded clip');
  ok(G.maneuverIcon('TURN_SLIGHT_LEFT').d !== G.maneuverIcon('TURN_LEFT').d, '98: slight and full turns have different arrows');
  ok(/function turnIconSvg\(maneuver\)/.test(read('app.js')) && /maneuver: typeof window !== "undefined" && window\.GMapMode/.test(read('routing.js')), '98: our map uses the Google arrows');
}

// ---- 94: tiers by speed, no "keep straight" prompts ----
{
  ok(G.voiceTiers(110).join() === '800,500,200' && G.voiceTiers(80).join() === '800,300,100' && G.voiceTiers(50).join() === '500,200,50' && G.voiceTiers(20).join() === '300,100,50', '94: prompt distances by speed');
  const vc = G.createVoiceCues();
  ok(vc.update(1, { text: 'იარეთ პირდაპირ', maneuver: 'STRAIGHT' }, 450, 50) === null && vc.update(1, { text: 'გზა', maneuver: 'NAME_CHANGE' }, 190, 50) === null, '94: STRAIGHT / NAME_CHANGE steps are not spoken');
  const v2 = G.createVoiceCues(), said = [];
  for (let d = 1200; d >= 0; d -= 30) { const t = v2.update(1, { text: 'მოუხვიეთ მარჯვნივ', maneuver: 'TURN_RIGHT' }, d, 110); if (t) said.push(t); }
  ok(said.length === 3 && said[2] === 'მოუხვიეთ მარჯვნივ' && /^(780|790|800) მეტრში/.test(said[0]), '94: at 110 km/h 800 / 500 / 200 m: ' + JSON.stringify(said));
}

// ---- 95, 96: off-route only while moving; a resumed trip starts quietly ----
{
  ok(G.offRouteCounts(3) === false && G.offRouteCounts(8) === true, '95: off-route counts from 8 km/h');
  const src = read('gmap.js'), rt = read('routing.js');
  ok(/offRouteCounts\(S\.lastKmh\) && S\.offRouteTracker\.update/.test(src) && /minDeviation > 38 && !\(typeof speedKmh === "number" && speedKmh < 8\)/.test(rt), '95: both maps skip the count while standing');
  ok(/startNavigation\(\{ resumed: true \}\)/.test(src) && /if \(!resumed\) speak\("მარშრუტი დაწყებულია\."/.test(src) && /if \(!resumed && \(S\.lastKmh \|\| 0\) < 5\) enterOverview/.test(src), '96: a resumed trip: no start voice, no weather line, no zoom-out');
}

// ---- 97, 100, 101: sizes and hints (CSS only, behind ?look160=0) ----
{
  const css = read('style.css'), ne = read('nav-extras.js');
  ok(/html:not\(\.no160\) \.gmap-nav-icon \{ width: 52px; height: 52px; \}/.test(css) && /html:not\(\.no160\) body\.gmap-navigating \.top-bar \.weather-chip/.test(css) && !/backdrop-filter/.test(css.slice(css.indexOf('v3.10.160 (ideas 85-104)'))), '97/100: bigger banner, chips hidden while navigating, no blur');
  ok(/if \(off\("look160"\)\) document\.documentElement\.classList\.add\("no160"\)/.test(ne) && /if \(n >= 2\) return;/.test(ne) && /currentSpeedKmhForLock \|\| 0\) >= 3\) return;/.test(ne), '101: hints only parked, at most twice each; ?look160=0 switch');
}

// ---- 102: toasts ----
{
  const app = read('app.js');
  ok(/\(window\.currentSpeedKmhForLock \|\| 0\) > 5\);/.test(app) && /function toastRank\(item\)/.test(app) && /toastQueue\.unshift\(toastShown\.item\)/.test(app) && /holdToastUntilStopped\(message, type, duration, 0, false\)/.test(app), '102: free driving counts, safety rank, pushed-off warning comes back, tap toasts wait for a stop');
}

// ---- 103: cameras by time and not beside; overspeed hysteresis (in test_speed_limit_osm.js) ----
{
  ok(SC.warnDistanceFor(40) === 150 && SC.warnDistanceFor(110) === 306 && SC.warnDistanceFor(200) === 450, '103: warning ~10 s ahead, 150-450 m');
  const pos = { lat: 41.7, lng: 44.8 };
  const par = { id: 1, lat: 41.7 + 300 / 111320, lon: 44.8 + 120 / (111320 * Math.cos(41.7 * Math.PI / 180)), dir: null };   // 300 m ahead, 120 m to the side
  const ours = { id: 2, lat: 41.7 + 300 / 111320, lon: 44.8 + 10 / (111320 * Math.cos(41.7 * Math.PI / 180)), dir: null };
  ok(SC.findAhead([par, ours], pos, 0, 400, 30, 35).map((h) => h.cam.id).join() === '2', '103: a camera on a parallel street (120 m aside) is not ours');
}

// ---- 104: battery ----
{
  const be = { currentSoC: 80, getModelConfig: () => ({ usableKwh: 75, consumptionPer100Km: 15 }) };
  global.window = global.window || {};
  vm.runInThisContext(read('routing.js'));
  const RE = window.RoutingEngine;
  const bi = { arrivalSoC: 60, energyKwh: '15.0', factor: 1.2, status: 'ok' };
  const c = RE.carryBattery(bi, 50, 60, be);   // 10 km more than was left: 10 x 0.15 x 1.2 = 1.8 kWh = 2.4 %
  ok(c && c.arrivalSoC === 58 && c.energyKwh === '16.8', '104: a reroute only adds the extra km to the arrival % (' + (c && c.arrivalSoC) + ')');
  ok(G.socPlanStart(80, 0.2, 100).arrive === 60 && G.socPlanReroute({ soc: 80, arrive: 60 }, 0.2, 40, 50).arrive === 58 && G.socPlanSoc({ soc: 80, arrive: 60 }, 70).arrive === 50, '104: the Google map plan: start, reroute, a typed %');
  vm.runInThisContext(read('battery.js').replace(/localStorage\./g, '({getItem(){return null},setItem(){}}).'));
  ok(window.BatteryEngine.statusOf(12) === 'low' && window.BatteryEngine.statusOf(4) === 'critical' && window.BatteryEngine.statusOf(40) === 'ok', '104: one status rule');
  ok(/status: st, startSoC: be\.currentSoC/.test(read('route-extras.js')) && /data-soc="\$\{v\}"/.test(read('app.js')) && /env: tripEnv\(\)/.test(read('drive-extras.js')), '104: route card colour follows the %, one-tap % row, the aged % keeps the route factor');
}

// ---- audit: caps clamped, pairing limit per address first ----
{
  const sv = read('server.js');
  const m = sv.match(/function clampDayCap[^\n]*\n[^\n]*\n/);
  const ctx = {}; vm.runInNewContext(m[0], ctx);
  ok(ctx.clampDayCap(40000, 5000) === 161 && ctx.clampMonthCap(40000, 5000) === 4000 && ctx.clampDayCap(100, 5000) === 100, 'audit: an env cap above the free tier is clamped');
  const p = sv.slice(sv.indexOf('const pairTries = new Map();'), sv.indexOf('return false;\n}', sv.indexOf('function pairTriesLimited')) + 16);
  const c2 = { Date, Map }; vm.runInNewContext(p + '; this.lim = pairTriesLimited;', c2);
  let blocked = 0; for (let k = 0; k < 400; k++) if (c2.lim('1.1.1.1')) blocked++;
  ok(blocked === 390 && c2.lim('2.2.2.2') === false, 'audit: one address over its limit does not lock pairing for others');
  ok(/console\.log\('\[ip\] x-forwarded-for entries='/.test(sv), 'audit: proxy headers are logged once (no addresses) to verify the XFF rule on Render');
}
