// v3.10.153: "📷 კამერა აქ" reports (car -> pending -> owner confirms -> /api/cameras), the CSP report-only header and its
// report endpoint, and the slow-start screen. Starts the real server with a master + guest PIN and a temp DATA_DIR (no Upstash).
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const DP = require('../devices-panel.js');

let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'PASS' : 'FAIL') + '  ' + m); };
const PINS = ['Owner-Pin-8x', 'guestOne11'];
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'teslanav-cam-'));
const PORT = 4300 + Math.floor(Math.random() * 500);

function req(method, p, { cookie, body, raw, headers = {} } = {}) {
  return new Promise((resolve) => {
    const h = Object.assign({}, headers);
    if (cookie) h.Cookie = 'tesla_auth=' + cookie;
    if (body) h['Content-Type'] = 'application/json';
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: h }, (res) => {
      let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (_) {} resolve({ status: res.statusCode, headers: res.headers, body: d, json: j }); });
    });
    r.on('error', () => resolve({ status: 0, headers: {}, body: '', json: null }));
    if (body) r.write(JSON.stringify(body)); else if (raw) r.write(raw);
    r.end();
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const cookieOf = (res) => { const c = (res.headers['set-cookie'] || [])[0] || ''; const m = /tesla_auth=([^;]+)/.exec(c); return m ? m[1] : null; };
const login = async (pin) => cookieOf(await req('POST', '/api/auth/pin', { body: { pin }, headers: { 'User-Agent': 'test' } }));
function start() {
  const env = Object.assign({}, process.env, { PORT: String(PORT), ACCESS_PIN: PINS.join(','), AUTH_SECRET: 'test-secret-cam', DATA_DIR: DATA, OVERPASS_ENDPOINTS: 'http://127.0.0.1:9/x' });
  delete env.UPSTASH_REDIS_REST_URL; delete env.UPSTASH_REDIS_REST_TOKEN;
  return spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
}
async function up() { for (let i = 0; i < 50; i++) { await wait(200); if ((await req('GET', '/healthz')).status === 200) return true; } return false; }

(async () => {
  // pure panel rows
  const rows = DP.camRows({ list: [{ id: 3, lat: 41.7, lon: 44.8, dir: 90, spd: 64, acc: 5, n: 2, t: Date.now(), last: Date.now(), ok: false, by: 'master', osmNear: true }] });
  ok(rows.length === 1 && /×2/.test(rows[0].title) && /OSM-ში უკვე არის/.test(rows[0].title) && /90°/.test(rows[0].sub) && /maps\?q=41\.7,44\.8$/.test(rows[0].map), 'panel row: count, OSM duplicate hint, heading, map link');
  ok(DP.cspRows({ list: [{ directive: 'script-src', blocked: 'https://x.com', n: 3, page: '/', last: Date.now() }] })[0].title === 'script-src · https://x.com ×3', 'CSP rows');

  let srv = start();
  ok(await up(), 'server starts');
  const M = await login(PINS[0]), G = await login(PINS[1]);
  ok(M && G, 'master and guest sign in');

  ok((await req('POST', '/api/camera-report', { body: { lat: 41.7, lon: 44.8 } })).status === 401, 'not signed in: report refused');
  ok((await req('POST', '/api/camera-report', { cookie: M, body: { lat: 51.5, lon: -0.1 } })).status === 400, 'a point outside Georgia is refused');
  ok((await req('POST', '/api/camera-report', { cookie: M, body: { lat: 41.7, lon: 44.8 }, headers: { Origin: 'https://evil.example' } })).status === 403, 'cross-site report refused');
  const r1 = await req('POST', '/api/camera-report', { cookie: M, body: { lat: 41.71, lon: 44.79, dir: 90, spd: 62, acc: 6 } });
  ok(r1.status === 200 && r1.json.ok && r1.json.n === 1 && !r1.json.merged, 'owner\'s tap stored');
  const r2 = await req('POST', '/api/camera-report', { cookie: G, body: { lat: 41.71015, lon: 44.79012, dir: 100, spd: 58 } });
  ok(r2.status === 200 && r2.json.merged && r2.json.n === 2 && r2.json.id === r1.json.id, 'a second tap 20 m away, same direction: counted on the same report (×2)');
  const r3 = await req('POST', '/api/camera-report', { cookie: G, body: { lat: 41.71015, lon: 44.79012, dir: 270 } });
  ok(r3.status === 200 && !r3.json.merged, 'the opposite direction is a separate camera');

  let cams = await req('GET', '/api/cameras', { cookie: M });
  ok(cams.status === 200 && !cams.json.cameras.some((c) => c.user), 'pending reports do not warn yet');
  ok((await req('GET', '/api/admin/cameras', { cookie: G })).status === 403, 'guest cannot see or confirm reports');
  let list = await req('GET', '/api/admin/cameras', { cookie: M });
  ok(list.status === 200 && list.json.pending === 2 && list.json.list.length === 2, 'owner sees 2 pending reports');
  ok((await req('POST', '/api/admin/camera', { cookie: G, body: { id: r1.json.id, action: 'ok' } })).status === 403, 'guest confirm refused');
  const okd = await req('POST', '/api/admin/camera', { cookie: M, body: { id: r1.json.id, action: 'ok' } });
  ok(okd.status === 200 && okd.json.pending === 1, 'owner confirms one');
  const del = await req('POST', '/api/admin/camera', { cookie: M, body: { id: r3.json.id, action: 'del' } });
  ok(del.status === 200 && del.json.list.length === 1, 'owner deletes the other');
  cams = await req('GET', '/api/cameras', { cookie: M });
  const u = cams.json.cameras.filter((c) => c.user);
  ok(u.length === 1 && u[0].id === 'u' + r1.json.id && u[0].dir === 90 && u[0].lat === 41.71, 'the confirmed camera is in /api/cameras (id u<n>, its direction)');

  // CSP report-only
  const page = await req('GET', '/', { cookie: M });
  const csp = page.headers['content-security-policy-report-only'] || '';
  ok(/report-uri \/api\/csp-report/.test(csp) && /script-src 'self'/.test(csp) && /maps\.googleapis\.com/.test(csp), 'the app page carries the report-only policy');
  ok(/object-src 'none'/.test(page.headers['content-security-policy'] || ''), 'the old enforcing base policy stays as it was');
  ok(!(await req('GET', '/api/cameras', { cookie: M })).headers['content-security-policy-report-only'], 'API answers do not carry it (HTML only)');
  ok(!!(await req('GET', '/')).headers['content-security-policy-report-only'], 'the PIN page carries it too');
  const rep = await req('POST', '/api/csp-report', { raw: JSON.stringify({ 'csp-report': { 'document-uri': 'https://apev.onrender.com/?x=1', 'effective-directive': 'connect-src', 'blocked-uri': 'https://evil.example/path?q' } }), headers: { 'Content-Type': 'application/csp-report' } });
  ok(rep.status === 204, 'a report is accepted without a PIN (204)');
  await req('POST', '/api/csp-report', { raw: JSON.stringify([{ type: 'csp-violation', body: { documentURL: 'https://apev.onrender.com/', effectiveDirective: 'connect-src', blockedURL: 'https://evil.example/other' } }]), headers: { 'Content-Type': 'application/reports+json' } });
  ok((await req('GET', '/api/admin/csp', { cookie: G })).status === 403, 'guest cannot read CSP reports');
  const cr = await req('GET', '/api/admin/csp', { cookie: M });
  ok(cr.status === 200 && cr.json.total === 2 && cr.json.list.length === 1 && cr.json.list[0].blocked === 'https://evil.example' && cr.json.list[0].n === 2 && cr.json.list[0].page === '/', 'both report formats counted on one row (origin only, no query, page path only)');
  ok((await req('POST', '/api/csp-report', { raw: 'x'.repeat(20000) })).status !== 200, 'oversized report refused');

  // restart: the confirmed camera survives (file store here; Upstash on Render)
  srv.kill(); await wait(300);
  srv = start();
  ok(await up(), 'server restarts');
  cams = await req('GET', '/api/cameras', { cookie: M });
  ok(cams.json && cams.json.cameras.some((c) => c.id === 'u' + r1.json.id), 'confirmed camera still there after a restart');
  srv.kill();

  // slow-start screen (index.html) + boot flag (app.js)
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  ok(/setTimeout\(show, 12000\)/.test(html) && /ხელახლა/.test(html) && /window\.__appBooted = true;/.test(app), 'slow start: a retry screen after 12 s unless app.js has started');
  ok(/id="btn-cam-report"/.test(html) && /function initCamReport/.test(app) && /e\.stopPropagation\(\)/.test(app.slice(app.indexOf('function initCamReport'))), 'camera button exists and stops touch propagation');
  // run the boot script in a tiny DOM stub: shows after 12 s, goes away when the app starts
  const src = html.match(/<script>\s*\/\/ v3\.10\.153: a slow start[\s\S]*?<\/script>/)[0].replace(/<\/?script>/g, '');
  const timers = [], intervals = [], body = { kids: [], appendChild(n) { this.kids.push(n); n.parentNode = body; }, removeChild(n) { this.kids.splice(this.kids.indexOf(n), 1); } };
  const mk = () => ({ setAttribute() {}, appendChild() {}, style: {} });
  const win = { location: { origin: 'https://apev.onrender.com', reload() {} }, addEventListener() {} };
  const fn = new Function('window', 'document', 'location', 'setTimeout', 'setInterval', 'clearInterval', src.replace(/window\.addEventListener/, 'window.addEventListener'));
  fn(win, { createElement: mk, body }, win.location, (f, ms) => timers.push([f, ms]), (f) => { intervals.push(f); return 1; }, () => {});
  ok(timers.length === 1 && timers[0][1] === 12000 && body.kids.length === 0, 'boot screen: nothing before 12 s');
  timers[0][0]();
  ok(body.kids.length === 1, 'boot screen: shown at 12 s when the app has not started');
  win.__appBooted = true; intervals[0]();
  ok(body.kids.length === 0, 'boot screen: removed by itself once the app starts');

  process.exitCode = fails ? 1 : 0;
})();
