/**
 * drive-extras.js (v3.10.155) - small driving helpers, each built from scratch and each cheap on the MCU2 (no map layer, no
 * per-frame work; the heaviest step is a few arithmetic lines every 10-60 s):
 *
 *  - privacy zone: 300 m around home, work and the trip start; positions there are never sent (ETA link) or kept (learned roads)
 *  - learned roads: a trip where the driver left the planned route and still arrived sooner than planned is noted (local only)
 *  - temporary hazards (👮 / 💥 / 🚧): one tap reports, every signed-in device is warned when one is ahead; 1-2 h then gone
 *  - favorites sync: home / work between the account's devices (car, phone, PC) via /api/favorites
 *  - ETA link: a 30-minute "when do I arrive" page for someone waiting (/eta?t=...), position hidden in the privacy zone
 *  - auto night: the app's night look at sunset, day at sunrise (sun computed here, no API); a manual switch wins until the next one
 *  - low sun ahead: one warning when the sun is low (0-12°) straight ahead while driving
 *  - "home in 24 min": at start, far from home, a chip with the OSRM time; one tap = the route preview
 *
 * UMD: the pure helpers (sunPosition, isPrivate, learnedFrom, hazardAhead) run under Node tests; the rest is browser glue.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DriveExtras = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const RAD = Math.PI / 180;
  function distanceM(a, b) {
    const dLat = (b.lat - a.lat) * RAD, dLon = (b.lng - a.lng) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }
  function angleDiff(a, b) { return Math.abs(((a - b) % 360 + 540) % 360 - 180); }

  /**
   * Sun elevation and azimuth (degrees) for a moment and place (NOAA's simplified solar position; ~0.5° is plenty here).
   * azimuth: 0 = north, 90 = east.
   */
  function sunPosition(date, lat, lng) {
    const jd = date.getTime() / 86400000 + 2440587.5, n = jd - 2451545.0;
    const L = (280.46 + 0.9856474 * n) % 360, g = ((357.528 + 0.9856003 * n) % 360) * RAD;
    const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
    const eps = (23.439 - 0.0000004 * n) * RAD;
    const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda));
    const dec = Math.asin(Math.sin(eps) * Math.sin(lambda));
    const gmst = (18.697374558 + 24.06570982441908 * n) % 24;
    const ha = ((gmst * 15 + lng) * RAD) - ra;
    const phi = lat * RAD;
    const elev = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(ha));
    const az = Math.atan2(-Math.sin(ha), Math.tan(dec) * Math.cos(phi) - Math.sin(phi) * Math.cos(ha));
    return { elev: elev / RAD, az: ((az / RAD) + 360) % 360 };
  }

  /** True when pos is within `radiusM` (300) of any of the given places (home, work, trip start). */
  function isPrivate(pos, places, radiusM = 300) {
    if (!pos) return true;
    return (places || []).some((p) => p && isFinite(p.lat) && isFinite(p.lng) && distanceM(pos, p) < radiusM);
  }

  /**
   * A learned road from one finished trip, or null: the driver left the planned route (a reroute) and arrived at least 1 min and
   * 5 % sooner than planned at the start. leftAt = where the first reroute happened (null inside the privacy zone).
   */
  function learnedFrom(trip, arrivedAt) {
    if (!trip || !trip.reroutes || !(trip.plannedSec > 0)) return null;
    const actualSec = (arrivedAt - trip.startAt) / 1000;
    const saved = trip.plannedSec - actualSec;
    if (!(saved >= 60 && saved >= trip.plannedSec * 0.05)) return null;
    return { t: arrivedAt, dest: String(trip.destName || "").slice(0, 60), plannedMin: Math.round(trip.plannedSec / 60), actualMin: Math.round(actualSec / 60), savedMin: Math.round(saved / 60), leftAt: trip.leftAt || null, reroutes: trip.reroutes };
  }

  /** The nearest live hazard ahead within maxM (cone 35° around the heading; one facing the other way is skipped): {h, dist} or null. */
  function hazardAhead(list, pos, heading, maxM = 700, now = Date.now()) {
    if (!pos || heading == null || !isFinite(heading)) return null;
    let best = null;
    for (const h of list || []) {
      if (h.exp && h.exp < now) continue;
      const p = { lat: h.lat, lng: h.lon };
      const d = distanceM(pos, p);
      if (d > maxM || d < 10) continue;
      const y = Math.sin((p.lng - pos.lng) * RAD) * Math.cos(p.lat * RAD);
      const x = Math.cos(pos.lat * RAD) * Math.sin(p.lat * RAD) - Math.sin(pos.lat * RAD) * Math.cos(p.lat * RAD) * Math.cos((p.lng - pos.lng) * RAD);
      const brg = (Math.atan2(y, x) / RAD + 360) % 360;
      if (angleDiff(brg, heading) > 35) continue;
      if (h.dir != null && angleDiff(h.dir, heading) > 100) continue;
      if (!best || d < best.dist) best = { h, dist: d };
    }
    return best;
  }

  const HAZ = { police: { icon: "👮", name: "პოლიცია" }, crash: { icon: "💥", name: "ავარია" }, works: { icon: "🚧", name: "სამუშაოები" } };

  // ------------------------------------------------------------------ browser glue
  function mount() {
    if (typeof window === "undefined" || typeof document === "undefined" || window.__driveExtras) return;
    window.__driveExtras = true;
    const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (_) {} return null; };
    const toast = (m, type, ms) => { if (window.showToast) window.showToast(m, type || "info", ms || 3000); };
    const q = location.search;
    // Speed / heading as app.js computed them (it falls back to displacement and a smoothed heading when the car browser's
    // coords.speed / coords.heading are null, which is common): { spd m/s, hdg deg | null }. Never the raw GPS fields.
    const num = (x) => typeof x === "number" && isFinite(x);
    const lastFix = () => { const c = window.__carFix; return c ? { spd: num(c.speedMs) ? c.speedMs : 0, hdg: num(c.headingDeg) ? c.headingDeg : null } : null; };
    const carPos = () => (window.currentPos && isFinite(window.currentPos.lat) ? window.currentPos : null);
    const gpsFresh = () => window.__lastGpsAt && Date.now() - window.__lastGpsAt < 6000;
    const favCoords = () => { try { return JSON.parse(ls("tesla_nav_fav_coords") || "{}") || {}; } catch (_) { return {}; } };
    const placeOf = (key) => { const text = ls(key) || ""; const c = text ? favCoords()[text] : null; return c && isFinite(c.lat) ? { text, lat: c.lat, lng: c.lng, name: c.name || "" } : (text ? { text } : null); };
    const homeWork = () => [placeOf("saved_home"), placeOf("saved_work")].filter((p) => p && isFinite(p.lat));

    // ---- 20: unpaved road warning (speed-limit.js checks the OSM surface tag of the cached limit tiles) ----
    const hookUnpaved = () => {
      const sl = window.speedLimitEngine;
      if (!sl) return false;
      // v3.10.156 (45, 46): bus lane / hazard sign / conditional limit from the same OSM road data
      sl.onWayNote = (n) => {
        const sp = window.speechAssistant;
        if (n.kind === "bus") toast("🚌 ავტობუსის ზოლი: არ დაიკავო", "info", 4000);   // v3.10.160 (102): short, a glance
        else if (n.kind === "cond") toast("🚦 პირობითი სიჩქარის ლიმიტი აქ: " + n.value, "info", 5000);
        else if (n.kind === "hazard") {
          toast("⚠️ " + n.value + (n.ahead ? " წინ ~" + n.ahead + " მ-ში" : " (ამ მონაკვეთზე)"), "warning", 6000);
          if (sp && sp.speak) sp.speak("ყურადღება, " + n.value);
        }
      };
      sl.onUnpaved = (u) => {
        const where = u && u.ahead > 0 ? "წინ ~" + (Math.round(u.ahead / 50) * 50) + " მ-ში" : "აქ";
        toast("⚠️ გრუნტის გზა " + where + (u && u.name ? " (" + u.name + ")" : ""), "warning", 5000);
        const sp = window.speechAssistant;
        if (sp && sp.speak) sp.speak("ყურადღება, " + (u && u.ahead > 0 ? "წინ " : "") + "გრუნტის გზა");
      };
      return true;
    };
    if (!hookUnpaved()) { let n = 0; const t = setInterval(() => { if (hookUnpaved() || ++n > 20) clearInterval(t); }, 1000); }

    // ---- privacy zone + learned roads + ETA link: one trip state fed by the nav:* events of gmap.js / routing.js ----
    let trip = null;
    // private: home, work (when their place is known), where this trip started and where it goes (driving home = the destination)
    const privatePlaces = () => homeWork().concat(trip && trip.from ? [trip.from] : [], trip && trip.dest && isFinite(trip.dest.lat) ? [trip.dest] : []);
    const saveTrip = () => ls("tesla_nav_trip", trip ? JSON.stringify(trip) : null);
    window.addEventListener("nav:start", (e) => {
      const d = e.detail || {};
      // a page reload (shift into R) restores the navigation and starts it again: the same trip goes on (start time, start place)
      let old = null; try { old = JSON.parse(ls("tesla_nav_trip") || "null"); } catch (_) {}
      if (old && old.dest && d.dest && Date.now() - old.startAt < 4 * 3600e3 && distanceM(old.dest, d.dest) < 100) trip = old;
      else trip = { startAt: Date.now(), plannedSec: d.durSec || 0, distM: d.distM || 0, destName: d.dest && d.dest.name, dest: d.dest, from: carPos() ? Object.assign({}, carPos()) : null, reroutes: 0, leftAt: null, env: tripEnv() };
      saveTrip();
      if (eta.token) etaPush({ name: (d.dest && d.dest.name) || "დანიშნულება" });
    });
    // ---- 24: after a reroute, "+3 წთ / −2 წთ" against the time that was left on the old route ----
    let lastRemainSec = null, lastRemainAt = 0;
    window.addEventListener("nav:eta", (e) => { const d = e.detail || {}; if (isFinite(d.remainSec)) { lastRemainSec = d.remainSec; lastRemainAt = Date.now(); } });
    window.addEventListener("nav:start", () => { lastRemainSec = null; });
    window.addEventListener("nav:reroute", (e) => {
      const d = e.detail || {};
      if (lastRemainSec == null || !isFinite(d.durSec) || Date.now() - lastRemainAt > 60000) return;
      const left = Math.max(0, lastRemainSec - (Date.now() - lastRemainAt) / 1000);
      const dm = Math.round((d.durSec - left) / 60);
      lastRemainSec = d.durSec; lastRemainAt = Date.now();
      toast(dm === 0 ? "🔄 ახალი მარშრუტი: დრო იგივეა" : "🔄 ახალი მარშრუტი: " + (dm > 0 ? "+" : "−") + Math.abs(dm) + " წთ", dm > 2 ? "warning" : "info", 4000);
    });
    window.addEventListener("nav:reroute", (e) => {
      if (!trip) return;
      trip.reroutes++;
      const from = e.detail && e.detail.from;
      if (!trip.leftAt && from && !isPrivate(from, privatePlaces())) trip.leftAt = { lat: +(+from.lat).toFixed(4), lng: +(+from.lng).toFixed(4) };
      saveTrip();
    });
    // v3.10.156 (34): the last bit on foot: the route ends on the road, the place is 60+ m away (a park, a big building): a QR the
    // phone scans for walking directions (a plain Google Maps link, no key, nothing sent from here). Gone after 60 s or on a tap.
    async function walkCard(dest, from) {
      if (!dest || !from || distanceM(from, dest) < 60) return;
      if (!window.QRCode && window.loadQrLib) { try { await window.loadQrLib(); } catch (_) { return; } }
      if (!window.QRCode) return;
      const old = document.getElementById("walk-card"); if (old) old.remove();
      const card = document.createElement("div");
      card.id = "walk-card"; card.className = "walk-card";
      const t = document.createElement("div"); t.className = "walk-title"; t.textContent = "🚶 ფეხით ~" + Math.round(distanceM(from, dest) / 10) * 10 + " მ: დაასკანერე ტელეფონით";
      const qr = document.createElement("div"); qr.className = "walk-qr";
      card.appendChild(t); card.appendChild(qr);
      card.addEventListener("pointerdown", (e) => e.stopPropagation());
      card.addEventListener("click", (e) => { e.stopPropagation(); card.remove(); });
      document.body.appendChild(card);
      const url = "https://www.google.com/maps/dir/?api=1&destination=" + (+dest.lat).toFixed(6) + "," + (+dest.lng).toFixed(6) + "&travelmode=walking";
      try { new window.QRCode(qr, { text: url, width: 150, height: 150, colorDark: "#0a0d14", colorLight: "#ffffff", correctLevel: window.QRCode.CorrectLevel.M }); } catch (_) { card.remove(); return; }
      setTimeout(() => { if (card.isConnected) card.remove(); }, 60000);
    }
    window.addEventListener("nav:arrive", (e) => {
      walkCard(trip && trip.dest, (e && e.detail && e.detail.pos) || carPos()).catch(() => {});
      // v3.10.156: an 8 s arrival note: the side of the street (OSRM) and the trip's minutes / planned km
      const side = e && e.detail && e.detail.side;
      if (trip) {
        const min = Math.max(1, Math.round((Date.now() - trip.startAt) / 60000));
        toast("🏁 მიხვედით" + (side ? (side === "left" ? " · მარცხნივ" : " · მარჯვნივ") : "") + " · " + min + " წთ" + (trip.distM ? " · " + (trip.distM / 1000).toFixed(1) + " კმ" : ""), "success", 8000);
      }
      const l = learnedFrom(trip, Date.now());
      if (l) {
        let all = []; try { all = JSON.parse(ls("tesla_nav_learned") || "[]"); } catch (_) {}
        if (!Array.isArray(all)) all = [];
        all.push(l); while (all.length > 30) all.shift();
        ls("tesla_nav_learned", JSON.stringify(all));
        toast("🧭 შენი გზა " + l.savedMin + " წთ-ით სწრაფი იყო, ვიდრე დაგეგმილი (პანელში: 🧭)", "success", 5000);
      }
      if (eta.token) etaPush({ arrived: true, remainM: 0, etaAt: Date.now() }, true);
      try { ageSoc(trip); } catch (_) {}   // v3.10.156 (39)
      trip = null; saveTrip();
    });
    window.addEventListener("nav:stop", () => { trip = null; saveTrip(); });
    window.addEventListener("nav:eta", (e) => {
      const d = e.detail || {};
      if (!eta.token) return;
      etaPush({ name: d.name, remainM: d.remainM, etaAt: Date.now() + (d.remainSec || 0) * 1000, pos: d.pos && !isPrivate(d.pos, privatePlaces()) ? { lat: d.pos.lat, lng: d.pos.lng } : null });
    });

    // the link survives a page reload (the car browser reloads on shifting into R): token + expiry in localStorage until it ends
    const eta = { token: null, exp: 0 };
    const etaSet = (token, exp) => {
      eta.token = token || null; eta.exp = token ? exp : 0;
      ls("tesla_nav_eta_share", token ? JSON.stringify({ token, exp }) : null);
      window.dispatchEvent(new CustomEvent("eta:changed"));
    };
    try {
      const sv = JSON.parse(ls("tesla_nav_eta_share") || "null");
      if (sv && /^[0-9a-f]{24}$/.test(sv.token) && sv.exp > Date.now()) {
        eta.token = sv.token; eta.exp = sv.exp;
        setTimeout(() => { if (eta.token === sv.token) etaSet(null); }, sv.exp - Date.now());
      } else if (sv) ls("tesla_nav_eta_share", null);
    } catch (_) {}
    async function etaPush(body, last) {
      try {
        const r = await fetch("/api/eta-share", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.assign({ token: eta.token }, body)) });
        if (r.status === 404) etaSet(null);
        if (last) setTimeout(() => etaSet(null), 1000);
      } catch (_) {}
    }
    /** Starts (or stops) the ETA link; returns the full URL or null. */
    window.etaShareToggle = async function () {
      if (eta.token && eta.exp > Date.now()) {
        const tok = eta.token; etaSet(null);
        try { await fetch("/api/eta-share", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: tok, stop: true }) }); } catch (_) {}
        window.dispatchEvent(new CustomEvent("eta:changed"));
        return null;
      }
      const p = carPos();
      const name = (trip && trip.destName) || "გზაში";
      const r = await fetch("/api/eta-share", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, pos: p && !isPrivate(p, privatePlaces()) ? p : null }) });
      const j = r.ok ? await r.json() : null;
      if (!j || !j.token) { toast("🔗 ბმული ვერ შეიქმნა", "error"); return null; }
      etaSet(j.token, j.exp);
      setTimeout(() => { if (eta.token === j.token) etaSet(null); }, j.exp - Date.now());
      return location.origin + j.url;
    };
    window.etaShareState = () => (eta.token && eta.exp > Date.now() ? { url: location.origin + "/eta?t=" + eta.token, exp: eta.exp } : null);

    // ---- temporary hazards ----
    let hazards = [], hazardsAt = 0, hazardShown = null, goneArm = 0;
    const announced = new Map();
    async function loadHazards() {
      try { const r = await fetch("/api/hazards", { cache: "no-store" }); const j = r.ok ? await r.json() : null; if (j && Array.isArray(j.list)) { hazards = j.list; hazardsAt = Date.now(); } } catch (_) {}
    }
    async function reportHazard(type) {
      const p = carPos(), f = lastFix();
      if (!p || !gpsFresh()) { toast("⚠️ GPS არ არის: ვერ მოინიშნა", "error"); return; }
      const spd = f ? f.spd * 3.6 : 0;
      try {
        const r = await fetch("/api/hazard", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, lat: p.lat, lon: p.lng, dir: spd > 5 && f && f.hdg != null ? f.hdg : null }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok) { hazards = j.list || hazards; toast(HAZ[type].icon + " " + HAZ[type].name + " მოინიშნა: სხვებიც დაინახავენ (" + ({ police: 1, crash: 1.5, works: 2 })[type] + " სთ)", "success", 3000); }
        else toast(j.error === "daily-cap" ? "⚠️ დღის ლიმიტი ამოიწურა" : "⚠️ ვერ მოინიშნა", "error");
      } catch (_) { toast("⚠️ კავშირი არ არის", "error"); }
    }
    function hazardMenu() {
      let box = document.getElementById("hazard-menu");
      if (box) { box.remove(); return; }
      box = document.createElement("div");
      box.id = "hazard-menu";
      box.className = "hazard-menu";
      for (const k of Object.keys(HAZ)) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = HAZ[k].icon + " " + HAZ[k].name;
        b.addEventListener("click", (e) => { e.stopPropagation(); box.remove(); reportHazard(k); });
        box.appendChild(b);
      }
      const sos = document.createElement("button");   // v3.10.156 (53)
      sos.type = "button"; sos.className = "sos"; sos.textContent = "🆘 112";
      sos.addEventListener("click", (e) => { e.stopPropagation(); box.remove(); sosCard(); });
      box.appendChild(sos);
      const mapb = document.createElement("button");   // v3.10.156 (50): "the map is wrong here" -> an OpenStreetMap note
      mapb.type = "button"; mapb.className = "close"; mapb.textContent = "🗺"; mapb.title = "რუკა აქ არასწორია (OSM შენიშვნა)";
      mapb.addEventListener("click", (e) => {
        e.stopPropagation();
        box.textContent = "";
        const reasons = { limit: "ლიმიტი არასწორია", closed: "გზა დაკეტილია", turn: "მოხვევა არასწორია", name: "სახელი არასწორია" };
        for (const k of Object.keys(reasons)) {
          const b = document.createElement("button"); b.type = "button"; b.textContent = reasons[k];
          b.addEventListener("click", (ev) => { ev.stopPropagation(); box.remove(); osmNote(k); });
          box.appendChild(b);
        }
        const x2 = document.createElement("button"); x2.type = "button"; x2.className = "close"; x2.textContent = "✕";
        x2.addEventListener("click", (ev) => { ev.stopPropagation(); box.remove(); });
        box.appendChild(x2);
      });
      box.appendChild(mapb);
      const x = document.createElement("button");
      x.type = "button"; x.className = "close"; x.textContent = "✕";
      x.addEventListener("click", (e) => { e.stopPropagation(); box.remove(); });
      box.appendChild(x);
      box.addEventListener("pointerdown", (e) => e.stopPropagation());
      document.body.appendChild(box);
      setTimeout(() => { if (box.isConnected) box.remove(); }, 10000);
    }
    /**
     * v3.10.156 (53): what to tell 112: the place name (Nominatim reverse, the same proxy as the route weather), the exact
     * coordinates, the road and the nearest hospital found by name search. Shown only on request; nothing is sent anywhere else.
     */
    async function sosCard() {
      const old = document.getElementById("sos-card");
      if (old) old.remove();
      const p = carPos();
      const card = document.createElement("div");
      card.id = "sos-card"; card.className = "sos-card";
      card.addEventListener("pointerdown", (e) => e.stopPropagation());
      const line = (cls, txt) => { const d = document.createElement("div"); d.className = cls; d.textContent = txt; card.appendChild(d); return d; };
      line("sos-title", "🆘 112: გადაუდებელი დახმარება");
      if (!p) line("sos-row", "GPS პოზიცია არ არის");
      else {
        line("sos-coords", p.lat.toFixed(5) + ", " + p.lng.toFixed(5));
        const sl = window.speedLimitEngine;
        const place = line("sos-row", "📍 " + ((sl && sl.currentRoadName && !/^(გზა|—)$/.test(sl.currentRoadName) ? sl.currentRoadName + ", " : "") + "…"));
        const hosp = line("sos-row", "🏥 საავადმყოფო: იძებნება…");
        (async () => {
          try { const r = await fetch("/api/reverse?lat=" + p.lat.toFixed(5) + "&lon=" + p.lng.toFixed(5)); const j = r.ok ? await r.json() : null; place.textContent = place.textContent.replace("…", (j && j.name) || "ადგილი უცნობია"); } catch (_) { place.textContent = place.textContent.replace("…", "ადგილი უცნობია"); }
          try {
            const r = await fetch("/api/search?q=" + encodeURIComponent("საავადმყოფო") + "&lat=" + p.lat.toFixed(3) + "&lon=" + p.lng.toFixed(3));
            const j = r.ok ? await r.json() : [];
            let best = null;
            for (const h of Array.isArray(j) ? j : []) { const d = distanceM(p, { lat: +h.lat, lng: +h.lon }); if (isFinite(d) && (!best || d < best.d)) best = { h, d }; }
            if (best && best.d < 40000) {
              hosp.textContent = "🏥 " + String(best.h.display_name || "").split(",").slice(0, 2).join(",") + " · " + (best.d / 1000).toFixed(1) + " კმ";
              const go = document.createElement("button"); go.type = "button"; go.className = "sos-go"; go.textContent = "➜ წაყვანა";
              go.addEventListener("click", (e) => { e.stopPropagation(); card.remove(); if (window.prepareRoutePreview) window.prepareRoutePreview({ lat: +best.h.lat, lng: +best.h.lon }, "🏥 საავადმყოფო", String(best.h.display_name || "").slice(0, 120)); });
              card.appendChild(go);
            } else hosp.textContent = "🏥 ახლოს საავადმყოფო ვერ მოიძებნა";
          } catch (_) { hosp.textContent = "🏥 ძებნა ვერ მოხერხდა"; }
        })();
      }
      line("sos-hint", "დარეკე ტელეფონიდან 112 და წაუკითხე კოორდინატები");
      const x = document.createElement("button"); x.type = "button"; x.className = "sos-close"; x.textContent = "✕";
      x.addEventListener("click", (e) => { e.stopPropagation(); card.remove(); });
      card.appendChild(x);
      document.body.appendChild(card);
    }

    // ---- 51: bad air (Open-Meteo air quality, free): once per 3 h when the European AQI is "poor" or worse ----
    let airAt = 0, airWarnAt = 0;
    async function checkAir() {
      const p = carPos();
      if (!p || Date.now() - airAt < 60 * 60000 || /[?&]air=0(&|$)/.test(q)) return;
      airAt = Date.now();
      try {
        const r = await fetch("https://air-quality-api.open-meteo.com/v1/air-quality?latitude=" + p.lat.toFixed(2) + "&longitude=" + p.lng.toFixed(2) + "&current=european_aqi,pm2_5,dust");
        const j = r.ok ? await r.json() : null, c = j && j.current;
        if (!c || !(c.european_aqi >= 80) || Date.now() - airWarnAt < 3 * 3600e3) return;
        airWarnAt = Date.now();
        toast("😷 ჰაერი ცუდია (AQI " + Math.round(c.european_aqi) + (c.dust > 50 ? ", მტვერი" : "") + "): ჩართე ჰაერის რეცირკულაცია", "warning", 7000);
      } catch (_) {}
    }

    async function osmNote(reason) {
      const p = carPos();
      if (!p || !gpsFresh()) { toast("⚠️ GPS არ არის", "error"); return; }
      const sl = window.speedLimitEngine;
      try {
        const r = await fetch("/api/osm-note", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lat: p.lat, lon: p.lng, reason, shown: sl && sl.currentLimit, road: sl && sl.currentRoadName }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok) toast("🗺 OSM-ს შენიშვნა გაეგზავნა: რუკის მოხალისეები შეამოწმებენ", "success", 4000);
        else toast(j.error === "owner-only" ? "🗺 მხოლოდ მფლობელს შეუძლია" : j.error === "daily-cap" ? "🗺 დღეში 5-ზე მეტი არა" : "⚠️ ვერ გაიგზავნა", "error", 3500);
      } catch (_) { toast("⚠️ კავშირი არ არის", "error"); }
    }

    function checkHazards() {
      const badge = document.getElementById("hazard-badge");
      window.__hazardsList = hazards;   // v3.10.157 (74): the route briefing counts the live ones on the route
      if (!badge) return;
      const p = carPos(), f = lastFix();
      const spd = f ? f.spd * 3.6 : 0;
      const hit = gpsFresh() && spd > 10 && f && f.hdg != null ? hazardAhead(hazards, p, f.hdg) : null;
      hazardShown = hit;
      const text = hit ? HAZ[hit.h.type].icon + " " + Math.max(50, Math.round(hit.dist / 50) * 50) + " მ" + (hit.h.n > 1 ? " ×" + hit.h.n : "") : "";
      if (badge.textContent !== text) badge.textContent = text;
      badge.classList.toggle("show", !!hit);
      if (hit && !announced.has(hit.h.id)) {
        announced.set(hit.h.id, Date.now());
        // v3.10.157 (71): police reported within 150 m of a fixed camera: the camera prompt already covers it (no second voice)
        const cams = (window.camerasEngine && window.camerasEngine.cameras) || [];
        if (hit.h.type === "police" && cams.some((c) => isFinite(c.lat) && distanceM({ lat: hit.h.lat, lng: hit.h.lon }, { lat: c.lat, lng: c.lon != null ? c.lon : c.lng }) < 150)) return;
        if (window.speechAssistant && window.speechAssistant.speak) window.speechAssistant.speak("ყურადღება, წინ " + HAZ[hit.h.type].name);
        else if (window.speechAssistant && window.speechAssistant.chime) window.speechAssistant.chime();
      }
    }

    // ---- favorites sync (home / work) ----
    const stars = () => { try { const l = JSON.parse(ls("tesla_nav_stars") || "[]"); return Array.isArray(l) ? l.slice(0, 10) : []; } catch (_) { return []; } };
    const snapshot = () => ({ home: placeOf("saved_home"), work: placeOf("saved_work"), stars: stars() });   // v3.10.157 (75): + stars
    let favTimer = 0;
    window.syncFavsSoon = () => { clearTimeout(favTimer); favTimer = setTimeout(syncFavs, 3000); };
    async function syncFavs() {
      let last = null; try { last = JSON.parse(ls("tesla_nav_favs_sync") || "null"); } catch (_) {}
      const cur = snapshot(), curS = JSON.stringify(cur);
      try {
        if (!last || JSON.stringify(last.data) !== curS) {
          if (!cur.home && !cur.work && !cur.stars.length && !last) { /* nothing local yet: just read */ }
          else {
            // v3.10.157: a device last synced before stars existed sends no stars (the server keeps what another device saved)
            // and takes the server's list back
            const noStars = !!(last && last.data && !("stars" in last.data));
            const body = Object.assign({ base: (last && last.t) || 0, code: window.__remoteCode || "" }, cur);
            if (noStars) delete body.stars;
            const r = await fetch("/api/favorites", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
            if (r.ok) { const j = await r.json(); if (j.accepted && !noStars) { ls("tesla_nav_favs_sync", JSON.stringify({ t: j.t || 0, data: cur })); return; } apply(j); }
            return;
          }
        }
        const r = await fetch("/api/favorites", { cache: "no-store" });
        const j = r.ok ? await r.json() : null;
        if (j && j.t > ((last && last.t) || 0)) apply(j);
      } catch (_) {}
    }
    function apply(j) {
      const fc = favCoords();
      for (const [key, f] of [["saved_home", j.home], ["saved_work", j.work]]) {
        if (!f) { ls(key, null); continue; }
        ls(key, f.text);
        if (isFinite(f.lat)) fc[f.text] = { lat: f.lat, lng: f.lng, name: f.name || f.text };
      }
      ls("tesla_nav_fav_coords", JSON.stringify(fc));
      if (Array.isArray(j.stars)) ls("tesla_nav_stars", JSON.stringify(j.stars.slice(0, 10)));
      ls("tesla_nav_favs_sync", JSON.stringify({ t: j.t, data: snapshot() }));
      const h = document.getElementById("input-home-addr"), w = document.getElementById("input-work-addr");
      if (h) h.value = ls("saved_home") || "";
      if (w) w.value = ls("saved_work") || "";
    }

    // ---- 39: the battery % ages with the trip (no BMS: an estimate) and learns this car's real use from the owner's corrections ----
    const CAL_KEY = "tesla_nav_cons_factor", AUTO_KEY = "tesla_nav_soc_auto";
    let autoSetting = false;
    function hookSoc() {
      const be = window.batteryEngine;
      if (!be || be.__calHooked) return !!be;
      be.__calHooked = true;
      const orig = be.setSoC.bind(be);
      be.setSoC = (pct) => {
        const r = orig(pct);
        if (!autoSetting) {   // the owner typed it: compare with what the last trip took by our estimate
          let a = null; try { a = JSON.parse(ls(AUTO_KEY) || "null"); } catch (_) {}
          ls(AUTO_KEY, null);
          // v3.10.159 (audit #10): only a reading that fits a drive (below the start %, at most twice our estimate used) teaches
          // the factor. A higher % typed after charging gave a negative ratio, clamped to 0.5, and pulled the factor down each time.
          const used = a ? a.from - be.currentSoC : NaN;
          if (a && Date.now() - a.t < 6 * 3600e3 && a.from - a.to >= 5 && used > 0 && used <= 2 * (a.from - a.to)) {
            const ratio = Math.max(0.5, Math.min(2, used / (a.from - a.to)));
            const f = calFactor(), nf = Math.max(0.7, Math.min(1.5, f * 0.7 + f * ratio * 0.3));
            ls(CAL_KEY, nf.toFixed(3));
          }
        }
        return r;
      };
      return true;
    }
    function calFactor() { const v = parseFloat(ls(CAL_KEY)); return v >= 0.7 && v <= 1.5 ? v : 1; }
    /** v3.10.160 (104): what the route itself costs beyond flat driving (cold, speed, wind, load as a factor; climb in kWh), taken
     *  from our route's estimate at the start. The aged % uses it, so a mountain trip no longer teaches the car's own factor. */
    function tripEnv() {
      const re = window.routingEngine, bi = re && re.isNavigating && re.activeRoute && re.activeRoute.batteryImpact, RX = window.RouteExtras;
      if (!bi) return null;
      const f = isFinite(bi.factor) ? Math.max(0.7, Math.min(1.8, bi.factor / calFactor())) : 1;
      let climb = 0; try { climb = bi.climb && RX && RX.climbKwh ? Math.max(0, RX.climbKwh(bi.climb)) : 0; } catch (_) {}
      return { f, climbKwh: climb };
    }
    window.consumptionCalibration = calFactor;
    if (!hookSoc()) { let n = 0; const t = setInterval(() => { if (hookSoc() || ++n > 20) clearInterval(t); }, 1000); }
    function ageSoc(trip) {   // called by the first nav:arrive listener while the trip is still known
      const be = window.batteryEngine, tl = window.tripLog;
      if (!be || !trip) return;
      const km = (tl && tl.cur && tl.cur.distM ? tl.cur.distM : trip.distM || 0) / 1000;
      if (!(km >= 3)) return;
      const cfg = be.getModelConfig(), usable = cfg.usableKwh || cfg.batteryKwh;
      const env = trip.env || null, share = trip.distM > 0 ? Math.min(1, km * 1000 / trip.distM) : 1;
      const kwh = km * cfg.consumptionPer100Km / 100 * calFactor() * (env && env.f ? env.f : 1) + (env && env.climbKwh ? env.climbKwh * share : 0);   // v3.10.160 (104)
      const from = be.currentSoC, to = Math.max(1, Math.round(from - kwh / usable * 100));
      if (to >= from) return;
      autoSetting = true; try { be.setSoC(to); } finally { autoSetting = false; }
      ls(AUTO_KEY, JSON.stringify({ from, to, t: Date.now() }));
      if (typeof window.updateBatteryChip === "function") window.updateBatteryChip();
      setTimeout(() => toast("🔋 ~" + to + "% დარჩა? სხვაა? შეცვალე ✎", "info", 8000), 8500);
    }

    // ---- 40: going to a DC charger (the destination or a stop) in the cold: precondition the battery on the way ----
    window.addEventListener("nav:start", (e) => {
      const d = e.detail || {};
      const wx = window.weatherEngine && window.weatherEngine.cachedData;
      if (!wx || !(wx.tempExact < 8)) return;
      const re = window.routingEngine, via = (re && re.activeRoute && re.activeRoute.via) || [];
      const places = (d.dest ? [d.dest] : []).concat(via.filter((v) => !v.done));
      const CL = window.ChargerList, list = (window.chargersEngine && window.chargersEngine.chargers) || [];
      const dc = places.some((p) => list.some((c) => isFinite(c.lat) && distanceM({ lat: c.lat, lng: c.lon }, p) < 80 && (CL ? CL.parsePowerKw(c.power) : 0) >= 40));
      if (!dc) return;
      const key = places.map((p) => (+p.lat).toFixed(3) + "," + (+p.lng).toFixed(3)).join(";");
      if (ls("tesla_nav_precond") === key) return;   // once per charger trip (not again after a reload)
      ls("tesla_nav_precond", key);
      toast("❄️ " + Math.round(wx.tempExact) + "°: ჩართე ბატარეის გათბობა დამტენამდე", "info", 7000);   // v3.10.160 (102): 6 words (was 14)
    });

    // ---- 43: the "mountain pack": a 20+ km trip started while parked: the limit and traffic-light tiles of its first 30 km now ----
    window.addEventListener("nav:start", (e) => {
      const re = window.routingEngine, sl = window.speedLimitEngine, ts = re && re.trafficSignalsEngine;
      const f = lastFix();
      if (!re || !re.isNavigating || !re.activeRoute || !(re.activeRoute.distanceMeters >= 20000) || (f && f.spd * 3.6 > 5) || /[?&]pack=0(&|$)/.test(q)) return;
      const coords = re.activeRoute.coordinates;
      if (ts && typeof ts.fetchSignalsAlongRoute === "function") ts.fetchSignalsAlongRoute(coords, 30, 60).catch(() => {});
      if (sl && typeof sl.prefetchRoute === "function") sl.prefetchRoute(coords, 30, 60).then((n) => { if (n > 5) toast("📦 გზის " + n + " მონაკვეთის ლიმიტები შენახულია (მთაში კავშირის გარეშეც)", "info", 3000); }).catch(() => {});
    });

    // ---- 33: a break after 2 h of driving without a 5-min stop (trip-log.js), with the nearest fast charger; again every hour ----
    let breakAt = 0, breakTrip = 0;
    function checkBreak() {
      const tl = window.tripLog, c = tl && tl.cur;
      if (!c || !(c.movingMs >= 2 * 3600e3)) return;
      if (breakTrip === c.start && Date.now() - breakAt < 3600e3) return;
      breakTrip = c.start; breakAt = Date.now();
      const h = Math.floor(c.movingMs / 3600e3);
      let ch = "";
      const CL = window.ChargerList, p = carPos(), list = window.chargersEngine && window.chargersEngine.chargers;
      if (CL && p && list) {
        const r = CL.buildList(list, p, { fastOnly: true, plug: CL.savedPlug ? CL.savedPlug() : "all", max: 1 })[0];
        if (r && r.km < 40) ch = " · ⚡ " + String(r.st.name || "დამტენი").slice(0, 30) + ", " + CL.formatDistance(r.km);
      }
      toast("☕ " + h + " სთ საჭესთან ხარ: დაისვენე" + ch, "warning", 9000);
      const sp = window.speechAssistant;
      if (sp && sp.speak) sp.speak("ყურადღება, " + h + " საათია გზაში ხარ. დაისვენე");
    }

    // ---- auto night (our look; the Google map follows at its next build: no extra map load) ----
    let nightSun = null;
    /** Has the sun crossed the horizon (sunset or sunrise) between `since` and now? Checked in 10-min steps (max 24 h back). */
    function sunCrossedSince(since, p) {
      const now = Date.now();
      if (now - since > 24 * 3600e3) return true;
      let up = sunPosition(new Date(since), p.lat, p.lng).elev > -1;
      for (let t = since + 600000; t <= now; t += 600000) {
        const u = sunPosition(new Date(t), p.lat, p.lng).elev > -1;
        if (u !== up) return true;
      }
      return sunPosition(new Date(now), p.lat, p.lng).elev > -1 !== up;
    }
    function autoNight(force) {
      if (/[?&]autonight=0(&|$)/.test(q) || ls("tesla_nav_autonight") === "0" || typeof window.applyNightMode !== "function") return;
      const p = carPos() || { lat: 41.7151, lng: 44.8271 };
      const s = sunPosition(new Date(), p.lat, p.lng);
      const night = nightSun == null ? s.elev < -1 : (nightSun ? s.elev < 1 : s.elev < -2);   // hysteresis around sunset
      // a manual 🌙/☀️ tap wins until the sun crosses the horizon after it (survives the reload on shifting into R)
      let man = null; try { man = JSON.parse(ls("tesla_nav_night_manual") || "null"); } catch (_) {}
      if (man && isFinite(man.at)) {
        if (!sunCrossedSince(man.at, p)) { nightSun = night; return; }
        ls("tesla_nav_night_manual", null);
        force = true;
      }
      if (force || night !== nightSun) {
        const changed = nightSun != null;
        nightSun = night;
        if (!!window.__night !== night) {
          window.applyNightMode(night);
          if (changed) toast(night ? "🌙 მზე ჩავიდა: ღამის რეჟიმი" : "☀️ გათენდა: დღის რეჟიმი", "info", 2500);
        }
      }
    }

    // ---- low sun straight ahead ----
    let glareAt = 0;
    function checkGlare() {
      const f = lastFix(), p = carPos();
      if (!f || !p || !gpsFresh() || f.hdg == null || !(f.spd * 3.6 > 25) || Date.now() - glareAt < 20 * 60000) return;
      const s = sunPosition(new Date(), p.lat, p.lng);
      if (s.elev > 0.5 && s.elev < 12 && angleDiff(s.az, f.hdg) < 20) {
        glareAt = Date.now();
        toast("☀️ მზე დაბლა, პირდაპირ წინ: ფრთხილად, დაიწიე ფარი", "info", 6000);
      }
    }

    // ---- "home in N min" chip at start ----
    async function homeChip() {
      if (/[?&]homechip=0(&|$)/.test(q)) return;
      for (let i = 0; i < 15 && !gpsFresh(); i++) await new Promise((r) => setTimeout(r, 2000));
      const p = carPos();
      if (!p || !gpsFresh() || window.__gmapNavigating || (window.routingEngine && window.routingEngine.isNavigating)) return;
      const home = placeOf("saved_home"), work = placeOf("saved_work");
      let target = null;
      // v3.10.157 (73): where this car usually goes now (weekday + hour, from the local trip log; 3 trips or more)
      const NE = window.NavExtras;
      if (NE && NE.predictDest && !/[?&]predict=0(&|$)/.test(q)) {
        let trips = []; try { trips = JSON.parse(ls("tesla_nav_trips") || "[]"); } catch (_) {}
        let stars = []; try { stars = JSON.parse(ls("tesla_nav_stars") || "[]"); } catch (_) {}
        let recents = []; try { recents = JSON.parse(ls("tesla_nav_recents") || "[]"); } catch (_) {}
        const places = [];
        if (home && isFinite(home.lat)) places.push({ lat: home.lat, lng: home.lng, label: "🏠 სახლამდე", fav: { ...home, key: "saved_home", title: "🏠 სახლი" } });
        if (work && isFinite(work.lat)) places.push({ lat: work.lat, lng: work.lng, label: "🏢 სამსახურამდე", fav: { ...work, key: "saved_work", title: "🏢 სამსახური" } });
        for (const x of (Array.isArray(stars) ? stars : []).concat(Array.isArray(recents) ? recents.slice(0, 10) : [])) {
          const lng = x.lng != null ? x.lng : x.lon;
          if (x && isFinite(x.lat) && isFinite(lng)) places.push({ lat: x.lat, lng, label: "📍 " + String(x.title || x.name || "").slice(0, 22), dest: { lat: x.lat, lng, title: x.title || x.name || "" } });
        }
        const pr = NE.predictDest(Array.isArray(trips) ? trips : [], Date.now(), p, places);
        if (pr) target = pr.place.fav ? Object.assign({}, pr.place.fav, { icon: "🔮", label: pr.place.label.replace(/^\S+\s/, "") }) : { lat: pr.place.lat, lng: pr.place.lng, icon: "🔮", label: pr.place.label.replace(/^📍\s/, "") + "-მდე", dest: pr.place.dest };
      }
      if (!target) target = home && isFinite(home.lat) && distanceM(p, home) > 800 ? { ...home, icon: "🏠", label: "სახლამდე", key: "saved_home", title: "🏠 სახლი" } : null;
      if (!target && work && isFinite(work.lat) && distanceM(p, work) > 800) target = { ...work, icon: "🏢", label: "სამსახურამდე", key: "saved_work", title: "🏢 სამსახური" };
      if (!target) return;
      let min = null;
      try {
        const r = await fetch("https://router.project-osrm.org/route/v1/driving/" + p.lng + "," + p.lat + ";" + target.lng + "," + target.lat + "?overview=false");
        const j = await r.json();
        if (j && j.routes && j.routes[0]) min = Math.max(1, Math.round(j.routes[0].duration / 60));
      } catch (_) {}
      if (min == null) return;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.id = "home-chip";
      chip.className = "home-chip";
      chip.textContent = target.icon + " " + target.label + " ~" + min + " წთ ▶";
      chip.addEventListener("click", (e) => {
        e.stopPropagation(); chip.remove();
        if (target.dest && typeof window.prepareRoutePreview === "function") window.prepareRoutePreview({ lat: target.dest.lat, lng: target.dest.lng }, target.dest.title, target.dest.title);
        else if (typeof window.handleAddressSearchAndNavigate === "function") window.handleAddressSearchAndNavigate(target.text, target.title);
      });
      document.body.appendChild(chip);
      const end = Date.now() + 25000;
      const iv = setInterval(() => { const f = lastFix(); if (Date.now() > end || (f && f.spd * 3.6 > 15) || window.__gmapNavigating) { clearInterval(iv); chip.remove(); } }, 1000);
    }

    function start() {
      const hb = document.getElementById("btn-hazard-report");
      if (hb) {
        if (/[?&]hazards=0(&|$)/.test(q)) hb.hidden = true;
        hb.addEventListener("click", (e) => { e.stopPropagation(); hazardMenu(); });
      }
      const badge = document.getElementById("hazard-badge");
      if (badge) badge.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!hazardShown) return;
        if (Date.now() - goneArm > 4000) { goneArm = Date.now(); toast("კიდევ ერთხელ შეეხე: „აღარ არის“", "info", 3000); return; }
        goneArm = 0;
        const id = hazardShown.h.id;
        fetch("/api/hazard-gone", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) })
          .then((r) => r.ok ? r.json() : null).then((j) => { if (j) { hazards = j.list; toast("✅ მოიხსნა", "success", 1500); checkHazards(); } }).catch(() => {});
      });
      // ETA link button in the phone window: the QR there shows the link while it is on (scan it with the phone, forward it)
      const eb = document.getElementById("btn-eta-share"), eu = document.getElementById("eta-share-url");
      const paintEta = () => {
        const st = window.etaShareState();
        if (eb) { eb.classList.toggle("active", !!st); eb.textContent = st ? "⏹ ბმულის გაჩერება" : "🔗 „როდის მივალ“ ბმული (30 წთ)"; }
        if (eu) eu.textContent = st ? st.url : "";
        const qr = document.getElementById("qrcode");
        if (st && qr && window.QRCode) { qr.innerHTML = ""; new window.QRCode(qr, { text: st.url, width: 170, height: 170, colorDark: "#0a0d14", colorLight: "#ffffff", correctLevel: window.QRCode.CorrectLevel.M }); }
        else if (!st && qr && typeof window.initRemoteSession === "function" && document.getElementById("remote-modal") && document.getElementById("remote-modal").classList.contains("open")) window.initRemoteSession();
      };
      if (eb) eb.addEventListener("click", async (e) => { e.stopPropagation(); eb.disabled = true; try { await window.etaShareToggle(); } finally { eb.disabled = false; } });
      window.addEventListener("eta:changed", paintEta);
      const later = (fn) => { if (typeof window.afterFirstPicture === "function") window.afterFirstPicture(fn); else setTimeout(fn, 3000); };
      autoNight(true);
      later(() => {
        loadHazards();
        setTimeout(syncFavs, 4000);
        homeChip();
      });
      // light timers: hazards + glare every 5 s, a fresh hazard list every 3 min while driving, the sun every minute
      setInterval(() => { checkHazards(); checkGlare(); }, 5000);
      setInterval(() => { const f = lastFix(); if (gpsFresh() && f && f.spd > 2 && Date.now() - hazardsAt > 180000) loadHazards(); }, 30000);
      setInterval(() => { autoNight(false); checkBreak(); checkAir(); }, 60000);
      const save = document.getElementById("modal-save-btn");
      if (save) save.addEventListener("click", () => setTimeout(syncFavs, 1500));
      // the remote-session code of this car, so the paired phone may show home / work (no Upstash write)
      setTimeout(() => {
        try {
          const c = JSON.parse(ls("tesla_remote_code_v2") || "null");
          if (c && c.code) { window.__remoteCode = c.code; fetch("/api/favorites", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ registerOnly: true, code: c.code }) }).catch(() => {}); }
        } catch (_) {}
      }, 8000);
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  }

  if (typeof window !== "undefined" && typeof document !== "undefined") mount();
  return { sunPosition, isPrivate, learnedFrom, hazardAhead, distanceM, HAZ };
});
