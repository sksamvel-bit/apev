// GPS 0–100 / 400 m timer (accel-timer.js, v3.10.153, ?accel=1). Pure state machine against simulated 1 Hz fixes.
const fs = require('fs');
const path = require('path');
const { AccelTimer, distanceM } = require('../accel-timer.js');

let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const mem = () => { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, _m: m }; };

// a car on a straight line north; constant acceleration a (m/s²) from launch time L (s), fixes every dt s starting at 0
function drive(timer, { a = 5.5, L = 3.4, dt = 1, until = 30, lift = null } = {}) {
  const lat0 = 41.7, lng0 = 44.8;
  let last = null;
  for (let t = 0; t <= until + 1e-9; t += dt) {
    let v = 0, s = 0;
    if (t > L) { const u = t - L; v = a * u; s = 0.5 * a * u * u; }
    if (lift != null && t > lift) { v = Math.max(0, a * (lift - L) - 8 * (t - lift)); }
    last = timer.update({ t: 1e6 + t * 1000, kmh: v * 3.6, lat: lat0 + s / 111195, lng: lng0 });
  }
  return last;
}

(() => {
  const st = mem();
  const T = new AccelTimer({ storage: st });
  ok(T.view().state === 'idle' && /გაჩერდი/.test(T.view().text), 'starts idle: "stop, then go"');
  const v = drive(T, { a: 5.5, L: 3.4 });
  // exact: 100 km/h = 27.78 m/s -> 5.05 s; 400 m -> sqrt(800/5.5) = 12.06 s
  const r = T.last;
  ok(v.state === 'done' && r && r.t100 != null && r.t400 != null, 'a full run ends by itself with 0–100 and 400 m');
  ok(Math.abs(r.t100 - 5051) < 150, '0–100 from 1 Hz fixes within 0.15 s of the true 5.05 s (got ' + (r.t100 / 1000).toFixed(2) + ')');
  ok(Math.abs(r.t400 - 12060) < 250, '400 m within 0.25 s of the true 12.06 s (got ' + (r.t400 / 1000).toFixed(2) + ')');
  ok(/0–100: 5\.\d წმ/.test(v.text) && /400 მ/.test(v.text), 'the card shows the result: ' + v.text);
  ok(JSON.parse(st._m.tesla_nav_accel).length === 1, 'the result is kept on this device (localStorage)');

  const T2 = new AccelTimer({ storage: mem() });
  T2.update({ t: 0, kmh: 0, lat: 41.7, lng: 44.8 });
  T2.update({ t: 500, kmh: 0, lat: 41.7, lng: 44.8 });
  ok(T2.state === 'idle', 'not armed before 1 s standing still');
  T2.update({ t: 1100, kmh: 0, lat: 41.7, lng: 44.8 });
  ok(T2.state === 'armed' && /დახურულ ტრასაზე/.test(T2.view().text), 'armed after 1 s still; the card says "closed track only"');

  const T3 = new AccelTimer({ storage: mem() });
  drive(T3, { a: 5.5, L: 3.4, until: 30, lift: 6 });   // lifts at ~23 m/s (83 km/h), before 100
  ok(T3.last === null && T3.results.length === 0, 'lifting off before 100 km/h and 400 m: nothing is saved');

  const T4 = new AccelTimer({ storage: mem() });
  // creeping in traffic: speeds up slowly from a stop, never a launch under 3 km/h steps -> rolled off slowly
  T4.update({ t: 0, kmh: 0, lat: 41.7, lng: 44.8 }); T4.update({ t: 1000, kmh: 0, lat: 41.7, lng: 44.8 }); T4.update({ t: 2000, kmh: 0, lat: 41.7, lng: 44.8 });
  T4.update({ t: 3000, kmh: 2, lat: 41.70001, lng: 44.8 });
  ok(T4.state === 'idle', 'a slow roll-off (2 km/h) disarms: no run in stop-and-go traffic');

  const T5 = new AccelTimer({ storage: mem() });
  T5.update({ t: 0, kmh: 0, lat: 41.7, lng: 44.8 }); T5.update({ t: 1000, kmh: 0, lat: 41.7, lng: 44.8 }); T5.update({ t: 2000, kmh: 0, lat: 41.7, lng: 44.8 });
  T5.update({ t: 3000, kmh: 15, lat: 41.70002, lng: 44.8 });
  ok(T5.state === 'running', 'a launch starts the run');
  T5.update({ t: 9000, kmh: 60, lat: 41.701, lng: 44.8 });
  ok(T5.state === 'idle' && T5.results.length === 0, 'a 6 s GPS hole cancels the run (timing would be a guess)');

  const T6 = new AccelTimer({ storage: mem() });
  T6.update({ t: 5, kmh: NaN, lat: 41.7, lng: 44.8 }); T6.update(null);
  ok(T6.state === 'idle', 'bad fixes are ignored');
  ok(Math.abs(distanceM({ lat: 41.7, lng: 44.8 }, { lat: 41.7 + 400 / 111195, lng: 44.8 }) - 400) < 1, 'distance helper');

  // off by default: the browser never loads the file without ?accel=1, the GPS handler only checks a hook
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  ok(!/accel-timer\.js/.test(html) && /\[\?&\]accel=1\(&\|\$\)/.test(app) && /if \(window\.__accelHook\) window\.__accelHook\(/.test(app), 'zero cost when off: not in index.html, loaded by app.js only with ?accel=1');
  ok(/'accel-timer\.js'/.test(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8')), 'accel-timer.js is in the server whitelist (else 404 in production)');
})();
process.exitCode = fails ? 1 : 0;
