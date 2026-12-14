// v3.10.157: ideas 56-84 (built from scratch): pure parts and wiring.
const fs = require('fs'), vm = require('vm'), path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const ok = (c, m) => { if (!c) process.exitCode = 1; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const NE = require('../nav-extras.js');
const RX = require('../route-extras.js');
global.window = global.window || {};
vm.runInThisContext(read('speed-limit.js'));
vm.runInThisContext(read('traffic-signals.js'));
const SL = window.SpeedLimitEngine, TS = window.TrafficSignalsEngine;
const app = read('app.js'), css = read('style.css'), html = read('index.html'), srv = read('server.js'), gm = read('gmap.js'), sp = read('speech.js');

// 56: overspeed visible in Lite (static colours, no animation needed)
ok(/\.speed-limit-badge\.speeding \{ background: #dc2626; color: #ffffff;/.test(css) && /\.car-hud-stats\.overspeed \.speed-value \{ color: #f87171; \}/.test(css), '56: red disc + white digits, red speed number');
ok(/hud\.classList\.toggle\("overspeed", isOverspeeding\)/.test(read('speed-limit.js')), '56: the speed card is marked only when the state changes');

// 57: colour-blind safe route colours
ok(/strokeColor: "#e879f9"/.test(gm) && !/strokeColor: "#22c55e", strokeOpacity: 0\.85/.test(gm), '57: faster route magenta, not green');
ok(/strokeWeight: x\.speed === "TRAFFIC_JAM" \? 9 : 6/.test(gm), '57: a jam is a thicker line than slow traffic');

// 58: alert bar
ok(NE.alertIcon('ყურადღება, სიჩქარის კამერა') === '📷' && NE.alertIcon('ყურადღება, ყინული') === '❄️' && NE.alertIcon('ყურადღება, ცალმხრივი ქუჩაა') === '⛔', '58: icon by prompt');
ok(NE.alertWord('ყურადღება, სკოლის ზონა, შეანელეთ') === 'სკოლის ზონა, შეანელეთ', '58: the word without "ყურადღება"');
ok(sp.indexOf('window.NavExtras.flash(text)') > 0 && sp.indexOf('window.NavExtras.flash(text)') < sp.indexOf('if (this.isMuted) return;', sp.indexOf('speak(text, prio) {')), '58: shown before the mute check (also when muted)');

// 59: toast queue
ok(/\.tesla-toast\.warning \{/.test(css), '59: the warning type has a style');
const toastDuration = new Function(/function toastDuration\(message, duration\) \{[^}]*\}/.exec(app)[0] + '; return toastDuration;')();
ok(toastDuration('ok', 1500) === 2590 && toastDuration('x'.repeat(400), 3000) === 9000 && toastDuration('ab', 12000) === 12000, '59: duration by length (9 s cap), a longer one asked for is kept');
ok(/if \(nav0 && seen && now - seen < 10000\) return;/.test(app) && /toastQueue\.push\(item\)/.test(app), '59: the same text within 10 s is dropped; while navigating one at a time');

// 60 / 61
ok(NE.stepDist(1234) === '1.2 კმ' && NE.stepDist(12345) === '12 კმ' && NE.stepDist(437) === '450 მ' && NE.stepDist(123) === '120 მ' && NE.stepDist(3) === '10 მ', '60: stepped distance');
ok(NE.turnNowM(50) === 150 && NE.turnNowM(90) === 300, '61: turn-now 150 m in town, 300 m fast');
ok(/navHudEl\.classList\.toggle\("turn-now", now\)/.test(app) && /nav\.classList\.toggle\("turn-now", now\)/.test(gm), '61: both maps');

// 62
ok(/document\.documentElement\.classList\.toggle\("gps-stale", stale\)/.test(app) && /\.gps-stale \.maneuver-distance::before/.test(css), '62: stale GPS fades the numbers with "~"');

// 63 / 64
ok(/\.maneuver-road-name, html:not\(\.no157\) \.traffic-signal-alert, html:not\(\.no157\) #nav-hud \.hud-battery-row \{ font-size: 0\.95rem; \}/.test(css), '63: secondary text 0.95 rem');
ok(/html:not\(\.no157\) \.speed-limit-badge\.speeding/.test(css) && /\.alert-bar \{ position: fixed;/.test(css) && /classList\.add\("no157"\)/.test(read('nav-extras.js')), '?look157=0 switches the restyling off (new elements keep their base rules)');
ok(/body\.night-mode-active \.speed-limit-badge:not\(\.speeding\)[^{]*\{ background: #d1d5db; \}/.test(css), '64: dimmer limit disc at night');

// 65 / 66
ok(/function showResumeButton\(saved\)/.test(app) && /b\._t = setTimeout\(\(\) => \{ b\.hidden = true; \}, 6000\)/.test(app), '65: ↩ continue for 6 s after ✕');
ok((html.match(/class="modal-nav-chip" hidden/g) || []).length === 2, '66: next-turn chip in both windows');

// 67
ok(/data-size="xl"/.test(html) && /html\.txt-xl \.maneuver-distance/.test(css), '67: text size buttons + CSS');

// 68: GPS guard
{
  const g = NE.createGpsGuard();
  const t0 = 1e9;
  ok(g.accept({ t: t0, lat: 41.7, lng: 44.8, acc: 5 }), '68: first fix taken');
  ok(!g.accept({ t: t0 + 1000, lat: 41.7, lng: 44.8, acc: 90 }), '68: accuracy 90 m dropped');
  ok(!g.accept({ t: t0 + 2000, lat: 41.75, lng: 44.8, acc: 5 }), '68: 5.5 km jump in 2 s dropped');
  ok(g.accept({ t: t0 + 3000, lat: 41.7003, lng: 44.8, acc: 6 }), '68: a normal fix after it taken');
  const g2 = NE.createGpsGuard();
  g2.accept({ t: t0, lat: 41.7, lng: 44.8, acc: 5 });
  let taken = false;
  for (let k = 1; k <= 12; k++) if (g2.accept({ t: t0 + k * 1000, lat: 41.8, lng: 44.8, acc: 5 })) { taken = k; break; }
  ok(taken && taken <= 11, '68: drops at most ~10 s, then the new place is taken');
  ok(/if \(gpsGuard && !gpsGuard\.accept\(/.test(app), '68: applied before any use of the fix');
  const g3 = NE.createGpsGuard();
  ok(g3.accept({ t: t0, lat: 41.70, lng: 44.80, acc: 1500 }) && g3.accept({ t: t0 + 1000, lat: 41.707, lng: 44.80, acc: 5 }), '68 (review): a coarse first fix is not the reference, the precise one after it is taken');
}

// 69: one-way
ok(SL.oneway({ oneway: 'yes' }) === 1 && SL.oneway({ oneway: '-1' }) === -1 && SL.oneway({ junction: 'roundabout' }) === 1 && SL.oneway({ oneway: 'reversible' }) === 0 && SL.oneway({ highway: 'primary' }) === 0, '69: OSM oneway tag');
{
  const ww = NE.createWrongWay();
  const x = { wayId: 7, ow: 1, segBrg: 90, hdg: 268, kmh: 30, acc: 5 };
  ok(!ww.feed(x, 1) && !ww.feed(x, 2) && ww.feed(x, 3), '69: warned on the 3rd fix against the way');
  ok(!ww.feed(x, 4), '69: not again for the same way within 5 min');
  const w2 = NE.createWrongWay();
  ok(![1, 2, 3, 4].some((t) => w2.feed(Object.assign({}, x, { wayId: 8, acc: 15 }), t)), '69: poor accuracy never warns');
  ok(![1, 2, 3, 4].some((t) => w2.feed(Object.assign({}, x, { wayId: 9, hdg: 95 }), t)), '69: with the way: no warning');
  ok(![1, 2, 3, 4].some((t) => w2.feed(Object.assign({}, x, { wayId: 10, ow: -1, hdg: 270 }), t)), '69: oneway=-1 drives against the drawing');
}
{
  const e = Object.create(SL.prototype);
  e.osmEnabled = true; e.osmMatchMeters = 25; e.osmHeading = null; e.osmTiles = new Map();
  e.tileIndex = SL.prototype.tileIndex; e.tileKey = SL.prototype.tileKey; e.osmTileLat = 0.005; e.osmTileLng = 0.005;
  const tile = e.buildTile({ elements: [{ type: 'way', id: 5, tags: { highway: 'residential', oneway: 'yes' }, geometry: [{ lat: 41.7001, lon: 44.8001 }, { lat: 41.7001, lon: 44.8019 }] }] });
  const [i, j] = e.tileIndex(41.7001, 44.801);
  e.osmTiles.set(e.tileKey(i, j), tile);
  const w = e.osmLookup(41.7001, 44.801);
  ok(w && w.ow === 1 && Math.abs(w.segBrg - 90) < 1, '69: osmLookup gives oneway + segment bearing (east)');
  ok(!e.legalWayNear(41.7001, 44.801, 270, 35), '69: westbound on a single eastbound one-way: no legal way');
  tile.ways.push(e.buildTile({ elements: [{ type: 'way', id: 6, tags: { highway: 'primary', oneway: 'yes' }, geometry: [{ lat: 41.70018, lon: 44.8019 }, { lat: 41.70018, lon: 44.8001 }] }] }).ways[0]);
  ok(e.legalWayNear(41.7001, 44.801, 270, 35), '69 (review): divided road: the westbound carriageway 9 m away -> no warning');
  ok(!NE.createWrongWay().feed({ wayId: 1, ow: 1, segBrg: null, hdg: 180, kmh: 30, acc: 5 }), '69 (review): a missing segment bearing is not north');
}

// 70 / 72 / 71: hazards
ok(NE.isSchoolTime(new Date(2026, 9, 14, 10, 0)) && !NE.isSchoolTime(new Date(2026, 9, 17, 10, 0)) && !NE.isSchoolTime(new Date(2026, 6, 15, 10, 0)) && !NE.isSchoolTime(new Date(2026, 9, 14, 16, 0)), '70: school only Mon-Fri 08-15 in the school year');
{
  const L = [{ kind: 'school' }, { kind: 'xwalk' }, { kind: 'bump' }];
  const r = NE.filterHazards(L, { date: new Date(2026, 9, 17, 22, 0), kmh: 45, dark: true, xwalk: true }).map((h) => h.kind).join();
  ok(r === 'xwalk,bump', '72: Saturday night 45 km/h: crossing yes, school no');
  ok(NE.filterHazards(L, { date: new Date(2026, 9, 17, 22, 0), kmh: 25, dark: true, xwalk: true }).every((h) => h.kind !== 'xwalk'), '72: not below 30 km/h');
}
{
  const q = TS.tileQuery({ s: 41.7, w: 44.8, n: 41.705, e: 44.805 });
  ok(/node\[highway=crossing\]\[crossing!~"\^\(traffic_signals\|no\)\$"\]\(41\.70000,44\.80000,41\.70500,44\.80500\);out 300;$/.test(q), '72: crossings in their own output (cap 300)');
  const re = eval(/const OVERPASS_HAZ_RE = (\/.*\/);/.exec(srv)[1]);
  ok(re.test(q) && re.test(q.replace(/node\[highway=crossing\][^;]*;out 300;$/, '')), '72: the server accepts the new and the old tile query');
  const t = new TS({ autoLoad: false, fetchFn: () => Promise.reject(new Error('no')) });
  const tile = t.buildTile({ elements: [{ lat: 41.7, lon: 44.8, tags: { highway: 'crossing', crossing: 'uncontrolled' } }, { lat: 41.71, lon: 44.81, tags: { highway: 'traffic_signals' } }] });
  ok(tile.haz.length === 1 && tile.haz[0].kind === 'xwalk' && tile.sigs.length === 1 && tile.xw === 1, '72: a crossing is a hazard, not a light');
}
ok(/h\.kind === "bump" && \(S\.lastKmh \|\| 0\) < 25/.test(gm), '71: bump chime only from 25 km/h (Google mode)');
ok(/hit\.h\.type === "police" && cams\.some/.test(read('drive-extras.js')), '71: police next to a fixed camera: no second voice');
ok(/!\/მოუხვიეთ\|შეუხვიეთ/.test(sp) && /Date\.now\(\) - \(this\.lastInfoAt \|\| 0\) < 8000/.test(sp), '71: one info line per 8 s in town, turn prompts never dropped');

// 73
{
  const now = new Date(2026, 11, 14, 8, 30).getTime();   // Monday
  const day = (d, h) => new Date(2026, 11, d, h, 10).getTime();
  const trip = (d, h) => ({ start: day(d, h), from: [41.700, 44.800], to: [41.750, 44.850] });
  const places = [{ lat: 41.7501, lng: 44.8502, label: 'work' }, { lat: 41.6, lng: 44.7, label: 'other' }];
  const pr = NE.predictDest([trip(8, 8), trip(9, 8), trip(10, 9)], now, { lat: 41.7002, lng: 44.8 }, places);
  ok(pr && pr.place.label === 'work' && pr.n === 3, '73: 3 weekday trips at this hour -> work');
  ok(!NE.predictDest([trip(8, 8), trip(9, 8), trip(13, 8)], now, { lat: 41.7002, lng: 44.8 }, places), '73: a Sunday trip does not count for a Monday');
  ok(!NE.predictDest([trip(8, 8), trip(9, 8)], now, { lat: 41.7002, lng: 44.8 }, places), '73: fewer than 3 trips: nothing');
}

// 74
{
  const route = [[41.70, 44.80], [41.70, 44.82], [41.72, 44.82]];
  ok(NE.countNear(route, [{ lat: 41.7001, lon: 44.81 }, { lat: 41.71, lon: 44.81 }, { lat: 41.71, lon: 44.8201 }], 30) === 2, '74: cameras on the route counted');
  ok(NE.briefing({ cams: 3, haz: 1, up: 420, turns: 14 }) === '📷 3 · ⚠️ 1 · ⛰ +420 მ · 14 მოხვევა' && NE.briefing({ cams: 0, haz: 0, up: 10, turns: 0 }) === '', '74: briefing line');
  ok(NE.countTurns([{ icon: 'straight' }, { icon: 'turn-left' }, { icon: 'roundabout' }, { icon: 'arrive' }, { icon: 'u-turn' }]) === 3, '74: turns counted');
  ok(NE.altLabel({ durSec: 1440, distM: 20000, cams: 1 }, { durSec: 1260, distM: 26000, cams: 3 }) === '24 წთ · +3 წთ · −6 კმ · 2 ნაკლები 📷', '74: alternative label');
}

// 75
ok(/function toggleStar\(it\)/.test(app) && /l\.length >= 10/.test(app) && /function cleanStars\(list\)/.test(srv) && /Array\.isArray\(p\.stars\) \? cleanStars\(p\.stars\) : \(cur\.stars \|\| \[\]\)/.test(srv), '75: stars, max 10, synced; an old page keeps them');
ok(/currentSpeedKmhForLock \|\| 0\) > 5\) \{ showToast\("წაშლა მხოლოდ გაჩერებისას"/.test(app), '75: a recent is deleted only when parked');

// 76
ok(/id="input-backseat"/.test(html) && /t < 24 && t > 0/.test(read('nav-extras.js')), '76: back-seat reminder opt-in, ≥24° or ≤0°');

// 77 / 78
{
  // a 300 km straight road east, chargers at 60, 150, 220 km
  const route = []; for (let k = 0; k <= 300; k++) route.push([41.7, 44.0 + k * (1 / 83.0)]);
  const at = (km, kw, name) => ({ lat: 41.7, lon: 44.0 + km / 83.0, power: kw + ' kW', name });
  const ch = [at(60, 50, 'A'), at(150, 150, 'B'), at(220, 60, 'C'), at(100, 22, 'AC')];
  const o = { socNow: 70, usable: 60, per100: 16, extra: 0, target: 15, mode: 'few' };
  const p = NE.planCharges(route, ch, o);
  ok(p.ok && p.stops.length === 1 && p.stops[0].st.name === 'C' && p.stops[0].arrive >= 8, '77 few: one stop, the farthest reachable (C)');
  ok(p.stops[0].to <= 80 && p.stops[0].to >= Math.ceil((300 - p.stops[0].alongKm) * 0.16 / 60 * 100 + 15), '77: charges to what the rest needs + target');
  const f = NE.planCharges(route, ch, Object.assign({}, o, { mode: 'fast' }));
  ok(f.ok && f.stops[0].st.name === 'B', '77 fast: the most powerful in the far half of the reach (B)');
  ok(!NE.planCharges(route, [], o).ok, '77: no chargers: not ok');
  ok(NE.planCharges(route, ch, Object.assign({}, o, { socNow: 99 })).stops.length === 0, '77: enough battery: no stop');
  ok(NE.chargeHere(40, 100, 16, 60, 15) === Math.ceil(100 * 0.16 / 60 * 100 + 20) && NE.chargeHere(90, 50, 16, 60, 15) === null, '78: charge-to % for the rest + target + 5');
}

// 79 / 80
ok(NE.acKw(22, 'eu') === 11 && NE.acKw(22, 'us') === 7 && NE.acKw(7, 'eu') === 7, '79/80: AC rate by car origin');
{
  const e11 = RX.chargeEstimate(20, 80, 60, 22, 170, '', 11), e7 = RX.chargeEstimate(20, 80, 60, 22, 170, '', 7);
  ok(e7.min > e11.min * 1.5, '80: a US car charges slower on AC');
}
ok(NE.isHotel({ name: 'მესტია, სასტუმრო ფოსტა' }) && NE.isHotel({ name: 'Georgian Palace Hotel' }) && !NE.isHotel({ name: 'Gori Rustaveli 5' }), '79: hotel chargers recognised');
ok(NE.chargerNotes({ name: 'Hotel X', type: 'CCS2', power: '50 kW' }, 'us', 'cws').join('|') === '🏨 სასტუმროს დამტენი: ალბათ მხოლოდ სტუმრებისთვის (წინასწარ დარეკე)|🇺🇸 აშშ-ის მანქანას CCS2 ადაპტერი სჭირდება (თუ მანქანა მას უჭერს მხარს)|☕ WC 🛒 200 მ-ში (OSM)', '79/80/83: popup notes');

// 81
{
  const route = []; for (let k = 0; k <= 200; k++) route.push([41.7, 44.0 + k * (1 / 83.0)]);
  const at = (km, kw) => ({ lat: 41.7, lon: 44.0 + km / 83.0, power: kw + ' kW', name: 'S' + km });
  const ds = NE.desertStretches(route, [at(30, 50), at(150, 50), at(100, 22)]);
  ok(ds.length === 1 && ds[0].km >= 118 && ds[0].km <= 122 && ds[0].fromName === 'S30', '81: 120 km gap found (an AC charger does not count)');
  ok(NE.desertStretches(route.slice(0, 50), []).length === 0, '81: a short route: nothing');
}

// 82
ok(NE.loadFactor({ box: true, pax: 2 }) === 0.15 && NE.loadFactor({ trailer: true }) === 0.35 && NE.loadFactor({}) === 0, '82: load factor');
ok(/cond\.parts\.load = lf/.test(read('route-extras.js')), '82: used in the route estimate');

// 83: server amenities
{
  const S = require('../server.js');
  const pts = S.amenityPoints([{ lat: 41.7, lng: 44.8, power: '50 kW' }, { lat: 41.7, lng: 44.8, power: '120 kW' }, { lat: 41.8, lng: 44.9, power: '22 kW' }]);
  ok(pts.size === 1 && pts.has('41.7000,44.8000'), '83: DC chargers only, unique');
  ok(/^\[out:json\]\[timeout:90\];\(nwr\(around:200,41\.70000,44\.80000\)/.test(S.amenityQuery(pts)), '83: one Overpass query');
  const m = S.amenityMap(pts, [{ lat: 41.7005, lon: 44.8, tags: { amenity: 'cafe' } }, { center: { lat: 41.7, lon: 44.8012 }, tags: { shop: 'supermarket' } }, { lat: 41.71, lon: 44.8, tags: { amenity: 'toilets' } }]);
  ok(m['41.7000,44.8000'] === 'cs', '83: cafe + shop within 200 m, toilets 1.1 km away not');
  ok(/pathname === '\/api\/charger-amenities'/.test(srv) && !/AMEN[\s\S]{0,400}extraWriteAllowed/.test(srv), '83: endpoint, file cache only (no Upstash write)');
  if (S.server && S.server.close) try { S.server.close(); } catch (_) {}
}

// 84
ok(/ტრაბზონ/.test(NE.borderNotes('Trabzon, Türkiye')) && /Plug\.am/.test(NE.borderNotes('Yerevan, Armenia')) && NE.borderNotes('Tbilisi, საქართველო') === '', '84: border notes');

// wiring
ok(/'nav-extras\.js'/.test(srv) && /nav-extras\.js\?v=/.test(html) && html.indexOf('nav-extras.js') < html.indexOf('app.js?v=') && /\/nav-extras\.js\?v=/.test(read('sw.js')), 'nav-extras.js whitelisted, loaded before app.js, precached');
