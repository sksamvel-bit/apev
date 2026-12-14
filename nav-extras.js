/**
 * nav-extras.js (v3.10.157) - ideas 56-84, each built from scratch and cheap on the MCU2: no map layer, no per-frame work
 * (the heaviest step is a loop over the route once per preview, or a few lines once per GPS fix).
 *
 *  - 58 alert bar: every safety prompt (priority 1) is also shown for 1.5 s as an icon + word, even when the voice is muted
 *  - 60 stepped turn distance (fewer digit changes), 61 "turn now" thresholds
 *  - 68 GPS jump guard: a fix worse than 60 m or an impossible jump is dropped (at most 10 s), so no reroute is wasted on it
 *  - 69 wrong way on a one-way street (OSM `oneway` of the speed-limit tiles already loaded), 3 fixes in a row, strict
 *  - 70 / 72 speed bumps, railway crossings, schools (school hours only) and, at night, unsignalled pedestrian crossings
 *  - 73 predicted destination from the local trip log, 74 route briefing + alternative labels
 *  - 75 starred places, 76 back-seat reminder, 67 text size
 *  - 77 arrival target + charge plan, 78 "charge to N % here" at a DC charger, 79 / 80 AC rate by car origin, hotel chargers,
 *    81 stretches without a fast charger, 82 load (roof box, bikes, trailer, passengers), 83 ☕ WC 🛒 near DC chargers,
 *    84 border notes for Turkey / Armenia
 *
 * Every number here is an estimate (no BMS, no live charger status). UMD: the pure helpers run under Node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NavExtras = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const RAD = Math.PI / 180;
  function hav(aLat, aLng, bLat, bLng) {
    const dLat = (bLat - aLat) * RAD, dLon = (bLng - aLng) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * RAD) * Math.cos(bLat * RAD) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }
  function angleDiff(a, b) { return Math.abs(((a - b) % 360 + 540) % 360 - 180); }
  function bearing(aLat, aLng, bLat, bLng) {
    const y = Math.sin((bLng - aLng) * RAD) * Math.cos(bLat * RAD);
    const x = Math.cos(aLat * RAD) * Math.sin(bLat * RAD) - Math.sin(aLat * RAD) * Math.cos(bLat * RAD) * Math.cos((bLng - aLng) * RAD);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }
  const kwOf = (st) => parseFloat(String((st && st.power) || "").replace(",", ".")) || 0;

  // ------------------------------------------------------------------ 60 / 61: turn distance
  /** Stepped distance for the turn banner: ≥10 km whole km, ≥1 km 0.1 km, 300-999 m in 50 m, below that 10 m. */
  function stepDist(m) {
    if (!isFinite(m) || m < 0) m = 0;
    if (m >= 9950) return Math.round(m / 1000) + " კმ";
    if (m >= 950) return (Math.round(m / 100) / 10).toFixed(1) + " კმ";
    if (m >= 300) return Math.round(m / 50) * 50 + " მ";
    return Math.max(10, Math.round(m / 10) * 10) + " მ";
  }
  /** "Turn now" starts at 150 m in town, 300 m above 70 km/h. */
  function turnNowM(kmh) { return kmh > 70 ? 300 : 150; }

  // ------------------------------------------------------------------ 68: GPS jump guard
  /**
   * accept(fix {t, lat, lng, acc}) -> true when the fix may be used. Dropped: accuracy worse than 60 m, or an implied speed over
   * 250 km/h for a jump over 50 m, while a good fix is less than 10 s old. After 10 s of drops the next fix is taken anyway
   * (the car may really be somewhere else), so the position freezes for 10 s at most.
   */
  function createGpsGuard(opts = {}) {
    const maxAcc = opts.maxAcc || 60, maxMs = opts.maxMs || 10000, maxMps = (opts.maxKmh || 250) / 3.6;
    let good = null, dropping = 0, drops = 0;
    return {
      accept(f) {
        if (!f || !isFinite(f.lat) || !isFinite(f.lng)) return false;
        const t = isFinite(f.t) ? f.t : Date.now();
        if (good && t - good.t < maxMs && !(dropping && t - dropping >= maxMs)) {
          const bad = (f.acc != null && f.acc > maxAcc) ||
            (() => { const d = hav(good.lat, good.lng, f.lat, f.lng), dt = Math.max(0.2, (t - good.t) / 1000); return d > 50 && d / dt > maxMps; })();
          if (bad) { if (!dropping) dropping = t; drops++; return false; }
        }
        dropping = 0;
        // only a precise fix becomes the reference: a coarse first fix (network location, km off) must not make the
        // real fixes after it look like jumps
        if (f.acc == null || f.acc <= maxAcc) good = { t, lat: f.lat, lng: f.lng };
        return true;
      },
      drops: () => drops,
    };
  }

  // ------------------------------------------------------------------ 70 / 72: hazards for the driver
  /** School hours: Monday-Friday 08:00-15:00, from 15 September to 15 June (the Georgian school year). */
  function isSchoolTime(d) {
    const dow = d.getDay(), h = d.getHours() + d.getMinutes() / 60, m = d.getMonth() + 1, day = d.getDate();
    if (dow === 0 || dow === 6 || h < 8 || h >= 15) return false;
    const inYear = (m > 9 || (m === 9 && day >= 15)) || (m < 6 || (m === 6 && day <= 15));
    return inYear;
  }
  /** Keeps what matters now: a school only in school hours, a pedestrian crossing only in the dark above 30 km/h (and when on). */
  function filterHazards(list, ctx) {
    const c = ctx || {};
    return (list || []).filter((h) => {
      if (h.kind === "school") return isSchoolTime(c.date || new Date());
      if (h.kind === "xwalk") return !!c.xwalk && !!c.dark && c.kmh > 30;
      return true;
    });
  }
  function hazardText(h) {
    const d = Math.max(10, Math.round(h.distanceMeters / 10) * 10);
    if (h.kind === "bump") return "🔺 ბარიერი " + d + " მ-ში";
    if (h.kind === "rail") return "🚂 რკინიგზის გადასასვლელი " + d + " მ-ში";
    if (h.kind === "school") return "🏫 სკოლა მარშრუტზე, შეანელე";
    if (h.kind === "xwalk") return "🚶 გადასასვლელი " + d + " მ-ში";
    return "";
  }

  // ------------------------------------------------------------------ 69: wrong way on a one-way street
  /**
   * feed({ wayId, ow (1 / -1 / 0), segBrg, hdg, kmh, acc }) -> true once when the car drives against a one-way street: 3 fixes
   * in a row more than 150° off the allowed direction, faster than 13 km/h, GPS accuracy better than 10 m. A way is not
   * warned twice within 5 minutes.
   */
  function createWrongWay() {
    let strikes = 0, lastWay = null;
    const warned = new Map();
    return {
      feed(x, now = Date.now()) {
        const ok = x && x.ow && Number.isFinite(x.segBrg) && Number.isFinite(x.hdg) && x.kmh >= 13 && x.acc != null && x.acc < 10;
        if (!ok) { strikes = 0; return false; }
        const allowed = x.ow === -1 ? (x.segBrg + 180) % 360 : x.segBrg;
        if (angleDiff(x.hdg, allowed) <= 150) { strikes = 0; return false; }
        if (x.wayId !== lastWay) { lastWay = x.wayId; strikes = 0; }
        strikes++;
        if (strikes < 3) return false;
        const w = warned.get(x.wayId);
        if (w && now - w < 300000) return false;
        warned.set(x.wayId, now);
        if (warned.size > 200) warned.clear();
        return true;
      },
    };
  }

  // ------------------------------------------------------------------ 73: predicted destination
  /**
   * The place this car usually drives to at this time: trips of the local log that started within an hour of now (same kind of
   * day: weekday / weekend) and within 1 km of here, and ended within 300 m of a known place (home, work, a star, a recent one).
   * Needs 3 such trips; returns { place, n } or null. A place closer than 1 km is not offered.
   */
  function predictDest(trips, now, pos, places) {
    if (!pos || !Array.isArray(trips) || !Array.isArray(places) || !places.length) return null;
    const d = new Date(now), wk = (x) => x === 0 || x === 6, hNow = d.getHours() + d.getMinutes() / 60;
    const counts = new Map();
    for (const t of trips) {
      if (!t || !t.start || !Array.isArray(t.from) || !Array.isArray(t.to)) continue;
      const s = new Date(t.start), h = s.getHours() + s.getMinutes() / 60;
      let dh = Math.abs(h - hNow); if (dh > 12) dh = 24 - dh;
      if (dh > 1 || wk(s.getDay()) !== wk(d.getDay())) continue;
      if (hav(pos.lat, pos.lng, t.from[0], t.from[1]) > 1000) continue;
      let best = null, bd = 300;
      for (const p of places) {
        if (!p || !isFinite(p.lat)) continue;
        const dd = hav(t.to[0], t.to[1], p.lat, p.lng);
        if (dd <= bd) { bd = dd; best = p; }
      }
      if (best) counts.set(best, (counts.get(best) || 0) + 1);
    }
    let out = null;
    for (const [p, n] of counts) if (n >= 3 && (!out || n > out.n) && hav(pos.lat, pos.lng, p.lat, p.lng) > 1000) out = { place: p, n };
    return out;
  }

  // ------------------------------------------------------------------ 74: briefing + alternative labels
  /** How many of `pts` ([{lat, lon}]) lie within maxM of the route [[lat, lng]]. Box filter first, then segment distance. */
  function countNear(route, pts, maxM = 30) {
    if (!route || route.length < 2 || !pts || !pts.length) return 0;
    let s = 90, n = -90, w = 180, e = -180;
    for (const p of route) { if (p[0] < s) s = p[0]; if (p[0] > n) n = p[0]; if (p[1] < w) w = p[1]; if (p[1] > e) e = p[1]; }
    const pad = 0.001;
    let c = 0;
    for (const q of pts) {
      const lat = q.lat, lon = q.lon != null ? q.lon : q.lng;
      if (!(lat >= s - pad && lat <= n + pad && lon >= w - pad && lon <= e + pad)) continue;
      const kx = 111320 * Math.cos(lat * RAD), ky = 110540;
      for (let i = 0; i < route.length - 1; i++) {
        const a = route[i], b = route[i + 1];
        if ((a[0] - lat > 0.01 && b[0] - lat > 0.01) || (lat - a[0] > 0.01 && lat - b[0] > 0.01)) continue;
        const ax = (a[1] - lon) * kx, ay = (a[0] - lat) * ky, bx = (b[1] - lon) * kx, by = (b[0] - lat) * ky;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
        if (Math.hypot(ax + t * dx, ay + t * dy) <= maxM) { c++; break; }
      }
    }
    return c;
  }
  /** "📷 3 · ⚠️ 1 · ⛰ +420 მ · 14 მოხვევა" (zeros left out). */
  function briefing(b) {
    const bits = [];
    if (b.cams > 0) bits.push("📷 " + b.cams);
    if (b.haz > 0) bits.push("⚠️ " + b.haz);
    if (b.up > 30) bits.push("⛰ +" + Math.round(b.up) + " მ");
    if (b.turns > 0) bits.push(b.turns + " მოხვევა");
    return bits.join(" · ");
  }
  /** Turns a driver has to make: routing.js steps (icon) or raw OSRM steps (maneuver type + modifier); not straight on / arrival. */
  function countTurns(steps) {
    let n = 0;
    for (const s of steps || []) {
      if (!s) continue;
      if (s.icon != null) { if (/left|right|u-?turn|roundabout/.test(String(s.icon))) n++; continue; }
      const m = s.maneuver || {}, type = String(m.type || ""), mod = String(m.modifier || "");
      if (/^(depart|arrive|new name)$/.test(type)) continue;
      if (/roundabout|rotary/.test(type) || /left|right|uturn/.test(mod)) n++;
    }
    return n;
  }
  /** Label of an alternative against the chosen route: "24 წთ · +3 წთ · −6 კმ · 2 ნაკლები 📷". */
  function altLabel(alt, best) {
    const mins = Math.max(1, Math.round(alt.durSec / 60));
    const dm = Math.round((alt.durSec - best.durSec) / 60), dkm = Math.round((alt.distM - best.distM) / 1000);
    const bits = [mins + " წთ"];
    if (dm) bits.push((dm > 0 ? "+" : "−") + Math.abs(dm) + " წთ");
    if (dkm) bits.push((dkm > 0 ? "+" : "−") + Math.abs(dkm) + " კმ");
    if (isFinite(alt.cams) && isFinite(best.cams) && alt.cams !== best.cams) {
      const dc = alt.cams - best.cams;
      bits.push(Math.abs(dc) + (dc < 0 ? " ნაკლები" : " მეტი") + " 📷");
    }
    return bits.join(" · ");
  }

  // ------------------------------------------------------------------ 77-82: EV
  /** On-board AC charger: an EU car takes ~11 kW from a 22 kW station (3 phases); a US import ~7 kW (one phase). An estimate. */
  function acKw(stationKw, origin) { return Math.min(stationKw > 0 ? stationKw : 11, origin === "us" ? 7 : 11); }
  /** Extra consumption for what the car carries (ADAC measurements, rounded): fractions added to the flat estimate. */
  function loadFactor(o) {
    const x = o || {};
    let f = 0;
    if (x.box) f += 0.12;                     // roof box
    if (x.bikes === "roof") f += 0.15;        // bikes on the roof
    else if (x.bikes === "rear") f += 0.05;   // bikes on a rear rack
    if (x.trailer) f += 0.35;                 // a light trailer
    const pax = Math.max(0, Math.min(4, Number(x.pax) || 0));
    f += pax * 0.015;                         // each passenger besides the driver
    return Math.round(f * 1000) / 1000;
  }
  const HOTEL_RE = /hotel|სასტუმრო|resort|guest ?house|hostel|lodge|motel|სტუმართა/i;
  function isHotel(st) { return !!st && HOTEL_RE.test(String(st.name || "") + " " + String(st.address || "")); }

  /** DC chargers (> 22 kW) along the route: [{ st, kw, m (along), off (m from the route) }], sorted by m. */
  function chargersAlong(route, chargers, maxOffM = 2000, minKw = 23) {
    if (!route || route.length < 2) return [];
    const cum = [0];
    for (let i = 1; i < route.length; i++) cum.push(cum[i - 1] + hav(route[i - 1][0], route[i - 1][1], route[i][0], route[i][1]));
    const step = Math.max(1, Math.floor(route.length / 400)), out = [];
    for (const c of chargers || []) {
      const kw = kwOf(c);
      if (kw < minKw || !isFinite(c.lat) || !isFinite(c.lon)) continue;
      let bd = Infinity, bi = 0;
      for (let i = 0; i < route.length; i += step) {
        if (Math.abs(route[i][0] - c.lat) > 0.03 || Math.abs(route[i][1] - c.lon) > 0.04) continue;
        const d = hav(route[i][0], route[i][1], c.lat, c.lon);
        if (d < bd) { bd = d; bi = i; }
      }
      if (bd <= maxOffM) out.push({ st: c, kw, m: cum[bi], off: bd });
    }
    out.sort((a, b) => a.m - b.m);
    return { list: out, total: cum[cum.length - 1] };
  }

  /**
   * 81: stretches longer than minKm without a DC charger near the route (start and end count as the edges): [{ fromKm, toKm, km,
   * fromName, toName }]. Says nothing about the battery: it is shown so a driver to Mestia knows before leaving.
   */
  function desertStretches(route, chargers, minKm = 60) {
    const a = chargersAlong(route, chargers);
    if (!a.total || a.total < minKm * 1000) return [];
    const marks = [{ m: 0, name: null }].concat(a.list.map((x) => ({ m: x.m, name: x.st.name || "" })), [{ m: a.total, name: null }]);
    const out = [];
    for (let i = 1; i < marks.length; i++) {
      const km = (marks[i].m - marks[i - 1].m) / 1000;
      if (km > minKm) out.push({ fromKm: Math.round(marks[i - 1].m / 1000), toKm: Math.round(marks[i].m / 1000), km: Math.round(km), fromName: marks[i - 1].name, toName: marks[i].name });
    }
    return out;
  }

  /**
   * 77: a charge plan to arrive with `target` %. mode "few" = as few stops as possible (the farthest charger reached with 8 %+),
   * "fast" = the most powerful charger in the far half of the reach. Each stop charges to what the next leg needs (+ the target
   * at the end, at most 80 %). chargeMin(st, from, to) gives minutes (route-extras' taper model). Returns { stops, ok }.
   */
  function planCharges(route, chargers, o) {
    const a = chargersAlong(route, chargers);
    const per = (o.per100 || 16) / 100, usable = o.usable || 60, total = a.total || 0;
    const extraPerM = total > 0 ? (o.extra || 0) / total : 0;
    const pct = (meters) => (meters / 1000 * per + meters * extraPerM) / usable * 100;   // % for a stretch
    const target = o.target || 15, reserve = 8;
    let soc = o.socNow, at = 0;
    const stops = [];
    for (let guard = 0; guard < 5; guard++) {
      if (soc - pct(total - at) >= target) return { stops, ok: true };
      const reach = a.list.filter((x) => x.m > at + 1000 && soc - pct(x.m - at) - pct(x.off) >= reserve);
      if (!reach.length || stops.length >= 4) return { stops, ok: false };
      let pick;
      if (o.mode === "fast") {
        const far = reach[reach.length - 1].m, half = reach.filter((x) => x.m >= at + (far - at) / 2);
        pick = half.reduce((b, x) => (!b || x.kw > b.kw || (x.kw === b.kw && x.m > b.m) ? x : b), null);
      } else pick = reach[reach.length - 1];
      const arrive = soc - pct(pick.m - at) - pct(pick.off);
      // enough for the rest with the target, or (when no single charge can do it) 80 % and on to the next charger
      const need = pct(total - pick.m) + target + 3;
      const to = Math.min(80, Math.max(arrive + 5, Math.ceil(need)));
      stops.push({ st: pick.st, kw: pick.kw, alongKm: Math.round(pick.m / 1000), arrive: Math.round(arrive), to, min: o.chargeMin ? o.chargeMin(pick, arrive, to) : null });
      soc = to - pct(pick.off); at = pick.m;
    }
    return { stops, ok: false };
  }

  /** 78: the % to charge to here for the rest of the trip (+ target + 5 % margin), at most 90; null when already enough. */
  function chargeHere(socNow, remainKm, per100, usable, target) {
    if (!(usable > 0) || !(remainKm >= 0)) return null;
    const need = Math.ceil(remainKm * per100 / 100 / usable * 100 + target + 5);
    if (need <= socNow) return null;
    return Math.min(90, need);
  }

  /** Notes for a charger popup: hotel ("probably guests only"), a US car at a CCS2 station (adapter), ☕ WC 🛒 near it. */
  function chargerNotes(st, origin, amen) {
    const out = [];
    if (isHotel(st)) out.push("🏨 სასტუმროს დამტენი: ალბათ მხოლოდ სტუმრებისთვის (წინასწარ დარეკე)");
    if (origin === "us" && /CCS/i.test(String(st.type || "")) && kwOf(st) > 22) out.push("🇺🇸 აშშ-ის მანქანას CCS2 ადაპტერი სჭირდება (თუ მანქანა მას უჭერს მხარს)");
    if (amen) {
      const a = [];
      if (/c/.test(amen)) a.push("☕");
      if (/w/.test(amen)) a.push("WC");
      if (/s/.test(amen)) a.push("🛒");
      if (a.length) out.push(a.join(" ") + " 200 მ-ში (OSM)");
    }
    return out;
  }
  function chargerKey(lat, lon) { return Number(lat).toFixed(4) + "," + Number(lon).toFixed(4); }

  /** 84: border notes (text only: no live data, no charger coordinates outside Georgia). */
  function borderNotes(addr) {
    const c = String(addr || "");
    if (/თურქეთი|türkiye|turkey/i.test(c)) return "🇹🇷 თურქეთი: Tesla Supercharger ტრაბზონშია (tesla.com/findus), CCS2; Sarpi-ზე რიგი ხშირია";
    if (/სომხეთი|armenia|հայաստան/i.test(c)) return "🇦🇲 სომხეთი: დამტენები Plug.am / Amperion აპებში; კონექტორი წინასწარ შეამოწმე (CCS2)";
    return "";
  }

  // ------------------------------------------------------------------ 58: alert bar icons
  function alertIcon(text) {
    const t = String(text || "");
    if (/კამერ/.test(t)) return "📷";
    if (/სიჩქარ/.test(t)) return "⏱";
    if (/ყინულ|თოვ/.test(t)) return "❄️";
    if (/წვიმ/.test(t)) return "🌧";
    if (/შუქნიშან/.test(t)) return "🚦";
    if (/ცალმხრივ/.test(t)) return "⛔";
    if (/გადასასვლელ/.test(t)) return "🚶";
    return "⚠️";
  }
  /** The short word for the bar: the prompt without "ყურადღება," and without trailing detail, at most 34 characters. */
  function alertWord(text) {
    let t = String(text || "").replace(/^ყურადღება[,!.]?\s*/, "").trim();
    return t.length > 34 ? t.slice(0, 33) + "…" : t;
  }

  // ------------------------------------------------------------------ browser glue
  function mount() {
    if (typeof window === "undefined" || typeof document === "undefined" || window.__navExtras) return;
    window.__navExtras = true;
    const q = location.search;
    const off = (name) => new RegExp("[?&]" + name + "=0(&|$)").test(q);
    const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (_) {} return null; };
    const toast = (m, type, ms) => { if (window.showToast) window.showToast(m, type || "info", ms || 3000); };
    const speak = (t) => { const sp = window.speechAssistant; if (sp && sp.speak) sp.speak(t); };
    if (off("look157")) document.documentElement.classList.add("no157");   // v3.10.157: the new looks off (the old ones back)
    if (off("look160")) document.documentElement.classList.add("no160");   // v3.10.160: bigger turn banner / chips off (the old look back)
    const isDark = (p) => {
      if (document.body.classList.contains("night-mode-active") || document.documentElement.classList.contains("gmap-dim")) return true;
      const DE = window.DriveExtras;
      return !!(p && DE && DE.sunPosition && DE.sunPosition(new Date(), p.lat, p.lng).elev < -1);
    };

    // ---- 58: the alert bar ----
    let barTimer = 0;
    window.NavExtras.flash = (text) => {
      if (off("alertbar")) return;
      let bar = document.getElementById("alert-bar");
      if (!bar) { bar = document.createElement("div"); bar.id = "alert-bar"; bar.className = "alert-bar"; bar.setAttribute("aria-live", "assertive"); document.body.appendChild(bar); }
      bar.textContent = alertIcon(text) + " " + alertWord(text);
      bar.classList.add("show");
      clearTimeout(barTimer);
      barTimer = setTimeout(() => bar.classList.remove("show"), 1500);
    };

    // ---- 67: text size ----
    const applySize = (v) => {
      const h = document.documentElement;
      h.classList.toggle("txt-l", v === "l"); h.classList.toggle("txt-xl", v === "xl");
      document.querySelectorAll(".txt-size-btn").forEach((b) => b.classList.toggle("active", (b.dataset.size || "") === (v || "")));
    };
    applySize(ls("tesla_nav_txt") || "");

    // ---- settings (saved at once on change) ----
    const bindSel = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      const v = ls(key); if (v != null) el.value = v;
      el.addEventListener("change", () => { ls(key, el.value === "" ? null : el.value); });
    };
    const startSettings = () => {
      document.querySelectorAll(".txt-size-btn").forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); const v = b.dataset.size || ""; ls("tesla_nav_txt", v || null); applySize(v); }));
      bindSel("input-arrive-target", "tesla_nav_arrive_target");
      bindSel("input-car-origin", "tesla_nav_car_origin");
      bindSel("input-load", "tesla_nav_load");
      bindSel("input-pax", "tesla_nav_pax");
      const bs = document.getElementById("input-backseat");
      if (bs) { bs.checked = ls("tesla_nav_backseat") === "1"; bs.addEventListener("change", () => ls("tesla_nav_backseat", bs.checked ? "1" : null)); }
      applySize(ls("tesla_nav_txt") || "");
    };

    // ---- per accepted GPS fix (app.js window.__navFixHook): wrong way (69), hazards on our map (70, 72) ----
    const ww = createWrongWay();
    let prevFix = null, moveHdg = null, hazSaid = new Set(), hazEl = null;
    window.__navFixHook = (f) => {
      // heading from the movement itself (the browser's coords.heading is often null; app.js snaps its own to the road)
      let hdg = Number.isFinite(f.rawHdg) ? f.rawHdg : null;
      if (prevFix && hav(prevFix.lat, prevFix.lng, f.lat, f.lng) >= 12) { moveHdg = bearing(prevFix.lat, prevFix.lng, f.lat, f.lng); prevFix = f; }
      else if (!prevFix) prevFix = f;
      // slow (fixes under 12 m apart) and no browser heading: the last movement bearing, else app.js's smoothed heading
      if (hdg == null) hdg = moveHdg != null ? moveHdg : (window.__carFix && Number.isFinite(window.__carFix.headingDeg) ? window.__carFix.headingDeg : null);
      const sl = window.speedLimitEngine;
      if (!off("wrongway") && sl && typeof sl.osmLookup === "function" && hdg != null) {
        let w = null; try { w = sl.osmLookup(f.lat, f.lng); } catch (_) {}
        // a divided road is two one-way ways a few metres apart: a legal way for this heading close by = no warning
        if (w && ww.feed({ wayId: w.id, ow: w.ow, segBrg: w.segBrg, hdg, kmh: f.kmh, acc: f.acc }) &&
            !(typeof sl.legalWayNear === "function" && sl.legalWayNear(f.lat, f.lng, hdg, 35))) {
          speak("ყურადღება, ცალმხრივი ქუჩაა, საპირისპირო მიმართულებით მიდიხართ");
          toast("⛔ ცალმხრივი ქუჩა: საპირისპირო მიმართულებით მიდიხარ (OSM)", "error", 7000);
        }
      }
      // our map's navigation (Google mode does this itself in gmap.js)
      const re = window.routingEngine, ts = window.trafficSignalsEngine;
      if (!hazEl) hazEl = document.getElementById("hazard-alert");
      if (!re || !re.isNavigating || window.__gmapNavigating || !ts || typeof ts.findUpcomingHazards !== "function" || !hazEl) { if (hazEl && hazEl.classList.contains("active")) hazEl.classList.remove("active"); return; }
      let list = [];
      try { list = filterHazards(ts.findUpcomingHazards({ lat: f.lat, lng: f.lng }, hdg, re.activeRoute && re.activeRoute.coordinates), { kmh: f.kmh, dark: isDark(f), xwalk: !off("xwalk") }); } catch (_) { list = []; }
      const text = list.map(hazardText).filter(Boolean).join("\n");
      if (hazEl.textContent !== text) hazEl.textContent = text;
      hazEl.classList.toggle("active", !!text);
      if (hazSaid.size > 300) hazSaid = new Set();
      for (const h of list) {
        const k = h.kind + h.lat.toFixed(5) + "," + h.lon.toFixed(5);
        if (hazSaid.has(k) || (h.kind === "bump" && h.distanceMeters > 120)) continue;
        if (h.kind === "bump" && f.kmh < 25) continue;   // 71: a bump chime only when it matters
        hazSaid.add(k);
        if (h.kind === "bump") { try { if (window.speechAssistant) window.speechAssistant.playChime("alert"); } catch (_) {} }
        else if (h.kind === "rail") speak("ყურადღება, რკინიგზის გადასასვლელი");
        else if (h.kind === "school") speak("ყურადღება, სკოლის ზონა, შეანელეთ");
        else if (h.kind === "xwalk") speak("ყურადღება, ქვეითთა გადასასვლელი");
      }
    };

    // ---- 76: back-seat reminder on arrival (opt-in), 78: "charge to N % here" at a DC charger ----
    window.addEventListener("nav:arrive", () => {
      if (ls("tesla_nav_backseat") !== "1") return;
      const wx = window.weatherEngine && window.weatherEngine.cachedData;
      const t = wx && isFinite(wx.tempExact) ? wx.tempExact : null;
      if (t == null || (t < 24 && t > 0)) return;
      toast("👶🐕 უკანა სავარძელი შეამოწმე (" + Math.round(t) + "°)", "warning", 10000);
      speak("ყურადღება, უკანა სავარძელი შეამოწმეთ");
    });
    // ---- 101 (v3.10.160): one-time hints for features that are easy to miss: only while parked, at most one per page load,
    // each at most twice on this device, 4 s, plain box (no animation). ?hints=0 turns them off. ----
    let hintShown = false;
    const hint = (id, text) => {
      if (hintShown || off("hints") || !(window.hasRealFix || window.__lastGpsAt)) return;
      if ((window.currentSpeedKmhForLock || 0) >= 3) return;
      const key = "tesla_nav_hint_" + id, n = parseInt(ls(key) || "0", 10) || 0;
      if (n >= 2) return;
      hintShown = true; ls(key, String(n + 1));
      const el = document.createElement("div");
      el.className = "hint-chip"; el.setAttribute("role", "status"); el.textContent = "💡 " + text;
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 4000);
    };
    window.addEventListener("nav:start", (e) => {
      const d = e.detail || {};
      if (d.resumed) return;
      setTimeout(() => { if (document.body.classList.contains("gmap-navigating")) hint("compass", "კომპასზე შეხება: მთელი მარშრუტი"); }, 3000);
    });
    const later = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); };   // (unref: Node tests do not wait for it)
    later(() => {
      if (document.body.classList.contains("gmap-open") && !document.body.classList.contains("gmap-navigating")) hint("longpress", "რუკაზე ხანგრძლივი დაჭერა: ადგილი და მარშრუტი");
    }, 20000);
    later(() => {
      if (!document.body.classList.contains("gmap-navigating") && !document.documentElement.classList.contains("txt-l") && !document.documentElement.classList.contains("txt-xl")) hint("textsize", "⚙️ პარამეტრებში: ტექსტის ზომა ა / ა+ / ა++");
    }, 90000);

    const chargeSaid = new Set();
    function checkChargeHere() {
      const be = window.batteryEngine, ce = window.chargersEngine, p = window.currentPos, cf = window.__carFix;
      if (!be || !ce || !p || !cf || cf.speedMs > 0.6 || !window.__lastGpsAt || Date.now() - window.__lastGpsAt > 8000) return;
      const re = window.routingEngine;
      let remainKm = null;
      if (re && re.isNavigating && re.activeRoute && typeof re.remainingRouteMeters === "function") remainKm = re.remainingRouteMeters(p) / 1000;
      else if (window.__gmapNavigating) {
        let trip = null; try { trip = JSON.parse(ls("tesla_nav_trip") || "null"); } catch (_) {}
        if (trip && trip.dest && isFinite(trip.dest.lat)) remainKm = hav(p.lat, p.lng, trip.dest.lat, trip.dest.lng) / 1000 * 1.3;   // straight line x1.3: an estimate
      }
      if (remainKm == null || remainKm < 5) return;
      const st = (ce.chargers || []).find((c) => kwOf(c) > 22 && Math.abs(c.lat - p.lat) < 0.001 && Math.abs(c.lon - p.lng) < 0.0013 && hav(p.lat, p.lng, c.lat, c.lon) < 60);
      if (!st || chargeSaid.has(st.key)) return;
      chargeSaid.add(st.key);
      const cfg = be.getModelConfig(), usable = cfg.usableKwh || cfg.batteryKwh;
      const target = Number(ls("tesla_nav_arrive_target")) || 15;
      const to = chargeHere(be.currentSoC, remainKm, cfg.consumptionPer100Km * (typeof window.consumptionCalibration === "function" ? window.consumptionCalibration() : 1), usable, target);
      if (to == null) { toast("🔋 " + be.currentSoC + "% საკმარისია დანიშნულებამდე (" + target + "% რჩება, შეფასება)", "success", 6000); return; }
      const RX = window.RouteExtras, peak = RX && RX.carPeakKw ? RX.carPeakKw(cfg) : 170;
      const e = RX && RX.chargeEstimate ? RX.chargeEstimate(be.currentSoC, to, usable, kwOf(st), peak, st.price) : null;
      toast("⚡ აქ დაიმუხტე " + to + "%-მდე" + (e ? " (~" + e.min + " წთ" + (e.gel != null ? ", ~" + e.gel + " ₾" : "") + ")" : "") + ": დანიშნულებაზე ~" + target + "% დაგრჩება (შეფასება)", "info", 12000);
    }

    // ---- 83: ☕ WC 🛒 near DC chargers (one server list, read once) ----
    let amen = null, amenAt = 0;
    window.NavExtras.chargerNotesFor = async (st) => {
      if (!amen && Date.now() - amenAt > 300000) {
        amenAt = Date.now();
        // the server may still be making its first list (t = 0, empty): ask again after 5 min instead of keeping the empty one
        try { const r = await fetch("/api/charger-amenities", { cache: "no-store" }); const j = r.ok ? await r.json() : null; if (j && j.map && j.t > 0) amen = j.map; } catch (_) {}
      }
      return chargerNotes(st, ls("tesla_nav_car_origin") || "eu", amen ? amen[chargerKey(st.lat, st.lon)] : "");
    };

    const start = () => {
      startSettings();
      setInterval(checkChargeHere, 10000);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  }

  const api = { stepDist, turnNowM, createGpsGuard, isSchoolTime, filterHazards, hazardText, createWrongWay, predictDest, countNear, briefing, countTurns, altLabel,
    acKw, loadFactor, isHotel, chargersAlong, desertStretches, planCharges, chargeHere, chargerNotes, chargerKey, borderNotes, alertIcon, alertWord, hav };
  if (typeof window !== "undefined") { window.NavExtras = Object.assign(window.NavExtras || {}, api); if (typeof document !== "undefined") mount(); return window.NavExtras; }
  return api;
});
