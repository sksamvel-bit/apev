const assert = require("assert");
const CL = require("../charger-list.js");
let passed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok  " + name); } catch (e) { console.log("FAIL  " + name + "\n      " + e.message); process.exitCode = 1; } }

test("parsePowerKw reads kW from messy strings", () => {
  assert.strictEqual(CL.parsePowerKw("150 kW"), 150);
  assert.strictEqual(CL.parsePowerKw("22kW AC"), 22);
  assert.strictEqual(CL.parsePowerKw("7,4 kW"), 7.4);
  assert.strictEqual(CL.parsePowerKw(null), 0);
  assert.strictEqual(CL.parsePowerKw("fast"), 0);
});

test("haversine: Freedom Square to Rustaveli metro ~ 0.9 km and symmetric", () => {
  const d = CL.haversineKm(41.7100, 44.7930, 41.7166, 44.7833);
  assert.ok(d > 0.8 && d < 1.2, "d=" + d);
  assert.ok(Math.abs(d - CL.haversineKm(41.7166, 44.7833, 41.7100, 44.7930)) < 1e-9);
});

const pos = { lat: 41.7166, lng: 44.7833 };
const S = [
  { name: "far", lat: 41.80, lon: 44.90, power: "150 kW" },
  { name: "near-ac", lat: 41.7170, lon: 44.7840, power: "22 kW" },
  { name: "mid-dc", lat: 41.7300, lon: 44.7900, power: "50 kW" },
  { name: "bad", lat: NaN, lon: 44.7, power: "50 kW" },
];

test("buildList sorts nearest first and skips invalid coordinates", () => {
  const r = CL.buildList(S, pos);
  assert.deepStrictEqual(r.map((x) => x.st.name), ["near-ac", "mid-dc", "far"]);
});

test("fastOnly keeps >= 50 kW only", () => {
  const r = CL.buildList(S, pos, { fastOnly: true });
  assert.deepStrictEqual(r.map((x) => x.st.name), ["mid-dc", "far"]);
});

test("buildList caps the number of rows", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ name: "s" + i, lat: 41.7 + i * 1e-4, lon: 44.78, power: "50 kW" }));
  assert.strictEqual(CL.buildList(many, pos).length, CL.MAX_ROWS);
  assert.strictEqual(CL.buildList(many, pos, { max: 5 }).length, 5);
});

test("formatDistance: metres under 1 km, one decimal under 10 km", () => {
  assert.strictEqual(CL.formatDistance(0.43), "400 მ");
  assert.strictEqual(CL.formatDistance(2.46), "2.5 კმ");
  assert.strictEqual(CL.formatDistance(37.2), "37 კმ");
});


// v3.10.146: road time (OSRM table) for the nearest stations
test("tableUrl: car first, then stations as lng,lat; only row 0", () => {
  const u = CL.tableUrl("https://r/table/v1/driving/", { lat: 41.7, lng: 44.8 }, [{ lat: 41.71, lon: 44.81 }, { lat: 41.72, lon: 44.82 }]);
  assert.strictEqual(u, "https://r/table/v1/driving/44.8,41.7;44.81,41.71;44.82,41.72?sources=0&annotations=duration,distance");
});
test("parseTable + applyRoadTimes: the closer-by-road station comes first, unreachable ones keep air order after", () => {
  const rows = CL.buildList(S, pos);   // near-ac, mid-dc, far
  const st = rows.map((r) => r.st);
  const road = CL.parseTable({ code: "Ok", durations: [[0, 900, 300, null]], distances: [[0, 6000, 2500, null]] }, st);
  assert.strictEqual(road.size, 2);
  const out = CL.applyRoadTimes(rows, road);
  assert.deepStrictEqual(out.map((x) => x.st.name), ["mid-dc", "near-ac", "far"]);
  assert.strictEqual(CL.roadText(out[0]), "5 წთ · 2.5 კმ");
  assert.ok(/^~/.test(CL.roadText(out[2])));
  assert.strictEqual(CL.parseTable({ code: "NoRoute" }, st).size, 0);
  assert.strictEqual(CL.applyRoadTimes(rows, new Map()), rows);
});

console.log("\n" + passed + " charger list tests passed" + (process.exitCode ? " - WITH FAILURES" : ""));
