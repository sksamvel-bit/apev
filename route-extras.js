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
      const c = j && Array.isArray(j.elevation) ? climb(j.elevation) : null;
      cache.set(key, c);
      if (cache.size > 30) cache.delete(cache.keys().next().value);
      return c;
    } catch (_) { return null; }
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
    if (c && (c.up > 30 || c.down > 30)) {
      extra = climbKwh(c);
      const kwh = distKm * per100 / 100 + extra;
      const arrival = Math.round(be.currentSoC - kwh / usable * 100);
      if (kwhEl) { kwhEl.textContent = "⚡ ~" + kwh.toFixed(1) + " kWh ⛰ +" + c.up + " მ"; kwhEl.title = "აღმართი +" + c.up + " მ, დაღმართი −" + c.down + " მ"; }
      if (arrivalEl) arrivalEl.textContent = "🔋 ჩასვლისას: ~" + arrival + "% (შეფასება)";
      route.batteryImpact = Object.assign({}, route.batteryImpact || {}, { arrivalSoC: arrival, energyKwh: kwh.toFixed(1), climb: c });
    }
    const arrivalSoC = route.batteryImpact ? route.batteryImpact.arrivalSoC : null;
    if (!(arrivalSoC < 15) || !row) return;
    const list = (window.chargersEngine && window.chargersEngine.chargers) || [];
    const s = suggestCharger(route.coordinates, list, be.currentSoC, usable, per100, extra);
    const txt = document.getElementById("preview-charger-text");
    if (!s) { if (txt) txt.textContent = "⚠️ ~" + arrivalSoC + "% ჩასვლისას: გზაზე დამტენი ვერ ვიპოვე"; row.hidden = false; const b0 = document.getElementById("btn-preview-charger"); if (b0) b0.hidden = true; return; }
    if (txt) txt.textContent = "⚡ " + String(s.st.name || "დამტენი").slice(0, 28) + (s.kw ? " " + s.kw + " kW" : "") + ", " + s.alongKm + " კმ-ში (~" + s.socThere + "%)";
    const b = document.getElementById("btn-preview-charger");
    if (b) {
      b.hidden = false;
      b.onclick = (e) => { e.stopPropagation(); if (typeof window.prepareRoutePreview === "function") window.prepareRoutePreview({ lat: s.st.lat, lng: s.st.lon }, "⚡ " + (s.st.name || "დამტენი"), s.st.operator || ""); };
    }
    row.hidden = false;
  }

  return { samplePoints, climb, climbKwh, suggestCharger, cumulative, enhance };
});
