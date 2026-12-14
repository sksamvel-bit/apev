/**
 * route-extras.js (v3.10.155) - two additions to the route preview card (our map's preview), computed once per route:
 *
 *  - climbs in the battery estimate: up to 100 heights along the route from Open-Meteo's free elevation API (one request per
 *    route of 5 km or more, cached), total climb and descent, and the energy for them (lifting the car costs, coming down gives
 *    some back through regeneration). Shown as "⛰ +850 / −200 მ". Without an answer the flat estimate stays.
 *  - a charger on the way when the estimate says less than 15 % at arrival: the most powerful charger within 2 km of the route
 *    that the car still reaches with 8 % or more, as a line with a "⚡ იქ წასვლა" button (a new preview to the charger).
 *
 * Still an estimate: no BMS access, no wind / temperature / speed profile. UMD: the pure helpers run under Node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.RouteExtras = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const RAD = Math.PI / 180;
  function hav(aLat, aLng, bLat, bLng) {
    const dLat = (bLat - aLat) * RAD, dLon = (bLng - aLng) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * RAD) * Math.cos(bLat * RAD) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }

  /** Cumulative distance (m) along [[lat, lng]]. */
  function cumulative(latlngs) {
    const cum = [0];
    for (let i = 1; i < latlngs.length; i++) cum.push(cum[i - 1] + hav(latlngs[i - 1][0], latlngs[i - 1][1], latlngs[i][0], latlngs[i][1]));
    return cum;
  }

  /** n points evenly spaced along the route (by distance): [[lat, lng]]. */
  function samplePoints(latlngs, n) {
    if (!latlngs || latlngs.length < 2) return [];
    const cum = cumulative(latlngs), total = cum[cum.length - 1], out = [];
    let k = 0;
    for (let i = 0; i < n; i++) {
      const target = total * i / (n - 1);
      while (k < cum.length - 2 && cum[k + 1] < target) k++;
      const seg = cum[k + 1] - cum[k], f = seg > 0 ? Math.min(1, (target - cum[k]) / seg) : 0;
      out.push([latlngs[k][0] + f * (latlngs[k + 1][0] - latlngs[k][0]), latlngs[k][1] + f * (latlngs[k + 1][1] - latlngs[k][1])]);
    }
    return out;
  }

  /** Total climb and descent (m) of a height series; steps under 3 m are noise (the DEM grid) and ignored. */
  function climb(heights) {
    let up = 0, down = 0, ref = null;
    for (const h of heights || []) {
      if (!isFinite(h)) continue;
      if (ref == null) { ref = h; continue; }
      const d = h - ref;
      if (Math.abs(d) < 3) continue;
      if (d > 0) up += d; else down -= d;
      ref = h;
    }
    return { up: Math.round(up), down: Math.round(down) };
  }

  /**
   * Energy (kWh) for the climbs of a trip: m·g·h / 3.6e6 / 0.9 (drive train) up, minus 60 % of it back down (regeneration).
   * massKg: the car with driver (~1950 kg for a Model 3 LR). Can be negative (a trip that goes mostly down).
   */
  function climbKwh(c, massKg = 1950) {
    const k = massKg * 9.81 / 3.6e6;
    return (c.up * k / 0.9) - (c.down * k * 0.6);
  }

  /**
   * The charger to suggest, or null. route: [[lat, lng]]; chargers: [{ lat, lon, name, power }]; socNow (%), usableKwh, kwhPer100 and
   * the trip's extra climb energy shared out by distance. Picks the most powerful charger within 2 km of the route that is reached
   * with 8 %+ left; the nearer one wins between equal powers.
   */
  function suggestCharger(route, chargers, socNow, usableKwh, kwhPer100, extraKwh = 0) {
    if (!route || route.length < 2 || !chargers || !chargers.length || !(usableKwh > 0)) return null;
    const step = Math.max(1, Math.floor(route.length / 400));
    const pts = [], cum = cumulative(route);
    for (let i = 0; i < route.length; i += step) pts.push(i);
    const total = cum[cum.length - 1] || 1;
    let best = null;
    for (const c of chargers) {
      if (!isFinite(c.lat) || !isFinite(c.lon)) continue;
      let bd = Infinity, bi = 0;
      for (const i of pts) {
        if (Math.abs(route[i][0] - c.lat) > 0.03 || Math.abs(route[i][1] - c.lon) > 0.04) continue;   // cheap box first
        const d = hav(route[i][0], route[i][1], c.lat, c.lon);
        if (d < bd) { bd = d; bi = i; }
      }
      if (bd > 2000) continue;
      const alongKm = cum[bi] / 1000;
      const kwh = alongKm * kwhPer100 / 100 + extraKwh * (cum[bi] / total) + (bd / 1000) * kwhPer100 / 100;
      const socThere = socNow - kwh / usableKwh * 100;
      if (socThere < 8) continue;
      const kw = parseFloat(String(c.power || "").replace(",", ".")) || 0;
      if (!best || kw > best.kw || (kw === best.kw && alongKm < best.alongKm)) best = { st: c, kw, alongKm: Math.round(alongKm), offM: Math.round(bd), socThere: Math.round(socThere) };
    }
    return best;
  }

  /**
   * v3.10.156: charging from socNow to target % at a station: { kwh (billed, ~8 % losses), min, gel (null without a ₾/kWh price) }.
   * Power follows a typical Tesla taper (full to 40 %, down to ~42 % of peak at 80 %, ~15 % at 100 %), capped by the station and
   * the car (carKw). AC (≤ 22 kW) at most 11 kW (the car's on-board charger). An estimate: no BMS, no temperature.
   */
  function chargeEstimate(socNow, target, usableKwh, stationKw, carKw = 170, priceText = "", acMaxKw = 11) {
    if (!(usableKwh > 0) || !(stationKw > 0) || !(target > socNow)) return null;
    const ac = stationKw <= 22;
    let min = 0;
    for (let soc = Math.max(0, Math.floor(socNow)); soc < Math.min(100, target); soc++) {
      const curve = soc < 40 ? 1 : soc < 80 ? 1 - (soc - 40) * (0.58 / 40) : 0.42 - (soc - 80) * (0.27 / 20);
      const kw = ac ? Math.min(stationKw, acMaxKw > 0 ? acMaxKw : 11) : Math.max(5, Math.min(stationKw, carKw * curve));   // v3.10.157 (79, 80): US import ~7 kW
      min += (usableKwh / 100) / kw * 60;
    }
    const kwh = (target - socNow) / 100 * usableKwh / 0.92;
    const m = String(priceText || "").replace(",", ".").match(/(\d+(?:\.\d+)?)\s*₾/);
    return { kwh: Math.round(kwh * 10) / 10, min: Math.max(1, Math.round(min)), gel: m ? Math.round(kwh * parseFloat(m[1]) * 10) / 10 : null };
  }
  /** The car's DC peak from the chosen model: LFP / RWD / Standard ~170 kW, Long Range / Performance ~250 kW. */
  function carPeakKw(cfg) {
    const n = String((cfg && (cfg.name + " " + (cfg.chemistry || ""))) || "");
    return /LFP|RWD|Standard/i.test(n) && !/Long|Performance/i.test(n) ? 170 : 250;
  }
  /** One line for a charger popup / list, or "" (already at the target, or no battery data). */
  function chargeLine(st) {
    const be = typeof window !== "undefined" && window.batteryEngine;
    if (!be || !st) return "";
    const cfg = be.getModelConfig();
    const kw = parseFloat(String(st.power || "").replace(",", ".")) || 0;
    const target = kw <= 22 ? 100 : 80;
    const origin = (() => { try { return localStorage.getItem("tesla_nav_car_origin") || "eu"; } catch (_) { return "eu"; } })();
    const acMax = origin === "us" ? 7 : 11;
    const e = chargeEstimate(be.currentSoC, target, cfg.usableKwh || cfg.batteryKwh, kw, carPeakKw(cfg), st.price, acMax);
    if (!e) return "";
    // v3.10.157 (79): AC shows the rate the car really takes, and whether one night (8 h) fills it
    const acNote = kw <= 22 ? " · " + Math.min(kw, acMax) + " kW" + (e.min <= 480 ? " · ღამე საკმარისია" : "") : "";
    return "🔋 " + be.currentSoC + "→" + target + "%: ~" + e.kwh + " kWh · ~" + (e.min >= 90 ? (e.min / 60).toFixed(1) + " სთ" : e.min + " წთ") + acNote + (e.gel != null ? " · ~" + e.gel + " ₾" : "") + " (შეფასება)";
  }

  /** v3.10.156 (37): the median ₾/kWh of the chargers that state a price (dachar / GeoCharge), or null. */
  function medianPrice(chargers) {
    const v = [];
    for (const c of chargers || []) { const m = String(c.price || "").replace(",", ".").match(/(\d+(?:\.\d+)?)\s*₾/); if (m) { const x = parseFloat(m[1]); if (x > 0 && x < 3) v.push(x); } }
    if (!v.length) return null;
    v.sort((a, b) => a - b);
    return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  }
  /** Trip cost text: "🏠 ~2.1 ₾ · DC ~6.3 ₾" (home only when its price was entered), "" without any price. kwh at the battery. */
  function costText(kwh, homePrice, dcPrice) {
    if (!(kwh > 0)) return "";
    const fromWall = kwh / 0.9;   // charging losses
    const bits = [];
    if (homePrice > 0) bits.push("🏠 ~" + (fromWall * homePrice).toFixed(1) + " ₾");
    if (dcPrice > 0) bits.push("DC ~" + (fromWall * dcPrice).toFixed(1) + " ₾");
    return bits.join(" · ");
  }

  /** v3.10.156 (52): an address whose last part names a country other than Georgia (Nominatim display_name ends with the country). */
  function isAbroad(addr) {
    const parts = String(addr || "").split(",").map((x) => x.trim()).filter(Boolean);
    if (parts.length < 2) return false;
    const c = parts[parts.length - 1];
    if (/საქართველო|georgia|грузия/i.test(c)) return false;
    return /თურქეთი|türkiye|turkey|სომხეთი|armenia|հայաստան|აზერბაიჯანი|azerbaijan|azərbaycan|რუსეთი|russia|россия|iran|ირანი/i.test(c);
  }
  /** The charger farthest along the route that is within 2 km of it: { st, alongKm } or null. */
  function lastChargerOnRoute(route, chargers) {
    if (!route || route.length < 2) return null;
    const cum = cumulative(route), step = Math.max(1, Math.floor(route.length / 400));
    let best = null;
    for (const c of chargers || []) {
      if (!isFinite(c.lat) || !isFinite(c.lon)) continue;
      let bd = Infinity, bi = 0;
      for (let i = 0; i < route.length; i += step) {
        if (Math.abs(route[i][0] - c.lat) > 0.03 || Math.abs(route[i][1] - c.lon) > 0.04) continue;
        const d = hav(route[i][0], route[i][1], c.lat, c.lon);
        if (d < bd) { bd = d; bi = i; }
      }
      if (bd <= 2000 && (!best || cum[bi] > best.m)) best = { st: c, m: cum[bi] };
    }
    return best ? { st: best.st, alongKm: Math.round(best.m / 1000) } : null;
  }

  /**
   * v3.10.156 (49): is a place open at `date` by its OSM opening_hours? Handles the common forms only: "24/7", rules split by ";"
   * like "Mo-Fr 09:00-18:00", "Sa,Su 10:00-14:00,15:00-19:00", "Su off", times without days (every day), past midnight
   * ("18:00-02:00"). Returns true / false, or null when the text is anything else (PH, months, "sunset"...): then nothing is shown.
   */
  const DAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
  function isOpenAt(oh, date) {
    const t = String(oh || "").trim();
    if (!t) return null;
    if (t === "24/7") return true;
    const dow = date.getDay(), mins = date.getHours() * 60 + date.getMinutes();
    let state = null;
    for (const rule0 of t.split(";")) {
      const rule = rule0.trim();
      if (!rule) continue;
      const m = rule.match(/^(?:((?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?(?:,(?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?)*)\s+)?(off|closed|\d{1,2}:\d{2}-\d{1,2}:\d{2}(?:,\d{1,2}:\d{2}-\d{1,2}:\d{2})*)$/);
      if (!m) return null;
      const days = new Set();
      if (!m[1]) for (let d = 0; d < 7; d++) days.add(d);
      else for (const part of m[1].split(",")) {
        const [a, b] = part.split("-").map((x) => DAYS.indexOf(x));
        if (b == null || b < 0) days.add(a); else for (let d = a; ; d = (d + 1) % 7) { days.add(d); if (d === b) break; }
      }
      const prev = (dow + 6) % 7;
      if (/^(off|closed)$/.test(m[2])) { if (days.has(dow)) state = false; continue; }
      let open = false, applies = days.has(dow);
      for (const span of m[2].split(",")) {
        const [h1, m1, h2, m2] = span.split(/[-:]/).map(Number);
        const a = h1 * 60 + m1, b = h2 * 60 + m2;
        if (b > a) { if (days.has(dow) && mins >= a && mins < b) open = true; }
        else {   // past midnight: today from a, or yesterday's span until b
          if (days.has(dow) && mins >= a) open = true;
          if (days.has(prev) && mins < b) { open = true; applies = true; }
        }
      }
      if (applies) state = open;
    }
    return state === null ? false : state;
  }

  // ------------------------------------------------------------------ browser glue
  const cache = new Map();   // route key -> { up, down } (or null while asking)
  async function routeClimb(latlngs) {
    const key = latlngs.length + ":" + latlngs[0].join(",") + ":" + latlngs[latlngs.length - 1].join(",");
    if (cache.has(key)) return cache.get(key);
    const pts = samplePoints(latlngs, 100);
    const url = "https://api.open-meteo.com/v1/elevation?latitude=" + pts.map((p) => p[0].toFixed(4)).join(",") + "&longitude=" + pts.map((p) => p[1].toFixed(4)).join(",");
    try {
      const r = await fetch(url);
      const j = r.ok ? await r.json() : null;
      let c = null;
      if (j && Array.isArray(j.elevation) && j.elevation.length === pts.length) {
        c = climb(j.elevation);
        let mi = 0;
        j.elevation.forEach((h, i) => { if (h > j.elevation[mi]) mi = i; });
        c.heights = j.elevation; c.top = { h: Math.round(j.elevation[mi]), lat: pts[mi][0], lng: pts[mi][1], frac: mi / (pts.length - 1) };   // v3.10.156
      }
      cache.set(key, c);
      if (cache.size > 30) cache.delete(cache.keys().next().value);
      return c;
    } catch (_) { return null; }
  }

  /**
   * v3.10.156: how much today's conditions change the flat consumption: cold (or hot) air, a fast average speed, head / tail wind.
   * Returns { factor, parts: { temp, speed, wind } } (each a fraction, e.g. 0.12 = +12 %). Conservative numbers, still an estimate.
   */
  function conditionFactor(tempC, avgKmh, headwindKmh) {
    const parts = { temp: 0, speed: 0, wind: 0 };
    if (isFinite(tempC)) parts.temp = tempC < 20 ? Math.min(0.35, (20 - tempC) * 0.012) : tempC > 30 ? Math.min(0.1, (tempC - 30) * 0.01) : 0;
    if (isFinite(avgKmh) && avgKmh > 70) parts.speed = Math.min(0.3, (avgKmh - 70) * 0.006);
    if (isFinite(headwindKmh)) parts.wind = Math.max(-0.08, Math.min(0.2, headwindKmh * (headwindKmh > 0 ? 0.006 : 0.004)));
    return { factor: 1 + parts.temp + parts.speed + parts.wind, parts };
  }
  /** Head-wind component (km/h, + = against the car) of a wind from `windFromDeg` for a trip going `bearingDeg`. */
  function headwind(windKmh, windFromDeg, bearingDeg) {
    if (!isFinite(windKmh) || !isFinite(windFromDeg) || !isFinite(bearingDeg)) return 0;
    return windKmh * Math.cos((windFromDeg - bearingDeg) * RAD);
  }
  function bearing(a, b) {
    const y = Math.sin((b[1] - a[1]) * RAD) * Math.cos(b[0] * RAD);
    const x = Math.cos(a[0] * RAD) * Math.sin(b[0] * RAD) - Math.sin(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.cos((b[1] - a[1]) * RAD);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }

  /** v3.10.156: a tiny height profile (inline SVG path) from the 100 heights: no map layer, drawn once per preview. */
  function profilePath(heights, w = 200, h = 28) {
    const v = (heights || []).filter((x) => isFinite(x));
    if (v.length < 2) return "";
    const lo = Math.min(...v), hi = Math.max(...v), span = Math.max(50, hi - lo);
    return v.map((x, i) => (i ? "L" : "M") + (i * w / (v.length - 1)).toFixed(1) + " " + (h - (x - lo) / span * (h - 2) - 1).toFixed(1)).join(" ") + " L" + w + " " + h + " L0 " + h + " Z";
  }

  /** v3.10.156: weather at the route's highest point at the time the car gets there (one Open-Meteo request, routes over 1200 m). */
  async function passWeather(top, atMs) {
    const url = "https://api.open-meteo.com/v1/forecast?latitude=" + top.lat.toFixed(3) + "&longitude=" + top.lng.toFixed(3) +
      "&hourly=temperature_2m,snowfall,freezing_level_height,wind_gusts_10m,visibility&forecast_days=2&timezone=UTC&timeformat=unixtime";
    try {
      const r = await fetch(url);
      const j = r.ok ? await r.json() : null;
      const hr = j && j.hourly;
      if (!hr || !Array.isArray(hr.time) || !hr.time.length) return null;
      let k = 0;
      for (let i = 0; i < hr.time.length; i++) if (Math.abs(hr.time[i] * 1000 - atMs) < Math.abs(hr.time[k] * 1000 - atMs)) k = i;
      const g = (a) => (Array.isArray(a) && isFinite(a[k]) ? a[k] : null);
      return { temp: g(hr.temperature_2m), snowCm: g(hr.snowfall), freezeM: g(hr.freezing_level_height), gust: g(hr.wind_gusts_10m), visM: g(hr.visibility) };
    } catch (_) { return null; }
  }
  function passText(top, atMs, w) {
    const d = new Date(atMs), hhmm = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    const bits = [];
    if (w.temp != null) bits.push(Math.round(w.temp) + "°");
    if (w.snowCm > 0) bits.push("❄ " + w.snowCm.toFixed(1) + " სმ/სთ");
    if (w.gust != null && w.gust >= 40) bits.push("💨 " + Math.round(w.gust) + " კმ/სთ");
    if (w.visM != null && w.visM < 1000) bits.push("🌫 " + Math.round(w.visM / 50) * 50 + " მ");
    const bad = (w.snowCm > 0) || (w.temp != null && w.temp <= 0) || (w.gust >= 60) || (w.visM != null && w.visM < 300);
    return { text: "⛰ " + top.h + " მ, ~" + hhmm + ": " + (bits.join(" · ") || "მშრალი"), bad };
  }

  let token = 0;
  /** Called by app.js fillPreviewCard for the shown route. Updates the battery line and the charger row when they are ready. */
  async function enhance(route) {
    if (typeof document === "undefined" || !route || !route.coordinates || route.coordinates.length < 2) return;
    const my = ++token;
    const row = document.getElementById("preview-charger-row");
    if (row) row.hidden = true;
    const be = window.batteryEngine, arrivalEl = document.getElementById("preview-battery-arrival"), kwhEl = document.getElementById("preview-battery-kwh");
    if (!be) return;
    const cfg = be.getModelConfig(), usable = cfg.usableKwh || cfg.batteryKwh, per100 = cfg.consumptionPer100Km;
    const distKm = (route.distanceMeters || 0) / 1000;
    let extra = 0, c = null;
    if (distKm >= 5) c = await routeClimb(route.coordinates);
    if (my !== token) return;   // another route was chosen meanwhile
    if (c && (c.up > 30 || c.down > 30)) extra = climbKwh(c);
    // v3.10.156 (38): temperature + wind at the car (the weather we already have), the average speed of the route
    const wx = window.weatherEngine && window.weatherEngine.cachedData;
    const avgKmh = route.durationSeconds > 0 ? distKm / (route.durationSeconds / 3600) : NaN;
    const co = route.coordinates;
    const hw = wx && distKm >= 5 ? headwind(wx.windKmh, wx.windDir, bearing(co[0], co[co.length - 1])) : NaN;
    const cond = conditionFactor(wx ? wx.tempExact : NaN, avgKmh, hw);
    const cal = typeof window.consumptionCalibration === "function" ? window.consumptionCalibration() : 1;   // v3.10.156 (39)
    if (cal !== 1) { cond.factor *= cal; cond.parts.cal = cal - 1; }
    // v3.10.157 (82): roof box / bikes / trailer / passengers from the settings
    const NE = window.NavExtras;
    if (NE && NE.loadFactor) {
      let ld = "", pax = 0; try { ld = localStorage.getItem("tesla_nav_load") || ""; pax = Number(localStorage.getItem("tesla_nav_pax")) || 0; } catch (_) {}
      const lf = NE.loadFactor({ box: ld === "box", bikes: ld === "bikes-roof" ? "roof" : ld === "bikes-rear" ? "rear" : "", trailer: ld === "trailer", pax });
      if (lf) { cond.factor += lf; cond.parts.load = lf; }
    }
    if (extra || Math.abs(cond.factor - 1) >= 0.03) {
      const kwh = distKm * per100 / 100 * cond.factor + extra;
      const arrival = Math.round(be.currentSoC - kwh / usable * 100);
      const tags = [];
      if (c && c.up > 30) tags.push("⛰ +" + c.up + " მ");
      if (cond.parts.temp >= 0.05) tags.push("🌡 " + Math.round(wx.tempExact) + "°");
      if (Math.abs(cond.parts.wind) >= 0.04) tags.push("💨 " + (cond.parts.wind > 0 ? "საპირისპირო" : "ზურგის"));
      if (cond.parts.load >= 0.05) tags.push("🧳 +" + Math.round(cond.parts.load * 100) + "%");
      if (kwhEl) {
        kwhEl.textContent = "⚡ ~" + kwh.toFixed(1) + " kWh" + (tags.length ? " " + tags.slice(0, 2).join(" ") : "");
        kwhEl.title = [c ? "აღმართი +" + c.up + " მ, დაღმართი −" + c.down + " მ" : "", "ტემპერატურა +" + Math.round(cond.parts.temp * 100) + "%", "სიჩქარე +" + Math.round(cond.parts.speed * 100) + "%", "ქარი " + Math.round(cond.parts.wind * 100) + "%"].filter(Boolean).join(", ");
      }
      if (arrivalEl) arrivalEl.textContent = "🔋 ჩასვლისას: ~" + arrival + "% (" + (route.via && route.via.length ? "დატენვის გარეშე" : "შეფასება") + ")";
      // v3.10.160 (104): the colour follows the adjusted % (it kept the flat estimate's "ok" while showing 12 %)
      const st = window.BatteryEngine && window.BatteryEngine.statusOf ? window.BatteryEngine.statusOf(arrival) : (route.batteryImpact && route.batteryImpact.status);
      route.batteryImpact = Object.assign({}, route.batteryImpact || {}, { arrivalSoC: arrival, energyKwh: kwh.toFixed(1), climb: c, factor: cond.factor, status: st, startSoC: be.currentSoC });
    }
    // v3.10.156 (37): the trip's cost in ₾ (home price from the settings, DC = the chargers' median price), in the kWh line's tip
    {
      const kwhNow = parseFloat(route.batteryImpact && route.batteryImpact.energyKwh);
      let hp = NaN; try { hp = parseFloat(localStorage.getItem("tesla_nav_home_price")); } catch (_) {}
      const ct = costText(kwhNow, hp, medianPrice((window.chargersEngine && window.chargersEngine.chargers) || []));
      // v3.10.156 (41): enough to get back? The same energy again from the arrival %; under 10 %: chargers within 1 km of the place
      const bits = [];
      let lowBack = false;
      const arr = route.batteryImpact && route.batteryImpact.arrivalSoC;
      if (isFinite(arr) && kwhNow > 0 && !(route.via && route.via.length)) {
        const back = Math.round(arr - kwhNow / usable * 100);
        let near = "";
        if (back < 10) {
          lowBack = true;
          const d = route.coordinates[route.coordinates.length - 1];
          const n = ((window.chargersEngine && window.chargersEngine.chargers) || []).filter((c) => isFinite(c.lat) && hav(d[0], d[1], c.lat, c.lon) <= 1000).length;
          near = n ? " · ⚡ " + n + " დამტენი 1 კმ-ში" : " · ⚡ ახლოს დამტენი არ არის";
        }
        bits.push("↩️ უკან: ~" + back + "%" + near);
      }
      if (ct) bits.push("💰 " + ct);
      const costEl = document.getElementById("preview-cost");
      if (costEl) { costEl.textContent = bits.join(" · "); costEl.hidden = !bits.length; costEl.classList.toggle("bad", lowBack); }
    }
    // v3.10.156 (49): open when we get there? (opening_hours of the searched place; nothing when unknown)
    {
      const hEl = document.getElementById("preview-hours"), dh = window.__destHours, end = route.coordinates[route.coordinates.length - 1];
      let txt = "";
      if (dh && hav(dh.lat, dh.lng, end[0], end[1]) < 500 && route.durationSeconds > 0) {
        const at = new Date(Date.now() + route.durationSeconds * 1000), open = isOpenAt(dh.oh, at);
        if (open !== null) txt = open ? "🕐 ჩასვლისას ღიაა" : "🕐 ჩასვლისას დაკეტილია (" + dh.oh.slice(0, 40) + ")";
        if (hEl) hEl.classList.toggle("bad", open === false);
      }
      if (hEl) { hEl.textContent = txt; hEl.hidden = !txt; }
    }
    // v3.10.156 (52): a destination outside Georgia (its address names another country): the border card with the papers to take
    // and the last charger on the way that this app knows (all our chargers are in Georgia). No live queue data exists.
    {
      const bEl = document.getElementById("preview-border");
      const addr = (document.getElementById("preview-dest-address") || {}).textContent || "";
      const abroad = isAbroad(addr);
      if (bEl) {
        bEl.hidden = !abroad;
        if (abroad) {
          const list = (window.chargersEngine && window.chargersEngine.chargers) || [];
          const last = lastChargerOnRoute(route.coordinates, list);
          const more = window.NavExtras && window.NavExtras.borderNotes ? window.NavExtras.borderNotes(addr) : "";   // v3.10.157 (84)
          bEl.textContent = "🛂 საზღვარი: პასპორტი, ტექპასპორტი, მინდობილობა (თუ შენი არაა), დაზღვევა" + (last ? " · ⚡ ბოლო დამტენი: " + String(last.st.name || "").slice(0, 26) + ", " + last.alongKm + " კმ-ზე" : "") + (more ? " · " + more : "");
        }
      }
    }
    // v3.10.156 (54): the height profile; (47): the weather on the highest point at the time we get there (1200 m+)
    const prof = document.getElementById("preview-profile"), passEl = document.getElementById("preview-pass");
    if (prof) { const d = c && c.heights && (c.up > 100 || c.down > 100) ? profilePath(c.heights) : ""; prof.toggleAttribute("hidden", !d); if (d) prof.querySelector("path").setAttribute("d", d); }
    if (passEl) passEl.hidden = true;
    if (passEl && c && c.top && c.top.h >= 1200 && route.durationSeconds > 0) {
      const at = Date.now() + route.durationSeconds * 1000 * c.top.frac;
      const w = await passWeather(c.top, at);
      if (my !== token) return;
      if (w) { const t = passText(c.top, at, w); passEl.textContent = t.text; passEl.classList.toggle("bad", t.bad); passEl.hidden = false; }
    }
    const allCh = (window.chargersEngine && window.chargersEngine.chargers) || [];
    // v3.10.157 (74): the route in one line: cameras on it, live hazards, the climb, the turns
    {
      const bEl = document.getElementById("preview-brief");
      if (bEl && NE && NE.briefing) {
        const cams = (window.camerasEngine && window.camerasEngine.cameras) || [];
        const haz = Array.isArray(window.__hazardsList) ? window.__hazardsList.filter((h) => !h.exp || h.exp > Date.now()) : [];
        const re = window.routingEngine;
        const txt = NE.briefing({ cams: NE.countNear(route.coordinates, cams, 30), haz: NE.countNear(route.coordinates, haz, 40), up: c ? c.up : 0, turns: NE.countTurns(re && re.steps) });
        bEl.textContent = txt; bEl.hidden = !txt;
      }
    }
    // v3.10.157 (81): stretches over 60 km without a fast charger near the route (e.g. Zugdidi -> Mestia)
    {
      const dEl = document.getElementById("preview-desert");
      if (dEl && NE && NE.desertStretches) {
        const ds = NE.desertStretches(route.coordinates, allCh, 60);
        const w = ds.sort((a, b) => b.km - a.km)[0];
        dEl.textContent = w ? "🏜 " + w.km + " კმ სწრაფი დამტენის გარეშე (" + w.fromKm + "–" + w.toKm + " კმ" + (w.fromName ? ", " + String(w.fromName).slice(0, 20) + "-დან" : "") + ")" : "";
        dEl.hidden = !w;
      }
    }
    const arrivalSoC = route.batteryImpact ? route.batteryImpact.arrivalSoC : null;
    let target = 15; try { target = Number(localStorage.getItem("tesla_nav_arrive_target")) || 15; } catch (_) {}   // v3.10.157 (77)
    if (!(arrivalSoC < target) || !row || (route.via && route.via.length)) return;   // a route with a charging stop: no second offer
    const CL = window.ChargerList, plug = CL && CL.savedPlug ? CL.savedPlug() : "all";   // v3.10.156: only stations that fit the car
    const list = allCh.filter((c) => !CL || !CL.plugOk || CL.plugOk(c.type, plug));
    const per = per100 * ((route.batteryImpact && route.batteryImpact.factor) || 1);
    const txt = document.getElementById("preview-charger-text"), b = document.getElementById("btn-preview-charger"), mb = document.getElementById("btn-preview-plan-mode");
    // v3.10.157 (77): a plan to arrive with the chosen %: "fewer stops" or "faster" (the most powerful chargers)
    if (NE && NE.planCharges) {
      let mode = "few"; try { mode = localStorage.getItem("tesla_nav_plan_mode") === "fast" ? "fast" : "few"; } catch (_) {}
      const peak = carPeakKw(cfg);
      const paint = () => {
        const plan = NE.planCharges(route.coordinates, list, { socNow: be.currentSoC, usable, per100: per, extra, target, mode,
          chargeMin: (x, from, to) => { const e = chargeEstimate(from, to, usable, x.kw, peak, x.st.price); return e ? e.min : null; } });
        if (!plan.stops.length) {
          if (txt) txt.textContent = "⚠️ ~" + arrivalSoC + "% ჩასვლისას: გზაზე დამტენი ვერ ვიპოვე";
          if (b) b.hidden = true; if (mb) mb.hidden = true;
          return;
        }
        const mins = plan.stops.reduce((a, x) => a + (x.min || 0), 0);
        if (txt) txt.textContent = "⚡ " + plan.stops.map((x) => String(x.st.name || "დამტენი").slice(0, 18) + " " + x.kw + "kW →" + x.to + "%").join(" · ") +
          " (~" + mins + " წთ" + (plan.ok ? ", ჩასვლისას ~" + target + "%+" : ", არ ჰყოფნის") + ")";
        if (mb) { mb.hidden = false; mb.textContent = mode === "fast" ? "⚡ სწრაფი" : "🔢 ნაკლები"; }
        if (b) {
          b.hidden = false;
          b.onclick = (e) => {
            e.stopPropagation();
            const stops = plan.stops.map((x) => ({ lat: x.st.lat, lng: x.st.lon, name: x.st.name || "დამტენი" }));
            if (typeof window.addStopToPreview === "function") window.addStopToPreview(stops);
          };
        }
      };
      if (mb) mb.onclick = (e) => { e.stopPropagation(); mode = mode === "fast" ? "few" : "fast"; try { localStorage.setItem("tesla_nav_plan_mode", mode); } catch (_) {} paint(); };
      paint();
      row.hidden = false;
      return;
    }
    const s = suggestCharger(route.coordinates, list, be.currentSoC, usable, per, extra);
    if (!s) { if (txt) txt.textContent = "⚠️ ~" + arrivalSoC + "% ჩასვლისას: გზაზე დამტენი ვერ ვიპოვე"; row.hidden = false; if (b) b.hidden = true; return; }
    if (txt) txt.textContent = "⚡ " + String(s.st.name || "დამტენი").slice(0, 28) + (s.kw ? " " + s.kw + " kW" : "") + ", " + s.alongKm + " კმ-ში (~" + s.socThere + "%)";
    if (b) {
      b.hidden = false;
      // v3.10.156 (55): the charger becomes a stop on the way; the destination stays
      b.onclick = (e) => {
        e.stopPropagation();
        const stop = { lat: s.st.lat, lng: s.st.lon, name: s.st.name || "დამტენი" };
        if (typeof window.addStopToPreview === "function") window.addStopToPreview(stop);
        else if (typeof window.prepareRoutePreview === "function") window.prepareRoutePreview(stop, "⚡ " + stop.name, s.st.operator || "");
      };
    }
    row.hidden = false;
  }

  return { samplePoints, climb, climbKwh, suggestCharger, cumulative, enhance, chargeEstimate, carPeakKw, chargeLine, conditionFactor, headwind, bearing, profilePath, passText, medianPrice, costText, isAbroad, lastChargerOnRoute, isOpenAt };
});
