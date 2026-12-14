/**
 * gmap.js - "Google mode" (v3.11.0): the Google map with the city traffic layer and Google Places search, like tmap.ge.
 *
 * Why a separate mode and not a layer on the MapLibre map: Google's terms forbid showing Google data (traffic tiles, Places
 * results) on a non-Google map, so everything that comes from Google lives on the Google map, and our own data (the OSRM route,
 * the car position) is drawn on top of it, which is allowed. The mode is opt-in: it needs GOOGLE_MAPS_KEY on the server
 * (/api/gmaps-config, behind the access PIN); without the key the dock button stays hidden and nothing is loaded from Google.
 *
 * The Google script is loaded only when the driver opens the mode. Since v3.10.93 it is the start map: the vector (3D, heading-up)
 * map by default, the classic raster map as an option (?map / map menu); our MapLibre map is the automatic fallback. Routes, search
 * and rerouting come from Google (Routes API, Places API New), with OSRM only when Google cannot answer.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GMapMode = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const TBILISI = { lat: 41.7151, lng: 44.8271 };
  const SNAP_M = 20;   // v3.10.145: the arrow is drawn on the route line within this distance (GPS error is 5-15 m)
  const OFF_ROUTE_M = 45; // farther than this from the route line counts as an off-route fix
  const OSRM_SERVERS = [
    "https://router.project-osrm.org/route/v1/driving/",
    "https://routing.openstreetmap.de/routed-car/route/v1/driving/"
  ];
  const CATEGORIES = [
    { id: "ev", label: "⚡ დამუხტვა", type: "electric_vehicle_charging_station" } // fuel/food/parking removed at Samvel's request (v3.10.34)
  ];

  /** Main dock buttons repeated on the Google side panel (v3.10.56): our data and our settings, never Google data on our map. */
  const SIDE_PROXIES = [
    { icon: "📋", ikey: "list", tone: "amber", title: "დამტენების სია", target: "btn-chargers-list", activeClass: "active" },
    { icon: "📷", ikey: "camera", tone: "red", title: "სიჩქარის კამერები", target: "btn-toggle-cameras", activeClass: "signals-active" },
    { icon: "🔊", iconOff: "🔇", ikey: "volume", ikeyOff: "volumeOff", tone: "teal", title: "ხმოვანი ნავიგაცია", target: "btn-toggle-voice", activeClass: "active" },
    { icon: "📱", ikey: "phone", tone: "gray", title: "ტელეფონით მართვა", target: "btn-remote-phone" },
    { icon: "⚙️", ikey: "settings", tone: "gray", title: "პარამეტრები", target: "btn-settings" }
  ];

  /** v3.10.113 (Samvel, panel style 3 "coloured categories"): one line-icon set instead of emoji (emoji differ per system
   *  and look like stickers). 24x24, 2 px round strokes, drawn in currentColor; the colour comes from the button's data-tone. */
  const PANEL_ICONS = {
    traffic: "M9 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM12 6.2a1.3 1.3 0 1 0 0 2.6a1.3 1.3 0 1 0 0-2.6zM12 10.7a1.3 1.3 0 1 0 0 2.6a1.3 1.3 0 1 0 0-2.6zM12 15.2a1.3 1.3 0 1 0 0 2.6a1.3 1.3 0 1 0 0-2.6z",
    night: "M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z",
    map: "M12 4l9 4.5-9 4.5-9-4.5zM3 12.5l9 4.5 9-4.5M3 16.5l9 4.5 9-4.5",
    locate: "M12 5a7 7 0 1 0 0 14a7 7 0 1 0 0-14zM12 10.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3zM12 2v3M12 19v3M2 12h3M19 12h3",
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    bolt: "M13 3L5 14h6l-1 7 8-11h-6z",
    list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
    camera: "M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM12 9.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7z",
    volume: "M4 10v4h4l5 4V6L8 10zM16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11",
    volumeOff: "M4 10v4h4l5 4V6L8 10zM17 10l4 4M21 10l-4 4",
    phone: "M9 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM11 18h2",
    settings: "M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6zM12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1",
    close: "M6 6l12 12M18 6L6 18",
    pin: "M12 21s-6-5.6-6-11a6 6 0 0 1 12 0c0 5.4-6 11-6 11zM12 7.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5z"
  };
  /** Puts icon `name` into button `b` (DOM only, no innerHTML); tone = the colour family in style.css. */
  function setPanelIcon(b, name, tone) {
    if (!b || !PANEL_ICONS[name] || typeof document === "undefined") return;
    const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg"), path = document.createElementNS(NS, "path");
    [["viewBox", "0 0 24 24"], ["width", "22"], ["height", "22"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]].forEach(([k, v]) => svg.setAttribute(k, v));
    path.setAttribute("d", PANEL_ICONS[name]);
    svg.appendChild(path);
    b.textContent = "";
    b.appendChild(svg);
    if (tone) b.setAttribute("data-tone", tone);
    if (!b.getAttribute("aria-label") && b.title) b.setAttribute("aria-label", b.title);
  }

  // ---------- pure helpers (unit-tested) ----------
  function buildLoaderUrl(key, callbackName) {
    return "https://maps.googleapis.com/maps/api/js?key=" + encodeURIComponent(key) +
      "&v=weekly&loading=async&language=ka&region=GE&callback=" + encodeURIComponent(callbackName || "__gmapReady");
  }

  /** Calls fn once, `ms` after the last call (search-as-you-type without a request per keystroke). */
  function createDebouncer(fn, ms) {
    let t = null;
    const d = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
    d.cancel = () => clearTimeout(t);
    return d;
  }

  function osrmUrl(server, from, to) {
    return server + from.lng + "," + from.lat + ";" + to.lng + "," + to.lat + "?overview=full&geometries=geojson&steps=true&alternatives=false";   // v3.10.160 (93): with steps
  }

  /** v3.10.160 (93, 98): an OSRM maneuver as a Routes API maneuver name (one icon set and one voice for both routers). */
  function osrmManeuver(type, modifier) {
    const m = String(modifier || ""), side = /left/.test(m) ? "LEFT" : (/right/.test(m) ? "RIGHT" : "");
    if (type === "depart") return "DEPART";
    if (type === "arrive") return "ARRIVE";
    if (type === "roundabout" || type === "rotary" || type === "roundabout turn" || type === "exit roundabout" || type === "exit rotary") return "ROUNDABOUT_" + (side || "RIGHT");
    if (/uturn/.test(m)) return "UTURN_" + (side || "LEFT");
    if (!side) return type === "merge" ? "MERGE" : "STRAIGHT";
    if (type === "fork") return "FORK_" + side;
    if (type === "on ramp" || type === "off ramp") return "RAMP_" + side;
    if (type === "merge") return "MERGE";
    if (/sharp/.test(m)) return "TURN_SHARP_" + side;
    if (/slight/.test(m)) return "TURN_SLIGHT_" + side;
    return "TURN_" + side;
  }

  /** v3.10.160 (93): Georgian text for a maneuver name, in the phrasing turn-audio.js has clips for. */
  function maneuverText(man, name) {
    const side = /LEFT/.test(man) ? "მარცხნივ" : "მარჯვნივ";
    let t;
    if (/^ROUNDABOUT/.test(man)) t = "შედით წრიულ მოძრაობაზე";
    else if (/^UTURN/.test(man)) t = "მობრუნდით უკან";
    else if (/^(FORK|RAMP)/.test(man)) t = "დარჩით " + side;
    else if (/SLIGHT/.test(man)) t = "ოდნავ " + side;
    else if (/^TURN/.test(man)) t = "მოუხვიეთ " + side;
    else if (man === "MERGE") t = "შეუერთდით გზას";
    else t = "იარეთ პირდაპირ";
    return name ? t + ": " + name : t;
  }

  /** v3.10.160 (93): OSRM route steps as the { text, maneuver, distanceM, loc } steps the Google route uses, so the banner and
   *  the voice keep working when the route came from OSRM (Google unavailable or over its cap). Start/arrival left out. */
  function osrmSteps(legs) {
    const out = [];
    (legs || []).forEach((leg) => (leg && leg.steps || []).forEach((st) => {
      const mv = st && st.maneuver, loc = mv && mv.location;
      if (!mv || !Array.isArray(loc)) return;
      const man = osrmManeuver(mv.type, mv.modifier);
      if (man === "DEPART" || man === "ARRIVE") return;
      if (man === "STRAIGHT" && !(mv.type === "turn" || mv.type === "end of road")) return;   // "continue" / "new name": nothing to do
      const name = st.name && String(st.name).trim();
      out.push({ text: maneuverText(man, name), maneuver: man, distanceM: Math.round(st.distance || 0), loc: { lat: loc[1], lng: loc[0] } });
    }));
    return out;
  }

  function summarizeRoute(durationSec, distanceM) {
    const min = Math.max(1, Math.round(durationSec / 60));
    const km = distanceM / 1000;
    return min + " წთ · " + (km >= 10 ? km.toFixed(0) : km.toFixed(1)) + " კმ";
  }

  /** Quiet grey map styles (matches the flat "mono" look of the main map). The traffic overlay keeps its own colours. */
  function mapStyles(night) {
    const base = [
      { stylers: [{ saturation: -100 }] },
      { featureType: "poi.business", stylers: [{ visibility: "off" }] },
      { featureType: "transit", elementType: "labels.icon", stylers: [{ visibility: "off" }] }
    ];
    if (!night) return base;
    return base.concat([
      { elementType: "geometry", stylers: [{ color: "#1d1f23" }] },
      { elementType: "labels.text.fill", stylers: [{ color: "#9aa0a8" }] },
      { elementType: "labels.text.stroke", stylers: [{ color: "#1d1f23" }] },
      { featureType: "road", elementType: "geometry", stylers: [{ color: "#3a3d43" }] },
      { featureType: "road.highway", elementType: "geometry", stylers: [{ color: "#4b4f56" }] },
      { featureType: "water", elementType: "geometry", stylers: [{ color: "#101215" }] },
      { featureType: "poi.park", elementType: "geometry", stylers: [{ color: "#1d1f23" }] }
    ]);
  }

  function bearing(a, b) {
    const r = Math.PI / 180, y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
    const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }

  function meters(a, b) {
    const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(h));
  }

  /** Position of p projected on segment a->b as a fraction (0 = a, 1 = b, unclamped); equirectangular, fine at street scale. */
  function segT(a, b, p) {
    const k = Math.cos(p.lat * Math.PI / 180);
    const ax = (a.lng - p.lng) * k, ay = a.lat - p.lat, dx = (b.lng - a.lng) * k, dy = b.lat - a.lat, L = dx * dx + dy * dy;
    return L ? (-ax * dx - ay * dy) / L : 1;
  }

  /** Nearest point of the polyline segments [from, to) to pt: { d: metres, i: segment index }. */
  function nearestOnPolyline(pt, line, from, to) {
    if (!line || !line.length) return { d: Infinity, i: -1 };
    if (line.length === 1) return { d: meters(pt, line[0]), i: 0 };
    const lo = Math.max(0, from | 0), hi = Math.min(line.length - 1, typeof to === "number" ? to : line.length - 1);
    let best = { d: Infinity, i: -1 };
    for (let i = lo; i < hi; i++) {
      const a = line[i], b = line[i + 1];
      const t = Math.max(0, Math.min(1, segT(a, b, pt)));
      const d = meters(pt, { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng) });
      if (d < best.d) best = { d, i };
    }
    return best;
  }

  function distToPolylineM(pt, line) { return nearestOnPolyline(pt, line).d; }

  /** v3.10.160 (95): off-route fixes count only while moving (8+ km/h): standing GPS drift of 45-60 m used to reroute. */
  function offRouteCounts(kmh) { return kmh >= 8; }

  function createOffRouteTracker(opts) {
    const o = opts || {};
    const thresholdM = typeof o.thresholdM === "number" ? o.thresholdM : 45;
    const ticks = typeof o.ticks === "number" ? o.ticks : 4;
    const cooldownMs = typeof o.cooldownMs === "number" ? o.cooldownMs : 20000;
    const maxReroutes = typeof o.maxReroutes === "number" ? o.maxReroutes : 12;
    // v3.10.146 (Yandex-style quick reroute): driving the wrong way from the route line (wrongWay) already 20 m off it is a
    // missed turn for sure, so 2 fixes are enough instead of 4 at 45 m
    const quickM = typeof o.quickM === "number" ? o.quickM : 20;
    const quickTicks = typeof o.quickTicks === "number" ? o.quickTicks : 2;

    let offCount = 0;
    let lastReroute = -Infinity;
    let rerouteCount = 0;

    return {
      update(distM, nowMs, wrongWay) {
        const now = typeof nowMs === "number" ? nowMs : Date.now();
        const quick = !!wrongWay && distM > quickM;
        if (distM > thresholdM || quick) {
          offCount++;
          if (offCount >= (quick ? quickTicks : ticks)) {
            if (rerouteCount < maxReroutes && (now - lastReroute) >= cooldownMs) {
              rerouteCount++;
              lastReroute = now;
              offCount = 0;
              return true;
            }
            return false;
          }
          return false;
        } else {
          offCount = 0;
          return false;
        }
      },
      reset() {
        offCount = 0;
        lastReroute = -Infinity;
        rerouteCount = 0;
      }
    };
  }


  // ---------- Google Routes API (traffic-aware) helpers ----------
  /** Decodes a Google encoded polyline (precision 1e5) into [{lat,lng}]. */
  function decodePolyline(str) {
    const out = []; let i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      for (const axis of [0, 1]) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 31) << shift; shift += 5; } while (b >= 32 && i < str.length + 1);
        const d = (result & 1) ? ~(result >> 1) : (result >> 1);
        if (axis === 0) lat += d; else lng += d;
      }
      out.push({ lat: lat / 1e5, lng: lng / 1e5 });
    }
    return out;
  }

  /** Google sometimes leaves a road-shield placeholder in the text ("... და დარჩით {1/}-ზე"): drop it, and the "stay on" clause it belongs to (v3.10.99). */
  function cleanInstr(t) {
    return String(t || "").replace(/,?\s*(და\s+)?დარჩით\s*\{[^}]*\}\S*/g, "").replace(/\{[^}]*\}\S*/g, "").replace(/\s{2,}/g, " ").trim();
  }

  const secs = (d) => { const m = /^(\d+(?:\.\d+)?)s$/.exec(String(d || "")); return m ? parseFloat(m[1]) : 0; };

  /** Routes API computeRoutes response -> our route objects (alternatives, traffic ETA, steps with maneuver text). */
  function parseRoutesResponse(json) {
    const list = (json && json.routes) || [];
    return list.filter((r) => r && r.polyline && r.polyline.encodedPolyline).map((r) => {
      const steps = [];
      ((r.legs && r.legs) || []).forEach((leg) => (leg.steps || []).forEach((st) => {
        const ni = st.navigationInstruction;
        const ll = st.startLocation && st.startLocation.latLng;
        if (ni && ni.instructions && ll) steps.push({ text: cleanInstr(ni.instructions), maneuver: ni.maneuver || "", distanceM: st.distanceMeters || 0, loc: { lat: ll.latitude, lng: ll.longitude } });
      }));
      const durationSec = secs(r.duration), staticSec = secs(r.staticDuration) || durationSec;
      return { coords: decodePolyline(r.polyline.encodedPolyline), durationSec, staticSec, delaySec: Math.max(0, durationSec - staticSec), distanceM: r.distanceMeters || 0, steps, label: (r.routeLabels || []).join(","), speeds: slowStretches(r.travelAdvisory && r.travelAdvisory.speedReadingIntervals) };
    });
  }

  /** v3.10.145: Routes speedReadingIntervals -> the slow stretches only, [{ s, e, speed: "SLOW"|"TRAFFIC_JAM" }] as polyline
   *  point indexes, neighbours of the same speed merged, at most 40 (each one is a small line on the map). [] when none. */
  function slowStretches(iv) {
    const out = [];
    (Array.isArray(iv) ? iv : []).forEach((x) => {
      if (!x || (x.speed !== "SLOW" && x.speed !== "TRAFFIC_JAM")) return;
      const s = x.startPolylinePointIndex | 0, e = x.endPolylinePointIndex | 0;   // proto3 leaves out a 0 index
      if (!(e > s)) return;
      const last = out[out.length - 1];
      if (last && last.speed === x.speed && last.e === s) last.e = e; else out.push({ s, e, speed: x.speed });
    });
    return out.slice(0, 40);
  }

  function routesRequestBody(from, to, departInMin, traffic) {
    const body = {
      origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
      destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
      travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE", computeAlternativeRoutes: true,
      languageCode: "ka", units: "METRIC"
    };
    if (departInMin > 0) body.departureTime = new Date(Date.now() + departInMin * 60000 + 30000).toISOString();
    if (traffic) body.extraComputations = ["TRAFFIC_ON_POLYLINE"];   // v3.10.145: Enterprise SKU (1,000 free a month), own cap
    return body;
  }

  /** Index of the maneuver the car is heading to. Progress along each step-to-step segment (projection t): a maneuver is "reached"
   *  once the car's projection passes the end of the segment leading to it; before the first start we aim at step 0. Never goes back. */
  function nextStepIndex(steps, pos, from) {
    const n = steps.length;
    if (!n) return -1;
    const t = (a, b) => segT(a, b, pos);
    if (!from && t(steps[0].loc, n > 1 ? steps[1].loc : steps[0].loc) <= 0 && meters(pos, steps[0].loc) > 25) return 0;
    for (let k = Math.max(from || 0, 1); k < n; k++) if (t(steps[k - 1].loc, steps[k].loc) < 1) return k;
    return n - 1;
  }

  /** Voice prompt before a maneuver, same tiers as routing.js announceApproach (500/200/50 m; 800/300/80 m above 70 km/h).
   *  update() returns the text to say or null: each tier once per maneuver, only the closest when several are crossed at once. */
  /** v3.10.160 (94): prompt distances by speed, so the first prompt comes ~20-35 s and the last ~4-7 s before the turn
   *  (was 500/200/50 m or 800/300/80 m: at 110 km/h "now" came 2.6 s before the turn). Only distances with recorded clips. */
  function voiceTiers(kmh) {
    if (kmh > 100) return [800, 500, 200];
    if (kmh > 70) return [800, 300, 100];
    if (kmh >= 30) return [500, 200, 50];
    return [300, 100, 50];
  }

  function createVoiceCues() {
    let idx = -1, said = new Set();
    return {
      update(stepIdx, step, distM, speedKmh) {
        if (!step || !step.text || stepIdx <= 0 || !isFinite(distM)) return null;
        if (/^(STRAIGHT|NAME_CHANGE|DEPART)$/.test(step.maneuver || "")) return null;   // v3.10.160 (94): "keep straight" is not said (the banner skips it too)
        if (stepIdx !== idx) { idx = stepIdx; said = new Set(); }
        const tiers = voiceTiers(speedKmh);
        let crossed = -1;
        tiers.forEach((t, k) => { if (distM <= t && !said.has(k)) { said.add(k); crossed = k; } });
        if (crossed < 0) return null;
        // v3.10.119 (live test): a tier crossed only just before the next one ("210 მეტრში" and a second later "200 მეტრში",
        // "50 მეტრში" and then the bare instruction) is skipped: the next tier says it a moment later
        if (crossed < tiers.length - 1 && distM - tiers[crossed + 1] < 40) return null;
        if (crossed === tiers.length - 1) return step.text;
        return Math.max(10, Math.round(distM / 10) * 10) + " მეტრში, " + step.text;
      },
      reset() { idx = -1; said = new Set(); }
    };
  }

  /** Smooth car for the Google map: dead reckoning between the 1 Hz GPS fixes plus exponential smoothing, the same model and
   *  time constants as FollowCamera in map-gl.js, whose math helpers (advance, shortestDelta, normDeg) are passed in as `util`. */
  function createCarGlide(util) {
    let fix = null, pos = null, heading = 0, hint = 0;
    const hasHeading = (h) => h != null && isFinite(h);
    return {
      /** v3.10.145: `snap` = { coords, cum, along } when the fix matched the route line (routeSnap): the arrow is drawn on
       *  the line and the dead reckoning runs along it, so it follows the bend instead of cutting it. */
      setFix(f, now, snap) {
        // v3.10.160 (86): turn rate between the last two fixes (deg/s, at most 30): off the route the heading keeps turning
        // between fixes instead of stopping at each fix and jumping at the next (a "staircase")
        let omega = 0;
        if (fix && hasHeading(fix.headingDeg) && hasHeading(f.headingDeg) && (f.speedMs || 0) > 3) {
          const dts = (now - fix.t) / 1000;
          if (dts > 0.3 && dts < 2.5) omega = Math.max(-30, Math.min(30, util.shortestDelta(f.headingDeg, fix.headingDeg) / dts));
        }
        fix = { lat: f.lat, lng: f.lng, headingDeg: f.headingDeg, speedMs: f.speedMs || 0, t: now, omega, snap: snap && snap.coords && snap.cum && isFinite(snap.along) ? snap : null };
        if (!pos) { pos = { lat: f.lat, lng: f.lng }; if (hasHeading(f.headingDeg)) heading = util.normDeg(f.headingDeg); }
      },
      frame(now, dt) {
        if (!fix) return null;
        const age = Math.max(0, Math.min(1500, now - fix.t));
        let tgt = { lat: fix.lat, lng: fix.lng }, tgtHeading = fix.headingDeg;
        if (fix.snap) {
          const sn = fix.snap, along = sn.along + (fix.speedMs > 1 ? fix.speedMs * age / 1000 : 0);
          const pa = pointAlong(sn.coords, sn.cum, along, hint);
          hint = pa.i; tgt = { lat: pa.lat, lng: pa.lng };
          if (fix.speedMs > 1) {
            // v3.10.160 (86): aim at the line max(15 m, 1.2 s) ahead, not the bearing of the current segment: the heading
            // changes a little every frame through a bend instead of in steps at each vertex of the line
            const ah = pointAlong(sn.coords, sn.cum, along + Math.max(15, fix.speedMs * 1.2), pa.i);
            const far = Math.abs(ah.lat - pa.lat) + Math.abs(ah.lng - pa.lng) > 1e-5;
            if (far) tgtHeading = bearing(pa, ah); else if (pa.bearing != null) tgtHeading = pa.bearing;
          }
        } else if (fix.speedMs > 1 && hasHeading(fix.headingDeg)) {
          const a = util.advance(fix.lng, fix.lat, fix.headingDeg, fix.speedMs * age / 1000); tgt = { lat: a.lat, lng: a.lng };
          if (fix.omega && fix.speedMs > 3) tgtHeading = util.normDeg(fix.headingDeg + Math.max(-30, Math.min(30, fix.omega * age / 1000)));
        }
        if (Math.abs(tgt.lat - pos.lat) > 0.003 || Math.abs(tgt.lng - pos.lng) > 0.003) pos = tgt;   // far jump (GPS just locked): snap
        else { const k = 1 - Math.exp(-dt / 220); pos = { lat: pos.lat + (tgt.lat - pos.lat) * k, lng: pos.lng + (tgt.lng - pos.lng) * k }; }
        let turning = false;
        if (hasHeading(tgtHeading)) {
          const d = util.shortestDelta(tgtHeading, heading);
          if (Math.abs(d) > 0.2) { heading = util.normDeg(heading + d * (1 - Math.exp(-dt / (fix.speedMs > 3 ? 400 : 900)))); turning = true; }   // v3.10.160: 260 -> 400 ms, the target itself is smooth now
        }
        const moving = fix.speedMs > 1 || turning || Math.abs(tgt.lat - pos.lat) > 1e-7 || Math.abs(tgt.lng - pos.lng) > 1e-7;
        return { lat: pos.lat, lng: pos.lng, heading, moving };
      }
    };
  }

  /** Camera centre that keeps the car `frac` of the screen height behind the centre, so more road ahead is visible. */
  function aheadPoint(util, pos, headingDeg, zoom, heightPx, frac) {
    const mpp = 156543.03392 * Math.cos(pos.lat * Math.PI / 180) / Math.pow(2, zoom);
    const a = util.advance(pos.lng, pos.lat, headingDeg, heightPx * (frac == null ? 0.25 : frac) * mpp);
    return { lat: a.lat, lng: a.lng };
  }

  /** Camera dead-band: skip a camera move that would not change the picture (less than ~half a pixel / under a degree).
   *  Every moveCamera() on the vector map re-renders it, which is the expensive part on the MCU2. */
  function cameraNeedsUpdate(prev, next, minM, minDeg) {
    if (!prev) return true;
    if (meters(prev, next) >= minM) return true;
    if (next.heading == null || prev.heading == null) return false;
    return Math.abs(((next.heading - prev.heading) % 360 + 540) % 360 - 180) >= minDeg;
  }

  /**
   * v3.10.79 GPU camera for the Google 3D map (?gcam=gpu), the same idea as our map's FollowCamera.gpuStep: Google redraws the
   * whole vector map on every camera move (in the car ~60 fps standing, 6-15 fps moving by day), so the camera is moved only
   * every opts.everyMs or when the heading drifted more than opts.maxAngle; in between the last drawn picture is turned and
   * shifted by the compositor (CSS transform on the oversized map div).
   * prev = { t, heading, center } of the last real move (null = none yet), cur = { t, heading, pos } now,
   * view = { zoom, w, h (map div px), hVis (visible screen height px), frac (car below the centre, of hVis) }.
   * Returns { draw: true } or { draw: false, ox, oy (car point on screen, the turning point), theta (deg), tx, ty (px) }.
   */
  function gpuPlan(prev, cur, view, opts) {
    const o = opts || {};
    if (!prev) return { draw: true };
    const dHead = ((cur.heading - prev.heading) % 360 + 540) % 360 - 180;
    if (cur.t - prev.t >= (o.everyMs || 250) || Math.abs(dHead) > (o.maxAngle || 12)) return { draw: true };
    const mpp = 156543.03392 * Math.cos(prev.center.lat * Math.PI / 180) / Math.pow(2, view.zoom);
    const e = (cur.pos.lng - prev.center.lng) * 111320 * Math.cos(prev.center.lat * Math.PI / 180);
    const n = (cur.pos.lat - prev.center.lat) * 111320;
    const x = e / mpp, y = -n / mpp, phi = -prev.heading * Math.PI / 180;
    const px = view.w / 2 + x * Math.cos(phi) - y * Math.sin(phi);   // where the car is in the picture drawn last time
    const py = view.h / 2 + x * Math.sin(phi) + y * Math.cos(phi);
    const ox = view.w / 2, oy = view.h / 2 + (view.frac == null ? 0.25 : view.frac) * view.hVis;   // where it must be shown
    return { draw: false, ox, oy, theta: -dHead, tx: ox - px, ty: oy - py };
  }

  /** ?gscale=s (0.5..1, test only): the map renders s x s of the pixels and is stretched back to full screen with a CSS
   *  transform, to measure whether the MCU2 is limited by pixel fill. Text gets softer and taps on map icons can be off. */
  function scaledBoxStyle(s) {
    if (!(s > 0 && s < 1)) return "position:absolute;inset:0";
    const pct = Math.round(s * 1000) / 10;
    return "position:absolute;left:0;top:0;width:" + pct + "%;height:" + pct + "%;transform:scale(" + (1 / s).toFixed(4) + ");transform-origin:0 0";
  }

  /** Frames per second over ~1 s windows: tick(nowMs) returns the fps when a window closes, otherwise null. */
  function createFpsMeter() {
    let t0 = null, n = 0;
    return {
      tick(now) {
        if (t0 === null) { t0 = now; n = 0; return null; }
        n++;
        if (now - t0 < 1000) return null;
        const fps = n * 1000 / (now - t0);
        t0 = now; n = 0;
        return fps;
      }
    };
  }

  /** v3.10.123: traffic auto-pause. The car tests (v3.10.120/122) showed the traffic layer costs 30-50% of the frame rate on
   *  the MCU2 (GPU side). While the car drives freely (> 15 km/h for 15 s) and the map manages under 8 camera moves a second,
   *  the layer is hidden; it comes back after 6 s below 7 km/h (a jam or a red light: when traffic matters and you look).
   *  A fast car (MCU3) never drops under 8, so it keeps the layer. update() returns true while the layer should be paused. */
  function createTrafficGovernor(opt) {
    const o = Object.assign({ fastKmh: 15, slowKmh: 7, hideAfterMs: 15000, showAfterMs: 6000, minCamPerS: 8 }, opt || {});
    let paused = false, fastSince = null, slowSince = null, lastT = null, lastCam = null, rate = null;
    return {
      update(t, kmh, camCount) {
        if (lastT !== null && t - lastT >= 900) {
          const r = (camCount - lastCam) * 1000 / (t - lastT);
          rate = rate === null ? r : rate * 0.7 + r * 0.3;
          lastT = t; lastCam = camCount;
        } else if (lastT === null) { lastT = t; lastCam = camCount; }
        if (kmh > o.fastKmh) { if (fastSince === null) fastSince = t; slowSince = null; }
        else if (kmh < o.slowKmh) { if (slowSince === null) slowSince = t; fastSince = null; }
        else { fastSince = null; slowSince = null; }
        if (!paused && fastSince !== null && t - fastSince >= o.hideAfterMs && rate !== null && rate < o.minCamPerS) paused = true;
        else if (paused && slowSince !== null && t - slowSince >= o.showAfterMs) paused = false;
        return paused;
      },
      paused: () => paused,
      reset() { paused = false; fastSince = null; slowSince = null; lastT = null; rate = null; }
    };
  }

  /** The n nearest chargers within maxM metres of center, nearest first (our charger records use lat/lon). */
  function nearestChargers(list, center, n, maxM) {
    const out = [];
    for (const st of list || []) {
      if (!st || !isFinite(st.lat) || !isFinite(st.lon)) continue;
      const d = meters(center, { lat: st.lat, lng: st.lon });
      if (d <= maxM) out.push({ st, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, n).map((x) => x.st);
  }

  /** v3.10.101: turn arrow for a Routes API maneuver: { d: SVG path (24x24), left: mirror it } or null. Left/right share one shape. */
  const MANEUVER_PATHS = {
    straight: "M12 21V4M6 10l6-6 6 6",
    turn: "M7 21v-7a5 5 0 0 1 5-5h8M15 4l5 5-5 5",
    slight: "M8 21v-6l8-8M10 7h6v6",
    sharp: "M8 21V6l10 10M18 9v7h-7",
    uturn: "M8 21V10a5 5 0 0 1 10 0v6M14 12l4 4 4-4",
    roundabout: "M12 21v-6M12 15a5 5 0 1 1 5-5h4M18 7l3 3-3 3",
    merge: "M7 21c0-6 10-8 10-15M12 6l5-3 2 5",
  };
  function maneuverIcon(m) {
    m = String(m || "");
    let key = "", left = /LEFT/.test(m);
    if (/^UTURN/.test(m)) { key = "uturn"; left = !/RIGHT/.test(m); }
    else if (/^ROUNDABOUT/.test(m)) { key = "roundabout"; left = false; }
    else if (/SHARP/.test(m)) key = "sharp";
    else if (/SLIGHT|RAMP|FORK/.test(m)) key = "slight";
    else if (/^TURN_(LEFT|RIGHT)$/.test(m)) key = "turn";
    else if (m === "MERGE") key = "merge";
    else if (/STRAIGHT|DEPART|NAME_CHANGE/.test(m)) key = "straight";
    return key ? { d: MANEUVER_PATHS[key], left } : null;
  }

  /** v3.10.101: metres left along the route from the car (on segment i) to the end; cum = cumulative metres per vertex. */
  function routeCum(coords) { const c = [0]; for (let k = 1; k < coords.length; k++) c.push(c[k - 1] + meters(coords[k - 1], coords[k])); return c; }
  function remainingOnRoute(coords, cum, pos, i) {
    const total = cum[cum.length - 1] || 0;
    if (!(i >= 0) || !coords[i + 1]) return total;
    const t = Math.max(0, Math.min(1, segT(coords[i], coords[i + 1], pos)));
    return Math.max(0, total - (cum[i] + t * (cum[i + 1] - cum[i])));
  }
  /** v3.10.145: the point `along` metres from the route start, the bearing of its segment and the segment index
   *  (`hint` = the last index: the walk from there is a few steps per frame). Clamped to the line's ends. */
  function pointAlong(coords, cum, along, hint) {
    const n = coords.length;
    if (n < 2) return { lat: coords[0].lat, lng: coords[0].lng, bearing: null, i: 0 };
    const d = Math.max(0, Math.min(cum[n - 1], along));
    let k = Math.max(0, Math.min(n - 2, hint | 0));
    while (k < n - 2 && cum[k + 1] < d) k++;
    while (k > 0 && cum[k] > d) k--;
    const a = coords[k], b = coords[k + 1], L = cum[k + 1] - cum[k], t = L > 0 ? (d - cum[k]) / L : 0;
    return { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng), bearing: L > 0 ? bearing(a, b) : null, i: k };
  }

  /** v3.10.145 (map matching, like Yandex): draw the arrow on the route line when the fix is near it (SNAP_M) and, while
   *  moving, heads the same way (within 50 deg). Farther away or the wrong way the raw GPS is shown, so a real wrong turn
   *  is visible at once. Only the drawn arrow moves: off-route detection still uses the raw fix. */
  function routeSnap(d, fixHeading, speedMs, segBearing) {
    if (!(d <= SNAP_M)) return false;
    if (!(speedMs > 2) || fixHeading == null || !isFinite(fixHeading) || segBearing == null) return true;
    const diff = Math.abs(((fixHeading - segBearing) % 360 + 540) % 360 - 180);
    return diff <= 50;
  }

  /** v3.10.146: share of route `a` (up to 60 sample points) lying within 30 m of line `b`: 1 = the same roads. */
  function routeOverlap(a, b) {
    if (!a || a.length < 2 || !b || b.length < 2) return 0;
    const n = Math.min(60, a.length), step = (a.length - 1) / (n - 1);
    let hit = 0;
    for (let k = 0; k < n; k++) if (nearestOnPolyline(a[Math.round(k * step)], b).d <= 30) hit++;
    return hit / n;
  }

  /** v3.10.146 (Yandex: the route keeps being re-checked against live traffic). Fresh Google routes from the car vs the rest of
   *  the current one: { same: fresh seconds for the current roads or null, better: { route, gainSec } or null }. A route
   *  counts as better at 5 min and 10 % faster than the current roads. */
  function pickBetter(routes, restCoords, restSec) {
    let same = null, sameRoute = null, best = null;
    (routes || []).forEach((r) => {
      if (!r || !r.coords || !(r.durationSec > 0)) return;
      if (routeOverlap(r.coords, restCoords) >= 0.9) { if (same == null || r.durationSec < same) { same = r.durationSec; sameRoute = r; } }
      else if (!best || r.durationSec < best.durationSec) best = r;
    });
    const ref = same != null ? same : restSec;
    const gain = best ? ref - best.durationSec : 0;
    return { same, sameRoute, better: best && gain >= 300 && gain >= 0.1 * ref ? { route: best, gainSec: gain } : null };
  }

  /** v3.10.148: the slow stretches of a fresh route moved onto the current route's points (from index `from` on), so the
   *  colours follow the live traffic without replacing the route (no new turn list, no repeated voice prompts). */
  function remapSpeeds(fresh, coords, from) {
    const out = [];
    let k = Math.max(0, from | 0);
    (fresh && fresh.speeds || []).forEach((x) => {
      const a = nearestOnPolyline(fresh.coords[x.s], coords, k), b = nearestOnPolyline(fresh.coords[x.e], coords, Math.max(0, a.i));
      if (a.i < 0 || b.i < 0 || a.d > 30 || b.d > 30) return;
      const e = Math.min(coords.length - 1, b.i + 1);
      if (e > a.i) { out.push({ s: a.i, e, speed: x.speed }); k = a.i; }
    });
    return out;
  }

  /** v3.10.146: the car moves (> 4 m/s, so the GPS heading is real) more than 60 deg away from its nearest route segment. */
  function wrongWay(fix, coords, i) {
    if (!fix || !(fix.speedMs > 4) || fix.headingDeg == null || !isFinite(fix.headingDeg) || !(i >= 0) || !coords[i + 1]) return false;
    const b = bearing(coords[i], coords[i + 1]);
    return Math.abs(((fix.headingDeg - b) % 360 + 540) % 360 - 180) > 60;
  }

  /** v3.10.145: live arrival time. The car's pace over the last 5 min against the planned (traffic) time for the same
   *  stretch: a jam now makes the next ~10 min of the route slower too, a free road faster. pace 1 = as planned. */
  function createPaceTracker(windowMs = 300000) {
    let pts = [];
    return {
      add(tMs, plannedSec) { pts.push({ t: tMs, p: plannedSec }); while (pts.length > 2 && tMs - pts[1].t > windowMs) pts.shift(); },
      pace() {
        if (pts.length < 2) return 1;
        const a = pts[0], b = pts[pts.length - 1], real = (b.t - a.t) / 1000;
        if (real < 90) return 1;   // too little to judge (a red light is not a jam)
        return Math.max(0.75, Math.min(1.5, real / Math.max(1, b.p - a.p)));
      },
      reset() { pts = []; }
    };
  }
  function liveRemainSec(planSec, pace) { return Math.max(0, planSec + ((pace || 1) - 1) * Math.min(planSec, 600)); }

  /** v3.10.104: metres from the route start to each step's maneuver point (projected onto the line, in route order), or null. */
  function stepAlongs(coords, cum, steps) {
    let from = 0;
    return steps.map((st) => {
      const nr = nearestOnPolyline(st.loc, coords, from);
      if (nr.i < 0) return null;
      from = nr.i;
      const a = coords[nr.i], b = coords[nr.i + 1];
      if (!b) return cum[nr.i];
      const t = Math.max(0, Math.min(1, segT(a, b, st.loc)));
      return cum[nr.i] + t * (cum[nr.i + 1] - cum[nr.i]);
    });
  }
  /** v3.10.105: index of the next maneuver by metres along the route: the first one (from step 1, never going back) the car has not
   *  yet passed by 5 m (GPS lag); -1 when some maneuver could not be placed on the line (the caller then uses nextStepIndex). */
  function nextStepAlong(stepAlong, carAlongM, from) {
    const n = stepAlong.length;
    if (!n || stepAlong.some((a) => a == null)) return -1;
    for (let k = Math.max(from || 0, 1); k < n; k++) if (stepAlong[k] > carAlongM - 5) return k;
    return n - 1;
  }
  /** Distance to the next maneuver: along the route when the car is on it; straight line otherwise, or when the along value is
   *  impossible (shorter than the straight line: the maneuver matched a wrong part of a looping route). */
  function distToStep(straightM, alongStepM, carAlongM) {
    if (alongStepM == null || carAlongM == null) return straightM;
    const d = Math.max(0, alongStepM - carAlongM);
    return d + 20 < straightM ? straightM : d;
  }
  /** v3.10.104: arrived when within 30 m of the place, or less than 30 m of route is left (a place far from the road). */
  function hasArrived(distToPlaceM, remainOnRouteM) {
    return distToPlaceM < 30 || (remainOnRouteM != null && remainOnRouteM < 30);
  }
  /** v3.10.104: the saved Google navigation (localStorage gmapNav) if it is fresh: { name, address, lat, lng } or null.
   *  v3.10.105: "fresh" = refreshed by the running navigation within the last 10 min (a reload on shifting into R), not 3 h:
   *  a trip that ended without the arrival (parked 50 m before the end) must not start again on the next drive. */
  const NAV_KEY = "gmapNav", NAV_MAX_AGE_MS = 10 * 60 * 1000, NAV_NEAR_M = 300;
  function parseSavedNav(str, now) {
    try {
      const n = JSON.parse(str || "null");
      if (!n || !isFinite(n.lat) || !isFinite(n.lng) || !(now - n.t >= 0 && now - n.t < NAV_MAX_AGE_MS)) return null;
      return { name: String(n.name || "დანიშნულების ადგილი"), address: String(n.address || ""), lat: +n.lat, lng: +n.lng };
    } catch (_) { return null; }
  }

  /** Arrival strip text: traffic ETA of the route scaled by the share still to drive. */
  function etaInfo(remainM, totalM, durationSec, nowMs, pace) {
    const sec = liveRemainSec(totalM > 0 ? durationSec * Math.min(1, remainM / totalM) : durationSec, pace);
    const min = Math.max(0, Math.round(sec / 60));
    const at = new Date(nowMs + sec * 1000);
    const hhmm = String(at.getHours()).padStart(2, "0") + ":" + String(at.getMinutes()).padStart(2, "0");
    const dur = min >= 60 ? Math.floor(min / 60) + " სთ " + (min % 60) + " წთ" : min + " წთ";
    return { arrive: hhmm, dur, dist: fmtDist(remainM) };
  }

  /** v3.10.116: weather along the route. Points every `everyM` along the line (and the end), each with the time the car is
   *  expected there (the traffic ETA shared out by distance). Only for routes of 25 km or more, at most 8 points. */
  function routeWeatherPoints(coords, cum, durationSec, everyM = 20000) {
    const total = cum && cum.length ? cum[cum.length - 1] : 0;
    if (!coords || coords.length < 2 || total < 25000) return [];
    const step = Math.max(everyM, total / 8);
    const pts = [];
    let k = 0;
    for (let d = step; d < total + 1; d = d + step > total && d < total ? total : d + step) {
      while (k < cum.length - 2 && cum[k + 1] < d) k++;
      const t = cum[k + 1] > cum[k] ? Math.min(1, (d - cum[k]) / (cum[k + 1] - cum[k])) : 0;
      const a = coords[k], b = coords[k + 1];
      pts.push({ lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng), alongM: d, etaSec: durationSec * d / total });
      if (d >= total) break;
    }
    return pts.slice(0, 8);
  }
  /** Bad weather for driving at one point: snow, ice (0 °C or below with wet road), storm, heavy rain, fog. null = fine. */
  function weatherHazard(code, tempC, precipMm) {
    const c = +code, t = +tempC, p = +precipMm || 0;
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return { sev: 5, text: "თოვლი" };
    if (t <= 0 && (p > 0 || (c >= 51 && c <= 67) || (c >= 80 && c <= 82))) return { sev: 4, text: "მოყინვის საფრთხე" };
    if (c >= 95) return { sev: 3, text: "ჭექა-ქუხილი" };
    if (c === 65 || c === 82 || c === 67 || p >= 4) return { sev: 2, text: "ძლიერი წვიმა" };
    if (c === 45 || c === 48) return { sev: 1, text: "ნისლი" };
    if (t <= 1) return { sev: 1, text: "ყინვა" };
    return null;
  }
  /** Georgian "near X": გუდაური -> გუდაურთან, ქუმლისციხე -> ქუმლისციხესთან, a non-Georgian name -> "X-თან". */
  function nearForm(name) {
    const n = String(name || "").trim();
    if (/ი$/.test(n)) return n.slice(0, -1) + "თან";
    if (/[აეოუ]$/.test(n)) return n + "სთან";
    return /[ა-ჰ]$/.test(n) ? n + "თან" : n + "-თან";
  }
  /** "🌨️ ქუმლისციხესთან თოვლი, -3° (≈ 13:40)"; without a place name "~85 კმ-ში". */
  function hazardText(h, name, tempC, alongM, atMs) {
    const icon = h.sev === 5 ? "🌨️" : h.sev === 4 ? "🧊" : h.sev === 3 ? "⛈️" : h.sev === 2 ? "🌧️" : h.sev === 1 && h.text === "ნისლი" ? "🌫️" : "❄️";
    const at = new Date(atMs), hm = String(at.getHours()).padStart(2, "0") + ":" + String(at.getMinutes()).padStart(2, "0");
    const where = name ? nearForm(name) : "~" + Math.round(alongM / 1000) + " კმ-ში";
    return icon + " " + where + " " + h.text + ", " + Math.round(tempC) + "° (≈ " + hm + ")";
  }

  /** v3.10.118: the banner line for a hazard ahead (distance rounded to 10 m). */
  function hazardLine(h) {
    const d = Math.max(10, Math.round((h.distanceMeters || 0) / 10) * 10);
    if (h.kind === "bump") return "🔺 ბარიერი " + d + " მეტრში";
    if (h.kind === "rail") return "🚂 გადასასვლელი " + d + " მეტრში";
    if (h.kind === "school") return "🏫 სკოლა მარშრუტზე, შეანელე";
    return "";
  }

  /** v3.10.117: "დღეს 21:00" / "ხვალ 09:00" / "5 ნოემბერს 09:00" for a planned departure. */
  function whenText(ms, now = Date.now()) {
    const d = new Date(ms), n = new Date(now);
    const hm = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    const day0 = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
    const days = Math.floor((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - day0) / 864e5);
    if (days === 0) return "დღეს " + hm;
    if (days === 1) return "ხვალ " + hm;
    const months = ["იანვარს", "თებერვალს", "მარტს", "აპრილს", "მაისს", "ივნისს", "ივლისს", "აგვისტოს", "სექტემბერს", "ოქტომბერს", "ნოემბერს", "დეკემბერს"];
    return d.getDate() + " " + months[d.getMonth()] + " " + hm;
  }
  /** A plan is used from 90 min before its time until 3 h after it; earlier it is only mentioned. */
  function planState(departAt, now) {
    const m = (departAt - now) / 60000;
    return m > 90 ? "later" : m >= -180 ? "now" : "gone";
  }

  /** v3.10.115: recent places (newest first, max 5, the same place only once: same name or within 60 m). */
  function addRecent(list, p, max = 5) {
    const out = [p].concat((list || []).filter((r) => r && r.name !== p.name && meters(r, p) > 60));
    return out.slice(0, max);
  }
  /** v3.10.115: the "then" line: what the maneuver after the next one is, in two words; "" when there is nothing to say. */
  function thenPhrase(m) {
    m = String(m || "");
    const side = /LEFT/.test(m) ? "მარცხნივ" : /RIGHT/.test(m) ? "მარჯვნივ" : "";
    if (/^UTURN/.test(m)) return "მობრუნება";
    if (/^ROUNDABOUT/.test(m)) return "წრეზე";
    if (/^RAMP/.test(m)) return side ? "გასასვლელი " + side : "";
    if (/^FORK/.test(m)) return side ? "განშტოება " + side : "";
    if (/SLIGHT/.test(m)) return side ? "ოდნავ " + side : "";
    if (/SHARP/.test(m)) return side ? "მკვეთრად " + side : "";
    if (/^TURN_(LEFT|RIGHT)$/.test(m)) return side;
    return "";
  }
  /** The next maneuver is "close" after the coming one: under 150 m apart (along the route when known). */
  function thenIsClose(gapM) { return isFinite(gapM) && gapM >= 0 && gapM < 150; }

  /** v3.10.110: map zoom while following, by speed (Samvel: street names and house numbers on the Google map). Google shows
   *  house numbers from about zoom 18, so slow or standing = 18; town speed = 17; above 65 km/h = 16 (more road ahead).
   *  Hysteresis (18 until > 20 km/h, 16 until < 55 km/h) so a speed around a threshold does not zoom back and forth. */
  function autoZoom(kmh, cur) {
    const z = Math.round(cur);
    if (kmh < 12) return 18;
    if (kmh > 65) return 16;
    if (z === 18) return kmh > 20 ? 17 : 18;
    if (z === 16) return kmh < 55 ? 17 : 16;
    return 17;
  }

  function fmtDist(m) { return m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 0 : 1) + " კმ" : Math.round(m / 10) * 10 + " მ"; }

  // ---------- the mode ----------
  const S = {
    enabled: false, key: "", open: false, map: null, traffic: null, trafficOn: false, loading: null, g: null,
    carMarker: null, carPos: null, carHeading: 0, follow: true, placeMarker: null, catMarkers: [], activeCat: null,
    routeLines: [], routes: [], routeIdx: 0, stepIdx: 0, segIdx: 0, offRouteTracker: null, pace: null, rerouting: false, voice: null, glide: null, raf: null, lastFrame: 0, idle: 0, lastFix: null,
    vector: false, mapId: "", carRot: null, carTimer: null, lastCam: null, lastMarker: null, camCount: 0, gfps: 0, gscale: 0, gtilt: 20, debug: false, warned: {}, rebuilding: false,
    navigating: false, place: null, sessionToken: null, night: null, timers: []
  };

  const $ = (id) => document.getElementById(id);
  // the main app's SpeechAssistant (speech.js): Georgian TTS + chimes, honours the driver's mute button
  const speak = (text) => { try { if (window.speechAssistant) window.speechAssistant.speak(text); } catch (_) {} };
  const say = (msg) => { if (typeof window !== "undefined" && window.showToast) window.showToast(msg, "info", 3500); };

  // ---------- free-tier guard: every paid Google call asks our server first (/api/google-permit) ----------
  const SKU_LABEL = { routes: "საცობიანი მარშრუტი", routes_traffic: "საცობის ფერები მარშრუტზე", mapload: "Google რუკის გახსნა", autocomplete: "ძებნა", details: "ადგილის დეტალები", nearby: "კატეგორიის ძებნა" };

  /** Driver-facing text for a cap answer from /api/google-permit. */
  function capText(j) {
    return "Google-ის უფასო " + (j.reason === "day" ? "დღის" : "თვის") + " ლიმიტი ამოიწურა: " + (SKU_LABEL[j.sku] || j.sku) +
      ". განახლდება " + j.resetsOn + "-ს. მანამდე Google-ის ეს ფუნქცია არ იმუშავებს.";
  }

  /** Toast once per SKU and month when 80 % of our monthly cap is used. */
  function warnText(j) {
    return "Google-ის უფასო თვიური ლიმიტის " + Math.round(100 * j.month / j.monthCap) + "% დაიხარჯა: " + (SKU_LABEL[j.sku] || j.sku) + " (" + j.month + "/" + j.monthCap + ")";
  }

  /** Resolves with the permit; at a cap it shows the reason and throws an Error with code "cap:<sku>:<day|month>". */
  async function permit(sku, quiet, reason) {   // quiet (v3.10.145): no toast/voice on a cap or the 80 % warning (an optional extra)
    let r, j = null;   // reason (v3.10.151): why a route was asked for, counted per day on the server (/api/google-usage)
    try { r = await fetch("/api/google-permit?sku=" + sku + (reason ? "&reason=" + encodeURIComponent(reason) : ""), { cache: "no-store", credentials: "same-origin" }); }
    catch (_) { const e = new Error("ლიმიტის სერვერი მიუწვდომელია, Google-ის მოთხოვნა არ გაიგზავნა"); e.code = "permit"; throw e; }
    try { j = await r.json(); } catch (_) {}
    if (!r.ok) {
      const isCap = j && j.error === "cap";
      const e = new Error(isCap ? capText(j) : "Google-ის ნებართვა ვერ მივიღე (" + r.status + ")");
      e.code = isCap ? "cap:" + sku + ":" + j.reason : "http" + r.status;
      if (isCap && !quiet) { setStatus(e.message, 8000); say(e.message); }
      throw e;
    }
    if (j && j.warn && !quiet) {
      const k = sku + ":" + j.resetsOn;
      if (!S.warned[k]) { S.warned[k] = true; say(warnText(j)); }
    }
    return j;
  }
  const isCap = (e) => !!(e && typeof e.code === "string" && e.code.indexOf("cap:") === 0);

  /** The status bubble; with ms it hides itself after that long. v3.10.105: one timer, so an older timer never hides a newer text. */
  function setStatus(text, ms) {
    clearTimeout(S.statusTimer);
    if (text && ms) S.statusTimer = setTimeout(() => setStatus(""), ms);
    const el = $("gmap-status");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("show", !!text);
  }

  function loadGoogle(key) {
    if (S.loading) return S.loading;
    S.loading = new Promise((resolve, reject) => {
      if (window.google && window.google.maps && window.google.maps.importLibrary) { resolve(); return; }
      const timer = setTimeout(() => reject(new Error("Google რუკის ჩატვირთვა დაიგვიანა")), 20000);
      window.__gmapReady = () => { clearTimeout(timer); resolve(); };
      window.gm_authFailure = () => {
        setStatus("Google-მა გასაღები უარყო: შეამოწმეთ გასაღების შეზღუდვა (HTTP referrer) და ჩართული API-ები.");
      };
      const s = document.createElement("script");
      s.src = buildLoaderUrl(key, "__gmapReady");
      s.async = true;
      s.onerror = () => { clearTimeout(timer); reject(new Error("Google რუკა ვერ ჩაიტვირთა")); };
      document.head.appendChild(s);
    }).then(async () => {
      // v3.10.126: only "maps" before the first picture; "places" (search) loads after it (ensurePlaces)
      const maps = await window.google.maps.importLibrary("maps");
      S.g = { maps, places: null, core: window.google.maps };
    }).catch((e) => { S.loading = null; throw e; });
    return S.loading;
  }

  /** v3.10.126: the last config (the browser key and Map ID the page gets anyway) is kept on the device, so the next start
   *  does not wait for /api/gmaps-config (~1 s on the car before the Maps script could even start). The server answer still
   *  comes and replaces it for the next start. */
  const CFG_KEY = "gmapCfg1";
  function cachedConfig() {
    try { const j = JSON.parse(localStorage.getItem(CFG_KEY) || "null"); return j && j.enabled && typeof j.key === "string" && j.key ? j : null; } catch (_) { return null; }
  }
  function storeConfig(c) {
    try { if (c && c.enabled) localStorage.setItem(CFG_KEY, JSON.stringify(c)); else if (c && c.http) localStorage.removeItem(CFG_KEY); } catch (_) {}
    return c;
  }

  async function fetchConfig() {
    try {
      const r = await fetch("/api/gmaps-config", { cache: "no-store", credentials: "same-origin" });
      if (!r.ok) return { enabled: false, http: r.status };
      const j = await r.json();
      return j && j.enabled && typeof j.key === "string" && j.key ? { enabled: true, key: j.key, mapId: typeof j.mapId === "string" ? j.mapId : "", mapIdClean: typeof j.mapIdClean === "string" ? j.mapIdClean : "" } : { enabled: false, http: 200 };
    } catch (_) { return { enabled: false }; }
  }

  function currentCenter() {
    const p = window.currentPos;
    return p && isFinite(p.lat) && isFinite(p.lng) ? { lat: p.lat, lng: p.lng } : TBILISI;
  }

  /** Raster (default: light on the MCU2, JSON styles, north-up) or vector (test: needs a Map ID, can turn heading-up). */
  function mapOptions(vector, night, view) {
    const o = { center: view.center, zoom: view.zoom, disableDefaultUI: true, gestureHandling: "greedy", clickableIcons: false, keyboardShortcuts: false };
    if (!vector) { o.styles = mapStyles(night); return o; }
    o.mapId = (cleanOn() && S.mapIdClean) || S.mapId || "DEMO_MAP_ID";   // v3.10.130: 📍 off = the Map ID without places   // DEMO_MAP_ID is Google's test id; set GOOGLE_MAP_ID on the server for real use
    o.renderingType = "VECTOR";
    o.colorScheme = night ? "DARK" : "LIGHT";   // a Map ID map ignores `styles`; the colour scheme is fixed at creation
    o.heading = view.heading || 0;
    o.tilt = lookTilt();   // v3.10.98: 20 by default (best row while driving in the v3.10.97 car test; 45 cost ~30-40%); ?gtilt=0 = flat
    // v3.10.128 (Samvel's photos of the Tesla's own map, also Google): "sat" = satellite with road names, flat, like the
    // Tesla's satellite view; "dark" = the Tesla's dark plain view: dark, flat, no places (the styles try; a Map ID map may ignore them)
    if (S.look === "sat") o.mapTypeId = "hybrid";
    if (S.look === "dark") { o.colorScheme = "DARK"; o.styles = MIN_STYLES; }
    return o;
  }

  /** v3.10.128: the tilt of the vector map: the 3D look tilts (?gtilt), the Tesla-like looks are flat like the Tesla's map. */
  function lookTilt() { return S.look === "sat" || S.look === "dark" ? 0 : (S.gtilt || 0); }
  const MIN_STYLES = [{ featureType: "poi", stylers: [{ visibility: "off" }] }, { featureType: "transit", stylers: [{ visibility: "off" }] }];

  /** One map per look: classic, vector light, vector dark (a vector map's colour scheme is fixed when it is created);
   *  v3.10.128: satellite and the dark plain look are maps of their own (their colours do not follow the night mode). */
  function mapKey(vector, night, look, clean) {
    const k = vector && look === "sat" ? "vector-sat" : vector && look === "dark" ? "vector-min" : vector ? (night ? "vector-dark" : "vector-light") : "raster";
    return vector && clean ? k + "-clean" : k;   // v3.10.130: the map without places is another Map ID, so another kept map
  }
  /** v3.10.130: places hidden (📍 off) and a second Map ID for that exists (GOOGLE_MAP_ID_CLEAN on the server). */
  function cleanOn() { return !!(S.clean && S.mapIdClean); }

  /**
   * Shows the map for the current look. v3.10.59: a map made once is kept and shown again (Antigravity's review: a new
   * google.maps.Map per 3D / night toggle left the old WebGL context alive and Chromium caps them at ~8-16, and every new
   * map is a billed map load). So at most 3 maps exist, and toggling back costs nothing.
   */
  function createMap(view) {
    const { Map, TrafficLayer } = S.g.maps;
    const box = $("gmap-canvas");
    S.night = !!window.__night;
    const key = mapKey(S.vector, S.night, S.look, cleanOn());
    // v3.10.136 (design audit): the light 3D day map gets a darker side panel (A2), the dark looks a dark compass (B6)
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("gmap-light", S.look !== "sat" && S.look !== "dark" && !S.night);
      document.documentElement.classList.toggle("gmap-dim", S.look === "dark" || !!S.night);
    }
    const v = view || { center: currentCenter(), zoom: S.fixedZoom || 16 };
    S.maps = S.maps || {};
    // the overlays live on one map at a time: take them off the one we leave
    if (S.carMarker) S.carMarker.setMap(null);
    if (S.traffic) S.traffic.setMap(null);
    Object.keys(S.maps).forEach((k) => { S.maps[k].el.style.display = k === key ? "" : "none"; });
    if (S.maps[key]) {
      S.map = S.maps[key].map;
      S.maps[key].el.style.display = "";
      S.map.setCenter(v.center);
      if (v.zoom) S.map.setZoom(v.zoom);
      if (S.vector && isFinite(v.heading)) S.map.setHeading(v.heading);
      if (S.vector && S.map.setTilt) S.map.setTilt(lookTilt());
    } else {
      const el = document.createElement("div");   // a fresh element per map: a Map ID cannot be added to an existing map
      // the GPU camera turns the vector map picture: its div is larger than the screen (?gscale does not apply then)
      // v3.10.125: ?gscale goes on a wrapper; Google rewrites the map div's own style and dropped the transform (the map
      // covered only the top-left s x s of the screen, so every earlier "70%" test row measured a smaller map)
      let outer = el;
      if (S.gpuOn && S.vector) el.style.cssText = "position:absolute;left:-25%;top:-25%;width:150%;height:150%;will-change:transform";
      else if (S.gscale > 0 && S.gscale < 1) { outer = document.createElement("div"); outer.style.cssText = scaledBoxStyle(S.gscale); el.style.cssText = "position:absolute;inset:0"; outer.appendChild(el); }
      else el.style.cssText = scaledBoxStyle(0);
      box.appendChild(outer);
      S.map = new Map(el, mapOptions(S.vector, S.night, v));
      S.maps[key] = { map: S.map, el: outer };
      // v3.10.125: how long the first picture takes (the car: "the light map loads with difficulty"); full test / HUD
      { const m = S.map, t0 = performance.now(); const l = m.addListener("tilesloaded", () => { l.remove(); S.firstTilesMs = Math.round(performance.now() - t0); }); }
      // v3.10.96: the car photos showed a flat map with tilt 45 in the options; set it again once the first tiles are in
      if (S.vector && lookTilt()) { const m = S.map, t = lookTilt(); const l = m.addListener("tilesloaded", () => { l.remove(); if (m.setTilt) m.setTilt(t); }); }
      S.map.addListener("dragstart", () => { S.follow = false; S.pressLL = null; clearTimeout(S.panTimer); $("gmap-btn-me") && $("gmap-btn-me").classList.remove("active"); });
      S.map.addListener("dragend", armPanReturn);   // v3.10.143 (Samvel, like Tesla): back to the car PAN_RETURN_MS after the finger lets go
      // v3.10.140 (Tesla manual: a pin is dropped by pressing and holding): a short tap only tucks the panel away, a press of
      // LONG_PRESS_MS without moving marks the place. A stray touch while driving no longer opens a card.
      S.map.addListener("mousedown", (e) => { S.pressLL = e && e.latLng; S.pressAt = Date.now(); });
      S.map.addListener("mouseup", (e) => {
        const ll = S.pressLL; S.pressLL = null;
        if (ll && Date.now() - (S.pressAt || 0) >= LONG_PRESS_MS) { S.longAt = Date.now(); tapPlace((e && e.latLng) || ll); }
      });
      S.map.addListener("contextmenu", (e) => {   // a touch screen's own long press (and a right click) does the same once
        if (Date.now() - (S.longAt || 0) < 1500) return;
        S.longAt = Date.now(); S.pressLL = null; tapPlace(e && e.latLng);
      });
      S.map.addListener("click", () => {   // v3.10.112: a tap on the map tucks the panel away; v3.10.140 (Samvel): and brings it back
        if (Date.now() - (S.longAt || 0) < 1500) return;
        if (!S.sideFixed) setSideOpen(!S.sideOpen);
      });
    }
    S.carMarker = null; S.carRot = null; S.lastMarker = null; S.lastCam = null;
    S.traffic = new TrafficLayer();
    // v3.10.124 (Samvel: "everything to the minimum"): traffic is off until the driver turns it on (new key, so the old
    // default-on choice does not carry over); the car tests showed the layer costs 30-50% fps on the MCU2. ?gtraffic=1 forces it on.
    try { S.trafficOn = localStorage.getItem("gmapTraffic2") === "1"; } catch (_) { S.trafficOn = false; }
    if (S.forceTraffic) S.trafficOn = true;
    if (S.noTraffic) S.trafficOn = false;   // v3.10.93 ?gtraffic=0 (test): no traffic layer, the saved choice is left alone
    applyTraffic();
  }

  /** v3.10.147 (Samvel's car photo, satellite): while navigating on a route that has its own traffic colours, the whole-map
   *  traffic layer stays off: the coloured streets all around hid the route. A tap on 🚦 brings it back for this visit. */
  function routeHasColors() { const r = S.routes[S.routeIdx]; return !!(S.navigating && r && r.trafficLine); }

  function applyTraffic() {
    const byRoute = routeHasColors() && !S.trafficManual;
    const show = S.trafficOn && !S.trafficPaused && !byRoute;
    if (S.traffic && S.trafficShown !== show) { S.traffic.setMap(show ? S.map : null); S.trafficShown = show; }
    else if (S.traffic && show) S.traffic.setMap(S.map);
    const b = $("gmap-btn-traffic");
    if (b) { b.classList.toggle("active", S.trafficOn); b.classList.toggle("paused", S.trafficOn && (!!S.trafficPaused || byRoute)); }
  }

  /** v3.10.123: once per GPS fix, the traffic auto-pause (only for the 3D map while following; ?gtrafficauto=0 turns it off). */
  function trafficTick(kmh) {
    if (S.noTrafficAuto || S.trafficManual || !S.trafficOn || !S.traffic) return;
    if (!S.trafficGov) S.trafficGov = createTrafficGovernor();
    const p = S.vector && S.follow ? S.trafficGov.update(performance.now(), kmh, S.camCount) : false;
    if (p !== !!S.trafficPaused) { S.trafficPaused = p; applyTraffic(); }
  }

  /** Re-creates the map (vector on/off, or night on a vector map) and puts our overlays back on it. */
  /** Every new google.maps.Map is a billed map load, so a rebuild needs a permit; onDenied undoes the toggle that asked for it. */
  async function rebuildMap(onDenied) {
    if (!S.map || S.rebuilding) return;
    S.rebuilding = true;
    const kept = S.maps && S.maps[mapKey(S.vector, !!window.__night, S.look, cleanOn())];   // showing a kept map again is not a new map load
    if (!kept) { try { await permit("mapload"); } catch (_) { S.rebuilding = false; if (onDenied) onDenied(); return; } }
    S.rebuilding = false;
    if (!S.map) return;
    const c = S.map.getCenter();
    createMap({ center: c ? { lat: c.lat(), lng: c.lng() } : currentCenter(), zoom: S.map.getZoom() || 16, heading: S.carHeading });
    if (S.place && S.placeMarker) S.placeMarker.setMap(S.map);
    S.catMarkers.forEach((m) => m.setMap(S.map));
    if (S.routes.length) drawRoutes();
    if (S.sigMarkers) S.sigMarkers.forEach((m) => m.setMap(S.map));   // v3.10.118: the traffic lights move to the new map
    updatePanelButtons();
    wakeCar();
  }

  /** v3.10.130 (Samvel: one button to hide / show the places at once): switches to the second Map ID and back. The first
   *  switch is one new map load; after that both maps are kept and switching is instant. */
  function togglePlaces() {
    if (!S.mapIdClean) { say("ადგილების გათიშვას სჭირდება მეორე Map ID (GOOGLE_MAP_ID_CLEAN Render-ში)"); return; }
    S.clean = !S.clean;
    try { localStorage.setItem("gmapClean", S.clean ? "1" : "0"); } catch (_) {}
    updatePlacesBtn();
    if (S.map) rebuildMap(() => { S.clean = !S.clean; try { localStorage.setItem("gmapClean", S.clean ? "1" : "0"); } catch (_) {} updatePlacesBtn(); });
  }
  function updatePlacesBtn() {
    const b = $("gmap-btn-places");
    if (!b) return;
    b.hidden = !S.mapIdClean;
    b.classList.toggle("active", !cleanOn());   // lit = the places are shown
    b.title = cleanOn() ? "ადგილები: დამალულია (დააჭირე საჩვენებლად)" : "ადგილები: ჩანს (დააჭირე დასამალად)";
  }

  function updatePanelButtons() {
    updatePlacesBtn();
    const v = $("gmap-btn-vector"); if (v) v.classList.toggle("active", S.vector);
    const n = $("gmap-btn-night"); if (n) n.classList.toggle("active", !!window.__night);
  }

  function syncNight() {
    const night = !!window.__night;
    if (!S.map || night === S.night) return;
    if (S.vector && (S.look === "sat" || S.look === "dark")) { S.night = night; updatePanelButtons(); return; }   // v3.10.128: these looks keep their colours
    if (S.vector) rebuildMap(() => { S.night = night; updatePanelButtons(); });   // colorScheme is fixed at creation; at the cap keep the old colours
    else { S.night = night; S.map.setOptions({ styles: mapStyles(night) }); }
    updatePanelButtons();
  }

  function markerIcon(rotation) {
    return { path: S.g.core.SymbolPath.FORWARD_CLOSED_ARROW, scale: 6, rotation, fillColor: "#3e6ae1", fillOpacity: 1, strokeColor: "#ffffff", strokeWeight: 2 };
  }

  // Arrow/camera rate: 20 fps on both maps (v3.10.95: the 3D map was 10 fps; the parked car test showed 20 smoother).
  // ?gfps=N (2..30) overrides both, for measuring in the car.
  function carFrameMs() { return S.gfps ? 1000 / S.gfps : (S.vector ? (S.gpuOn ? 16 : 50) : 50); }   // v3.10.127: 20/s again (the emulated full test: 6.2 real camera moves/s vs 4.6 at 10/s, same CPU busy)   // GPU camera: the turn is cheap, 60 fps

  /** One frame of the glide: arrow position/rotation, and the camera while following (heading-up on the vector map). */
  function drawCar(f) {
    S.carHeading = f.heading;
    const pos = { lat: f.lat, lng: f.lng };
    const headingUp = S.vector && S.follow && !S.northUp;
    // the marker is drawn upright on the screen, so on a rotated map its rotation is relative to the map heading
    const mapHeading = S.vector && S.map.getHeading ? (S.map.getHeading() || 0) : 0;
    const rot = Math.round(headingUp ? 0 : ((f.heading - mapHeading) % 360 + 360) % 360);
    updateCompass(headingUp ? f.heading : mapHeading);
    if (!S.carMarker) { S.carMarker = new S.g.core.Marker({ position: pos, map: S.map, icon: markerIcon(rot), zIndex: 999, clickable: false }); S.carRot = rot; S.lastMarker = pos; }
    else {
      if (!S.lastMarker || meters(S.lastMarker, pos) >= 0.3) { S.carMarker.setPosition(pos); S.lastMarker = pos; }
      if (rot !== S.carRot) { S.carMarker.setIcon(markerIcon(rot)); S.carRot = rot; }
    }
    if (!S.follow) { S.lastCam = null; S.zoomTgt = null; gpuReset(); return; }
    const el = S.map.getDiv && S.map.getDiv();
    const gpu = S.gpuOn && headingUp && S.map.moveCamera && el;
    const h = ((el && el.clientHeight) || 800) / (gpu ? GPU_OVERSCAN : 1);   // the oversized div: use the visible height
    const zStep = gpu ? null : easedZoom(performance.now());
    const zoom = zStep != null ? zStep : (S.map.getZoom() || 16);
    const center = aheadPoint(window.MapGL, pos, f.heading, zoom, h, 0.25);
    if (gpu) {
      const now = performance.now();
      const plan = gpuPlan(S.gpuR, { t: now, heading: f.heading, pos }, { zoom, w: el.clientWidth, h: el.clientHeight, hVis: h }, { everyMs: S.gpuMs, maxAngle: 12 });
      gpuArrow(true);
      if (plan.draw) {
        S.map.moveCamera({ center, heading: f.heading });
        S.gpuR = { t: now, heading: f.heading, center };
        S.lastCam = { lat: center.lat, lng: center.lng, heading: f.heading }; S.camCount++;
        el.style.transform = "";
        gpuLogo(el, 0);
      } else {
        el.style.transformOrigin = plan.ox.toFixed(1) + "px " + plan.oy.toFixed(1) + "px";
        el.style.transform = "rotate(" + plan.theta.toFixed(2) + "deg) translate(" + plan.tx.toFixed(1) + "px," + plan.ty.toFixed(1) + "px)";
        gpuLogo(el, plan.theta);
      }
      return;
    }
    gpuReset();
    const cam = { lat: center.lat, lng: center.lng, heading: headingUp ? f.heading : null };
    const halfPx = 0.5 * 156543.03392 * Math.cos(center.lat * Math.PI / 180) / Math.pow(2, zoom);
    if (zStep == null && !cameraNeedsUpdate(S.lastCam, cam, halfPx, 1)) return;
    S.lastCam = cam; S.camCount++;
    if (headingUp && S.map.moveCamera) S.map.moveCamera(zStep != null ? { center, heading: f.heading, zoom: zStep } : { center, heading: f.heading });
    else { S.map.setCenter(center); if (zStep != null) S.map.setZoom(zStep); }
  }

  /** v3.10.111 (Samvel): the compass turns with the map, so "N" always points north. Only a CSS rotation of a small SVG,
   *  and only when the angle changed by a degree or more. */
  function updateCompass(mapHeading) {
    const r = $("gmap-compass-rose");
    if (!r) return;
    const a = Math.round(-(mapHeading || 0));
    if (a === S.compassDeg) return;
    S.compassDeg = a;
    r.style.transform = "rotate(" + a + "deg)";
  }

  /** v3.10.112 (design "ე"): hide the side panel after 8 s without a touch while the car moves (> 10 km/h); it never hides
   *  by itself while standing. ?gside=fixed keeps it open. */
  function sideShouldHide(open, kmh, idleMs) { return !!open && kmh > 10 && idleMs > 8000; }

  function setSideOpen(open) {
    S.sideOpen = !!open;
    S.sideTouchAt = Date.now();
    const layer = $("gmap-layer");
    if (layer) layer.classList.toggle("side-closed", !S.sideOpen);
  }

  function sideTick() {
    if (S.sideFixed) return;
    if (sideShouldHide(S.sideOpen, S.lastKmh || 0, Date.now() - (S.sideTouchAt || 0))) setSideOpen(false);
    const fab = $("gmap-fab-me"), me = $("gmap-btn-me");
    if (fab && me) fab.classList.toggle("active", me.classList.contains("active"));
  }

  /** A tap on the compass: north up (the map stops turning) or back to heading up. Kept in localStorage. */
  function toggleNorthUp() {
    S.northUp = !S.northUp;
    try { localStorage.setItem("gmapNorthUp", S.northUp ? "1" : "0"); } catch (_) {}
    const c = $("gmap-compass");
    if (c) c.classList.toggle("north-up", S.northUp);
    if (S.northUp && S.map && S.vector && S.map.setHeading) S.map.setHeading(0);
    if (S.northUp) updateCompass(0);
    S.lastCam = null;
    say(S.northUp ? "რუკა: ჩრდილოეთი ზემოთ" : "რუკა: მოძრაობის მიმართულებით");
    wakeCar();
  }

  // ---- v3.10.79 GPU camera helpers (?gcam=gpu) ----
  const GPU_OVERSCAN = 1.5;   // the vector map div is 150% of the screen, centred: a 12 deg turn never shows its corners

  /** Our own arrow, fixed on the screen where the car is shown (Google's marker would need a redraw for every new angle). */
  function gpuArrow(on) {
    let a = $("gmap-gpu-car");
    if (on && !a) {
      a = document.createElement("div");
      a.id = "gmap-gpu-car";
      const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg"), poly = document.createElementNS(NS, "polygon");
      svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "34"); svg.setAttribute("height", "34");
      [["points", "12 2 20 21 12 16 4 21"], ["fill", "#3e6ae1"], ["stroke", "#fff"], ["stroke-width", "2"], ["stroke-linejoin", "round"]].forEach(([k, v]) => poly.setAttribute(k, v));
      svg.appendChild(poly); a.appendChild(svg);
      $("gmap-layer").appendChild(a);
    }
    if (a) a.style.display = on ? "" : "none";
    if (S.carMarker) S.carMarker.setMap(on ? null : S.map);
  }

  /** Google's logo and data credit stay upright and readable while the picture is turned (Google's terms: always visible). */
  function gpuLogo(el, theta) {
    if (!S.logoEls || !S.logoEls.length || !S.logoEls[0].isConnected) {
      const logo = el.querySelector('a[href*="maps.google.com/maps"], a[title*="Google"]');
      S.logoEls = [logo && logo.parentElement].concat(Array.from(el.querySelectorAll(".gm-style-cc"))).filter(Boolean);
    }
    const t = theta ? "rotate(" + (-theta).toFixed(2) + "deg)" : "";
    S.logoEls.forEach((n) => { n.style.transform = t; });
  }

  /** Back to the plain Google map (the driver pans, classic map, Google mode closed). */
  function gpuReset() {
    S.gpuR = null;
    const el = S.map && S.map.getDiv && S.map.getDiv();
    if (el && el.style.transform) el.style.transform = "";
    if (el && S.logoEls) gpuLogo(el, 0);
    if ($("gmap-gpu-car") && $("gmap-gpu-car").style.display !== "none") gpuArrow(false);
  }

  function carLoop(ts) {
    S.raf = null;
    if (!S.open || !S.map || !S.glide) return;
    const dt = Math.min(1000, S.lastFrame ? ts - S.lastFrame : 16);
    S.lastFrame = ts;
    const f = S.glide.frame(performance.now(), dt);
    if (f) drawCar(f);
    S.idle = (f && f.moving) || S.zoomTgt != null ? 0 : S.idle + 1;
    // the next frame is timed with setTimeout (no idle rAF wake-ups every 16 ms just to check the clock); sleeps when standing
    if (S.idle < 1500 / carFrameMs()) S.carTimer = setTimeout(() => { S.carTimer = null; S.raf = requestAnimationFrame(carLoop); }, Math.max(0, carFrameMs() - 8));
    else S.lastFrame = 0;
  }

  function wakeCar() { S.idle = 0; if (!S.raf && !S.carTimer && S.open) S.raf = requestAnimationFrame(carLoop); }

  /** ?debug=1: the browser's real frame rate while Google mode is open (the main HUD only measures our MapLibre map). */
  function startDebugMeter() {
    if (!S.debug || S.debugRaf) return;
    let box = $("gmap-debug");
    if (!box) {
      box = document.createElement("div");
      box.id = "gmap-debug";
      box.style.cssText = "position:absolute;left:12px;bottom:12px;z-index:5;background:rgba(0,0,0,.7);color:#7CFC00;font:14px monospace;padding:6px 10px;border-radius:8px;pointer-events:none";
      $("gmap-layer").appendChild(box);
    }
    const meter = createFpsMeter();
    let cam0 = S.camCount;
    const loop = (t) => {
      if (!S.open) { S.debugRaf = null; return; }
      const fps = meter.tick(t);
      if (fps != null) {
        box.textContent = "Google " + (S.vector ? "3D" : "classic") + "  fps " + fps.toFixed(1) + "  camera " + (S.camCount - cam0) + "/s  arrow " + Math.round(1000 / carFrameMs()) + " fps" +
          "  traffic " + (S.trafficOn ? "on" : "off") + (S.vector && S.map.getTilt ? "  tilt " + Math.round(S.map.getTilt() || 0) + "/" + lookTilt() + "  look " + (S.look || "3d") : "") + (S.gscale ? "  scale " + S.gscale : "") + (S.mapId ? "" : "  DEMO_MAP_ID");
        cam0 = S.camCount;
      }
      S.debugRaf = requestAnimationFrame(loop);
    };
    S.debugRaf = requestAnimationFrame(loop);
  }

  /** Follows autoZoom while the camera follows the car; a zoom the driver chose (+ / −) is kept for 60 s, ?gzoom=0 turns it off. */
  function applyAutoZoom(fix) {
    if (S.noAutoZoom || !S.follow || !S.map || Date.now() - (S.manualZoomAt || 0) < 60000) return;
    const kmh = (fix.speedMs || 0) * 3.6 || window.currentSpeedKmhForLock || 0;
    const cur = S.map.getZoom() || 17;
    const z = autoZoom(kmh, cur);
    if (z === Math.round(cur) || z === S.zoomTgt) return;
    // v3.10.160 (87): on the heading-up vector map the zoom eases over 1.5 s inside the camera moves the glide already makes
    // (no extra redraw); the classic raster map only has whole levels and keeps the plain step
    if (S.vector && S.map.moveCamera && !S.gpuOn && !S.noZoomEase) { S.zoomFrom = cur; S.zoomTgt = z; S.zoomAt = performance.now(); wakeCar(); }
    else S.map.setZoom(z);
  }

  /** v3.10.160 (87): the zoom for this frame while an ease runs (null when none): ease-in-out over 1.5 s. */
  function easedZoom(now) {
    if (S.zoomTgt == null) return null;
    const k = Math.max(0, Math.min(1, (now - S.zoomAt) / 1500));
    const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    const z = S.zoomFrom + (S.zoomTgt - S.zoomFrom) * e;
    if (k >= 1) S.zoomTgt = null;
    return z;
  }

  /** The latest fix from the main app: window.__carFix (GPS heading snapped to the road) or, as a fallback, window.currentPos. */
  function readFix() {
    const f = window.__carFix;
    if (f && isFinite(f.lat) && isFinite(f.lng)) return f;
    const p = window.currentPos;
    if (!p || !isFinite(p.lat) || !isFinite(p.lng)) return null;
    if (S.lastFix && S.lastFix.lat === p.lat && S.lastFix.lng === p.lng) return S.lastFix;
    const hd = S.carPos && meters(S.carPos, p) > 4 ? bearing(S.carPos, p) : S.carHeading;
    return { lat: p.lat, lng: p.lng, headingDeg: hd, speedMs: 0 };
  }

  /** Polls the main app's fix (4x a second); route logic runs once per new fix, the glide animates in between. */
  function syncCar() {
    if (!S.open || !S.map) return;
    syncNight();
    const fix = readFix();
    if (!fix || fix === S.lastFix) return;
    S.lastFix = fix;
    S.lastKmh = (fix.speedMs || 0) * 3.6 || window.currentSpeedKmhForLock || 0;
    updateSignalMarkers({ lat: fix.lat, lng: fix.lng });
    applyAutoZoom(fix);
    trafficTick(S.lastKmh);
    if (S.overview === "park" && S.navigating && S.lastKmh > 8) exitOverview();   // v3.10.140: drove off
    if (!S.glide && window.MapGL) S.glide = createCarGlide(window.MapGL);
    const pos = { lat: fix.lat, lng: fix.lng };
    S.carPos = pos;
    let snap = null;
    const fixT = isFinite(fix.t) ? fix.t : performance.now();   // v3.10.160 (85): the fix's own arrival time, not the time we saw it
    if (!S.navigating && S.glide) { S.glide.setFix(fix, fixT); wakeCar(); }
    if (S.navigating) {
      const rt = S.routes[S.routeIdx];
      S.carAlong = null;   // metres driven along the route; null while off it
      if (rt && rt.coords && rt.coords.length && S.offRouteTracker && !S.rerouting) {
        // look near the last match first (cheap on long routes); scan the whole line only when the car seems off it there
        let nr = nearestOnPolyline(pos, rt.coords, S.segIdx - 20, S.segIdx + 200);
        if (nr.d > OFF_ROUTE_M) nr = nearestOnPolyline(pos, rt.coords);
        if (nr.i >= 0) S.segIdx = nr.i;
        if (nr.i >= 0 && nr.d <= OFF_ROUTE_M) {
          trimPassed(pos, rt.coords, nr.i);
          if (!rt.cum) rt.cum = routeCum(rt.coords);
          S.carAlong = rt.cum[rt.cum.length - 1] - remainingOnRoute(rt.coords, rt.cum, pos, nr.i);
          const total = rt.cum[rt.cum.length - 1];
          if (S.pace && total > 0) S.pace.add(Date.now(), (rt.durationSec || 0) * S.carAlong / total);
          if (routeSnap(nr.d, fix.headingDeg, fix.speedMs, bearing(rt.coords[nr.i], rt.coords[nr.i + 1] || rt.coords[nr.i]))) snap = { coords: rt.coords, cum: rt.cum, along: S.carAlong };
        }
        // v3.10.160 (95): standing (parking lot, lights) or crawling: GPS drift is not a missed turn: no off-route count
        if (offRouteCounts(S.lastKmh) && S.offRouteTracker.update(nr.d, Date.now(), wrongWay(fix, rt.coords, nr.i))) reroute();
      }
      if (S.glide) { S.glide.setFix(fix, fixT, snap); wakeCar(); }
      const left = S.carAlong != null && rt && rt.cum ? rt.cum[rt.cum.length - 1] - S.carAlong : null;
      if (S.place && S.place.loc && hasArrived(meters(pos, S.place.loc), left)) {
        emitNav("arrive", { pos });
        stopNavigation();
        setStatus("დანიშნულების ადგილზე ხართ", 5000);
        speak("დანიშნულების ადგილზე მიხვედით");
        return;
      }
      if (Date.now() - (S.navSavedAt || 0) > 30000) saveNav();
      if (rt && left != null && Date.now() - (S.navEvtAt || 0) > 15000) {   // v3.10.155: every 15 s, for the ETA link
        S.navEvtAt = Date.now();
        const tot = rt.cum[rt.cum.length - 1] || 1;
        emitNav("eta", { pos, remainM: Math.round(left), remainSec: Math.round(liveRemainSec((rt.durationSec || 0) * Math.min(1, left / tot), S.pace ? S.pace.pace() : 1)), name: S.place && S.place.name });
      }
      updateNavBanner();
      updateSignal(pos, fix.headingDeg);
      updateHazards(pos, fix.headingDeg);
    }
  }

  /** Route line as [lat, lng] pairs, the shape traffic-signals.js expects (cached per route). */
  function routeLatLngs() {
    const rt = S.routes[S.routeIdx];
    if (!rt || !rt.coords) return null;
    if (!rt.latLngs) rt.latLngs = rt.coords.map((c) => [c.lat, c.lng]);
    return rt.latLngs;
  }

  /** Traffic light ahead on the Google route (our Overpass data, same rule as the main map: on the route, within 350 m). */
  function updateSignal(pos, headingDeg) {
    const nav = $("gmap-nav");
    if (!nav) return;
    let el = $("gmap-nav-signal");
    if (!el) { el = document.createElement("div"); el.id = "gmap-nav-signal"; el.className = "gmap-nav-signal"; nav.appendChild(el); }
    let sig = null;
    const eng = window.trafficSignalsEngine;
    if (S.navigating && eng && typeof eng.findUpcomingSignal === "function") {
      try { sig = eng.findUpcomingSignal(pos, headingDeg, routeLatLngs()); } catch (_) { sig = null; }
    }
    el.textContent = sig ? "🚦 შუქნიშანი " + sig.distanceMeters + " მეტრში" : "";
    el.classList.toggle("show", !!sig);
  }

  /** v3.10.118 (Samvel): speed bumps, railway level crossings and schools ahead on the route, from the same OSM tiles as the
   *  traffic lights. Shown on the banner; a railway crossing and a school are said once, a bump gets a short chime at 120 m
   *  (Georgian roads have many of them: a voice for each would be too much). */
  function updateHazards(pos, headingDeg) {
    const nav = $("gmap-nav");
    if (!nav) return;
    let el = $("gmap-nav-haz");
    if (!el) { el = document.createElement("div"); el.id = "gmap-nav-haz"; el.className = "gmap-nav-signal gmap-nav-haz"; nav.appendChild(el); }
    const eng = window.trafficSignalsEngine;
    let list = [];
    if (S.navigating && eng && typeof eng.findUpcomingHazards === "function") { try { list = eng.findUpcomingHazards(pos, headingDeg, routeLatLngs()) || []; } catch (_) { list = []; } }
    // v3.10.157 (70, 72): a school only in school hours; a pedestrian crossing only in the dark above 30 km/h
    const NE = typeof window !== "undefined" && window.NavExtras;
    if (NE && NE.filterHazards) {
      const dark = !!S.night || S.look === "dark" || (typeof document !== "undefined" && document.body.classList.contains("night-mode-active"));
      list = NE.filterHazards(list, { kmh: S.lastKmh || 0, dark, xwalk: !/[?&]xwalk=0(&|$)/.test(location.search) });
    }
    el.textContent = list.map((h) => (h.kind === "xwalk" && NE ? NE.hazardText(h) : hazardLine(h))).join("\n");
    el.classList.toggle("show", list.length > 0);
    if (!S.hazSaid || S.hazSaid.size > 300) S.hazSaid = new Set();
    for (const h of list) {
      const k = h.kind + h.lat.toFixed(5) + "," + h.lon.toFixed(5);
      if (S.hazSaid.has(k) || (h.kind === "bump" && h.distanceMeters > 120)) continue;
      if (h.kind === "bump" && (S.lastKmh || 0) < 25) continue;   // v3.10.157 (71): no chime for a bump crawled over
      S.hazSaid.add(k);
      if (h.kind === "bump") { try { if (window.speechAssistant) window.speechAssistant.playChime("alert"); } catch (_) {} }
      else speak(h.kind === "rail" ? "ყურადღება, რკინიგზის გადასასვლელი" : h.kind === "xwalk" ? "ყურადღება, ქვეითთა გადასასვლელი" : "ყურადღება, სკოლის ზონა, შეანელეთ");
    }
  }

  /** v3.10.118 (Samvel: "the traffic lights are not on the Google map"): our OSM traffic lights drawn on the Google map (our data
   *  on the Google map is allowed; Google data on our map is not). Only around the car (900 m), at most 30, from zoom 15,
   *  refreshed when the car moved 120 m or every 8 s, so the MCU2 does not draw hundreds of markers. */
  function signalIcon() {
    if (!S.sigIcon) {
      const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='14' height='30' viewBox='0 0 14 30'><rect x='1' y='1' width='12' height='28' rx='4' fill='#1f2937' stroke='#ffffff' stroke-width='1.5'/>" +
        "<circle cx='7' cy='8' r='3' fill='#ef4444'/><circle cx='7' cy='15' r='3' fill='#f59e0b'/><circle cx='7' cy='22' r='3' fill='#22c55e'/></svg>";
      S.sigIcon = { url: "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg), scaledSize: new S.g.core.Size(14, 30), anchor: new S.g.core.Point(7, 15) };
    }
    return S.sigIcon;
  }
  function updateSignalMarkers(pos, force) {
    const eng = window.trafficSignalsEngine;
    if (!S.map || !S.g || !eng || !pos || S.noSigMarkers) return;   // v3.10.122: off unless ?gsig=1
    const now = Date.now();
    if (!force && S.sigAt && now - S.sigAt < 12000 && S.sigPos && meters(S.sigPos, pos) < 150) return;
    S.sigAt = now; S.sigPos = pos;
    if (!S.sigMarkers) S.sigMarkers = new Map();
    let want = [];
    if (eng.isEnabled !== false && (S.map.getZoom() || 0) >= 15) {
      try { eng.ensureAround(pos.lat, pos.lng, S.carHeading); } catch (_) {}
      // v3.10.120 (car test: the v3.10.119 full test fell to 3-11 fps, CPU 70-99 %): the vector map moves every marker on every
      // camera step, so only the 8 nearest lights within 500 m in front of the car (all around while standing)
      const hd = S.lastKmh > 5 ? S.carHeading : null;
      want = (eng.signals || []).map((s) => ({ s, d: meters(pos, { lat: s.lat, lng: s.lon }) }))
        .filter((o) => o.d < 500 && (hd == null || Math.abs(((bearing(pos, { lat: o.s.lat, lng: o.s.lon }) - hd) % 360 + 540) % 360 - 180) < 70))
        .sort((a, b) => a.d - b.d).slice(0, 8).map((o) => o.s);
    }
    const keys = new Set(want.map((s) => s.lat.toFixed(5) + "," + s.lon.toFixed(5)));
    for (const [k, m] of S.sigMarkers) if (!keys.has(k)) { m.setMap(null); S.sigMarkers.delete(k); }
    for (const s of want) {
      const k = s.lat.toFixed(5) + "," + s.lon.toFixed(5);
      if (!S.sigMarkers.has(k)) S.sigMarkers.set(k, new S.g.core.Marker({ position: { lat: s.lat, lng: s.lon }, map: S.map, icon: signalIcon(), clickable: false, zIndex: 400, title: s.name || "შუქნიშანი" }));
    }
  }

  /** Loads the traffic-light tiles along the whole route once, so the alerts are ready before the car gets there. */
  function prefetchSignals() {
    const eng = window.trafficSignalsEngine, ll = routeLatLngs();
    if (eng && typeof eng.fetchSignalsAlongRoute === "function" && ll) { try { eng.fetchSignalsAlongRoute(ll); } catch (_) {} }
  }

  // ---------- search (Places API New) ----------
  /** v3.10.126: the Places library is loaded after the map shows (or at the first search), not before the first picture. */
  function ensurePlaces() {
    if (S.g && S.g.places) return Promise.resolve(S.g.places);
    if (!S.placesLoading) {
      S.placesLoading = loadGoogle(S.key).then(() => window.google.maps.importLibrary("places")).then((p) => { S.g.places = p; return p; })
        .catch((e) => { S.placesLoading = null; throw e; });
    }
    return S.placesLoading;
  }
  function newToken() { S.sessionToken = new S.g.places.AutocompleteSessionToken(); }

  function clearResults() {
    const box = $("gmap-results");
    if (box) { box.textContent = ""; box.classList.remove("show"); }
  }

  function renderSuggestions(list) {
    const box = $("gmap-results");
    if (!box) return;
    box.textContent = "";
    list.forEach((sug) => {
      const pp = sug.placePrediction;
      if (!pp) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "gmap-result";
      const main = document.createElement("span");
      main.className = "gmap-result-main";
      main.textContent = (pp.mainText && pp.mainText.text) || (pp.text && pp.text.text) || "";
      const sec = document.createElement("span");
      sec.className = "gmap-result-sec";
      sec.textContent = (pp.secondaryText && pp.secondaryText.text) || "";
      btn.appendChild(main);
      btn.appendChild(sec);
      btn.addEventListener("click", () => choosePrediction(pp));
      box.appendChild(btn);
    });
    box.classList.toggle("show", box.childElementCount > 0);
  }

  async function suggest(text) {
    const q = String(text || "").trim();
    if (q.length < 3) { clearResults(); return; }
    try {
      await ensurePlaces();
      if (!S.sessionToken) newToken();
      const c = S.map ? S.map.getCenter() : null;
      const center = c ? { lat: c.lat(), lng: c.lng() } : currentCenter();
      const seq = S.sugSeq = (S.sugSeq || 0) + 1;
      await permit("autocomplete");
      const res = await S.g.places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
        input: q, sessionToken: S.sessionToken, language: "ka", region: "ge", includedRegionCodes: ["ge"],
        locationBias: { center, radius: 30000 }
      });
      if (seq !== S.sugSeq) return;   // v3.10.105: an older, slower answer must not replace the newer one
      renderSuggestions((res && res.suggestions) || []);
    } catch (e) {
      if (isCap(e) || (e && e.code === "permit")) { clearResults(); if (!isCap(e)) setStatus(e.message, 6000); return; }
      setStatus("ძიება ვერ მუშაობს: ჩართულია თუ არა Places API (New) თქვენს Google პროექტში?", 6000);
      console.warn("[GMap] autocomplete:", e && e.message);
    }
  }

  // ---------- v3.10.115: home, work and recent places under the search box (one tap, no typing) ----------
  const FAV_KEY = "gmapFavs", RECENT_KEY = "gmapRecent";
  function readJson(k, d) { try { const v = JSON.parse(localStorage.getItem(k) || "null"); return v == null ? d : v; } catch (_) { return d; } }
  function writeJson(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }

  function rememberPlace(pl) {
    if (!pl || !pl.loc || !isFinite(pl.loc.lat)) return;
    const p = { name: String(pl.name || "ადგილი").slice(0, 80), address: String(pl.address || "").slice(0, 160), lat: +pl.loc.lat, lng: +pl.loc.lng };
    writeJson(RECENT_KEY, addRecent(readJson(RECENT_KEY, []), p));
    // the home / work address from the settings, searched once: its coordinates are kept, so the next time is one tap
    if (S.pendingFav) {
      const favs = readJson(FAV_KEY, {});
      favs[S.pendingFav.kind] = Object.assign({ text: S.pendingFav.text }, p);
      writeJson(FAV_KEY, favs);
      S.pendingFav = null;
    }
  }

  function goPlace(p) {
    clearResults();
    const input = $("gmap-search-input");
    if (input) { input.value = p.name; input.blur(); }
    showPlace({ name: p.name, address: p.address, loc: { lat: p.lat, lng: p.lng } });
    routeToPlace();
  }

  function goFav(kind) {
    const text = (localStorage.getItem(kind === "home" ? "saved_home" : "saved_work") || "").trim();
    const fav = readJson(FAV_KEY, {})[kind];
    if (fav && fav.text === text && isFinite(fav.lat)) { goPlace(fav); return; }
    if (!text) { setStatus((kind === "home" ? "სახლის" : "სამსახურის") + " მისამართი ჩაწერეთ პარამეტრებში (⚙️)", 5000); return; }
    S.pendingFav = { kind, text };   // the result the driver picks becomes home / work (saved by rememberPlace)
    const input = $("gmap-search-input");
    if (input) input.value = text;
    suggest(text);
  }

  function quickRow(icon, title, sub, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "gmap-result gmap-quick";
    const main = document.createElement("span");
    main.className = "gmap-result-main";
    main.textContent = icon + " " + title;
    const sec = document.createElement("span");
    sec.className = "gmap-result-sec";
    sec.textContent = sub;
    b.appendChild(main);
    b.appendChild(sec);
    b.addEventListener("mousedown", (e) => e.preventDefault());   // keep the input focused until the tap is handled
    b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
    return b;
  }

  function showQuickList() {
    const box = $("gmap-results");
    if (!box) return;
    box.textContent = "";
    const home = (localStorage.getItem("saved_home") || "").trim(), work = (localStorage.getItem("saved_work") || "").trim();
    box.appendChild(quickRow("🏠", "სახლი", home || "მისამართი ჩაწერეთ პარამეტრებში", () => goFav("home")));
    box.appendChild(quickRow("🏢", "სამსახური", work || "მისამართი ჩაწერეთ პარამეტრებში", () => goFav("work")));
    readJson(RECENT_KEY, []).forEach((r) => { if (r && isFinite(r.lat)) box.appendChild(quickRow("🕘", r.name, r.address, () => goPlace(r))); });
    box.classList.add("show");
    S.quickShown = true;
  }

  async function choosePrediction(pp) {
    try {
      await permit("details");
      const place = pp.toPlace();
      // Essentials fields only (10,000 free a month): displayName would bill the call as Pro (5,000); the name comes from the suggestion
      await place.fetchFields({ fields: ["formattedAddress", "location"] });
      S.sessionToken = null; // a session ends with the selection (billing: one session = autocomplete + one details call)
      clearResults();
      const name = (pp.mainText && pp.mainText.text) || (pp.text && pp.text.text) || "";
      const input = $("gmap-search-input");
      if (input) input.value = name;
      showPlace({ name, address: place.formattedAddress || "", loc: place.location });
    } catch (e) {
      if (isCap(e)) return;
      setStatus("ადგილის დეტალები ვერ ჩაიტვირთა", 6000);
      console.warn("[GMap] place details:", e && e.message);
    }
  }

  function clearRoute() { S.routeLines.forEach((l) => l.setMap(null)); S.routeLines = []; S.selLines = null; S.jamLines = []; }

  /** v3.10.99: the driven part of the chosen route disappears (the line starts at the car, snapped onto the route).
   *  setPath re-tessellates the whole line, so only on a new segment or every 3 s. v3.10.150: the same for the traffic
   *  colour line the car is driving through (only that one, the ones ahead are not touched). */
  function trimPassed(pos, coords, i) {
    if (!S.selLines || !coords[i + 1]) return;
    const now = Date.now();
    // v3.10.159 (audit #9): a new segment redrew the whole rest of the route at once; on a highway's dense polyline that was
    // about every fix. Now at most every 1.5 s on a new segment (3 s on the same one).
    if (now - (S.trimAt || 0) < (i === S.trimSeg ? 3000 : 1500)) return;
    S.trimSeg = i; S.trimAt = now;
    const a = coords[i], b = coords[i + 1], t = Math.max(0, Math.min(1, segT(a, b, pos)));
    const at = { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng) };
    // v3.10.150 (car photo, satellite): a jam / slow line the car is inside is cut at the car too. Before, it was hidden
    // only once the car had passed its far end, so the driven part of a long red jam stayed on the screen behind the car.
    (S.jamLines || []).forEach((j) => {
      if (j.gone) return;
      if (j.e <= i) { j.line.setMap(null); j.gone = true; }
      else if (j.s <= i) j.line.setPath([at].concat(coords.slice(i + 1, j.e + 1)));
    });
    const path = [at].concat(coords.slice(i + 1));
    S.selLines.forEach((l) => l.setPath(path));
  }
  function resetRoutes() { clearRoute(); S.routes = []; stopNavigation(); const b = $("gmap-card-routes"); if (b) b.textContent = ""; const st = $("gmap-card-start"); if (st) st.hidden = true; }

  function showPlace(p) {
    const loc = p.loc && typeof p.loc.lat === "function" ? { lat: p.loc.lat(), lng: p.loc.lng() } : p.loc;
    if (!loc) return;
    S.place = { name: p.name, address: p.address, loc };
    if (!p.tap) rememberPlace(S.place);   // v3.10.121: a stray map tap stays out of the recents
    resetRoutes();
    if (!S.placeMarker) S.placeMarker = new S.g.core.Marker({ map: S.map, zIndex: 900 });
    S.placeMarker.setPosition(loc);
    S.placeMarker.setMap(S.map);
    S.follow = false;
    $("gmap-btn-me") && $("gmap-btn-me").classList.remove("active");
    S.map.panTo(loc);
    if (S.map.getZoom() < 15) S.map.setZoom(16);
    const card = $("gmap-card");
    if (!card) return;
    $("gmap-card-title").textContent = p.name;
    $("gmap-card-addr").textContent = p.address;
    $("gmap-card-route").textContent = "";
    $("gmap-card-go").disabled = false;
    card.classList.add("show");
  }

  function closeCard() {
    const card = $("gmap-card");
    if (card) card.classList.remove("show");
    if (S.placeMarker) S.placeMarker.setMap(null);
    resetRoutes();
    S.place = null;
  }

  /** v3.10.121: a tap on the Google map opens the place card for that point ("მარშრუტი" routes there), as on our map.
   *  Not while navigating, so a stray touch never drops the active route. The area name comes from /api/reverse (OSM). */
  const LONG_PRESS_MS = 500;
  // v3.10.143: after a finger pan the map goes back to the car by itself, unless a place card, the route choice or the
  // route overview is on the screen (the driver is looking at something on purpose there). One timer, no work per frame.
  const PAN_RETURN_MS = 10000;
  function armPanReturn() { clearTimeout(S.panTimer); S.panTimer = setTimeout(panReturn, PAN_RETURN_MS); }
  function panReturn() {
    S.panTimer = null;
    if (!S.open || !S.map || S.follow || S.overview) return;
    const card = $("gmap-card");
    if (card && card.classList.contains("show")) return;
    if (S.routes.length && !S.navigating) return;
    const p = S.lastMarker || S.carPos;
    if (!p) return;
    S.follow = true; S.manualZoomAt = 0; S.lastCam = null;
    $("gmap-btn-me") && $("gmap-btn-me").classList.add("active");
    drawCar({ lat: p.lat, lng: p.lng, heading: S.carHeading || 0 });   // a parked car's glide has no new frame
    wakeCar();
  }
  function tapPlace(ll) {
    if (!ll || S.navigating || typeof ll.lat !== "function") return;
    const loc = { lat: ll.lat(), lng: ll.lng() };
    const coords = loc.lat.toFixed(5) + ", " + loc.lng.toFixed(5);
    showPlace({ name: "მონიშნული ადგილი", address: coords, loc, tap: true });
    const seq = (S.tapSeq = (S.tapSeq || 0) + 1);
    fetch("/api/reverse?lat=" + loc.lat.toFixed(4) + "&lon=" + loc.lng.toFixed(4), { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const name = j && j.name;
        if (!name || seq !== S.tapSeq || !S.place || S.place.loc !== loc) return;
        S.place.address = name + " · " + coords;
        const a = $("gmap-card-addr");
        if (a) a.textContent = S.place.address;
      })
      .catch(() => {});
  }

  // ---------- route: our OSRM line on the Google map ----------
  async function fetchRoute(from, to) {
    let lastErr = null;
    for (const server of OSRM_SERVERS) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 9000);
      try {
        const r = await fetch(osrmUrl(server, from, to), { signal: ctrl.signal });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const j = await r.json();
        const rt = j && j.routes && j.routes[0];
        if (rt && rt.geometry && Array.isArray(rt.geometry.coordinates)) {
          return { coords: rt.geometry.coordinates.map((c) => ({ lat: c[1], lng: c[0] })), durationSec: rt.duration, distanceM: rt.distance, steps: osrmSteps(rt.legs) };
        }
      } catch (e) { lastErr = e; } finally { clearTimeout(timer); }
    }
    throw lastErr || new Error("მარშრუტი ვერ მოიძებნა");
  }

  const ROUTES_FIELD_MASK = "routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.routeLabels," +
    "routes.legs.steps.navigationInstruction,routes.legs.steps.distanceMeters,routes.legs.steps.startLocation";

  /** Traffic-aware routes. The server only counts (/api/route-permit enforces the daily/monthly cap); the browser then asks Google
   *  with the referrer-restricted Maps key. Google answers this request with 503 "Deadline expired" when it comes from Render,
   *  and with 200 from a desktop or the car's browser (verified 2026-10-19), so the call cannot stay on the server. */
  /** wantTraffic (v3.10.145, v3.10.148): every route of a trip (start, reroute, the 10-min faster-route check, a reload)
   *  asks for the traffic colours on the line, under their own quiet cap (routes_traffic, 25/day, 800/month); past it, or
   *  for a later departure, the usual Pro request. reason (v3.10.151) tells the server which of these it was. */
  async function fetchGoogleRoutes(from, to, departInMin, wantTraffic, quiet, reason) {
    const fail = (code) => { const e = new Error("Routes: " + code); e.code = code; return e; };
    let traffic = false;
    if (wantTraffic && !(departInMin > 0)) {
      try { await permit("routes_traffic", true, reason); traffic = true; }
      catch (e) {   // v3.10.148: say once why the route has no colours (no voice: a quiet line at the bottom)
        if (isCap(e) && !S.trafficCapSaid) { S.trafficCapSaid = true; setStatus("საცობის ფერები მარშრუტზე: " + (/month/.test(e.code) ? "თვის" : "დღის") + " ლიმიტი ამოიწურა, ნაჩვენებია 🚦 ფენა", 7000); }
      }
    }
    if (!traffic) { try { await permit("routes", quiet, reason); } catch (e) { throw fail(e.code || "permit"); } }
    if (!S.key) throw fail("no-key");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let r;
    try {
      r = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST", signal: ctrl.signal, cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": S.key, "X-Goog-FieldMask": ROUTES_FIELD_MASK + (traffic ? ",routes.travelAdvisory.speedReadingIntervals" : "") },
        body: JSON.stringify(routesRequestBody(from, to, departInMin, traffic))
      });
    } catch (e) { throw fail(e && e.name === "AbortError" ? "timeout" : "network"); }
    finally { clearTimeout(timer); }
    if (!r.ok) {
      let code = "google" + r.status;
      try { const j = await r.json(); if (j && j.error && j.error.status) code += ":" + j.error.status; } catch (_) {}
      throw fail(code);
    }
    const routes = parseRoutesResponse(await r.json());
    if (!routes.length) { const e = new Error("Routes: no route"); e.code = "empty"; throw e; }
    if (traffic) routes.forEach((rt) => { rt.trafficLine = true; });   // v3.10.147: the colours were asked for (none = all free)
    return routes;
  }

  function fallbackNote(code) {
    if (/^cap/.test(code)) return "Google მარშრუტების ლიმიტი ამოიწურა (" + (/month/.test(code) ? "თვის" : "დღის") + "), ნაჩვენებია OSRM მარშრუტი ტრაფიკის გარეშე.";
    if (code === "no-key") return "Google-ის გასაღები არ არის (GOOGLE_MAPS_KEY), ნაჩვენებია OSRM მარშრუტი ტრაფიკის გარეშე.";
    if (code === "timeout") return "Google-მა მარშრუტი 10 წამში არ დააბრუნა, ნაჩვენებია OSRM მარშრუტი ტრაფიკის გარეშე.";
    if (code === "network") return "Google-თან კავშირი ვერ დამყარდა, ნაჩვენებია OSRM მარშრუტი ტრაფიკის გარეშე.";
    if (/^google403/.test(code)) return "Google-მა მარშრუტი უარყო: რუკის გასაღებზე (Maps Platform API Key) Routes API უნდა იყოს ჩართული. ნაჩვენებია OSRM მარშრუტი.";
    // the code at the end (e.g. google503:UNAVAILABLE) lets the driver send us the exact reason from the car
    return "Google მარშრუტი ვერ მუშაობს (" + (code || "?") + "), ნაჩვენებია OSRM მარშრუტი ტრაფიკის გარეშე.";
  }

  function drawRoutes() {
    clearRoute();
    const { Polyline } = S.g.maps;
    // alternatives first (grey, under), the chosen one last (blue). v3.10.102: thin and see-through, no white casing,
    // so Google's traffic colours on the road stay visible under / beside the route
    S.routes.forEach((rt, i) => {
      if (i === S.routeIdx || S.navigating) return;
      const l = new Polyline({ path: rt.coords, map: S.map, strokeColor: "#8a8f98", strokeOpacity: 0.6, strokeWeight: 4, zIndex: 5, clickable: true });
      l.addListener("click", () => selectRoute(i));
      S.routeLines.push(l);
    });
    const sel = S.routes[S.routeIdx];
    // v3.10.147 (car photo): with its own traffic colours or while driving the route is a solid line with a casing (white
    // on satellite), so it stands out from the streets around; the see-through thin line stays for the preview without colours
    S.selLines = sel.trafficLine || S.navigating ? [
      new Polyline({ path: sel.coords, map: S.map, strokeColor: S.look === "sat" ? "#ffffff" : "#0f172a", strokeOpacity: S.look === "sat" ? 0.9 : 0.55, strokeWeight: 10, zIndex: 10, clickable: false }),
      new Polyline({ path: sel.coords, map: S.map, strokeColor: "#3e6ae1", strokeOpacity: 0.95, strokeWeight: 6, zIndex: 11, clickable: false }),
    ] : [
      new Polyline({ path: sel.coords, map: S.map, strokeColor: "#3e6ae1", strokeOpacity: 0.7, strokeWeight: 4, zIndex: 11 }),
    ];
    S.routeLines.push(...S.selLines);
    // v3.10.145: traffic only on the chosen route (Yandex-style), instead of the whole-map traffic layer that costs the MCU2
    // 30-50 % fps: a few short lines drawn once, each hidden once the car has passed it
    S.jamLines = (sel.speeds || []).map((x) => {
      const line = new Polyline({ path: sel.coords.slice(x.s, x.e + 1), map: S.map, strokeColor: x.speed === "TRAFFIC_JAM" ? "#d93025" : "#f29900", strokeOpacity: 0.9, strokeWeight: x.speed === "TRAFFIC_JAM" ? 9 : 6, zIndex: 12, clickable: false });
      S.routeLines.push(line);
      return { line, s: x.s, e: x.e };
    });
    S.trimSeg = -1;
    applyTraffic();
    if (S.navigating && S.carPos) { const nr = nearestOnPolyline(S.carPos, sel.coords); if (nr.i >= 0 && nr.d <= OFF_ROUTE_M) trimPassed(S.carPos, sel.coords, nr.i); }
  }

  function renderRouteOptions() {
    const box = $("gmap-card-routes");
    if (!box) return;
    box.textContent = "";
    S.routes.forEach((rt, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "gmap-route-opt" + (i === S.routeIdx ? " active" : "");
      const t = document.createElement("span");
      t.className = "gmap-route-time";
      t.textContent = summarizeRoute(rt.durationSec, rt.distanceM);
      b.appendChild(t);
      const n = document.createElement("span");
      n.className = "gmap-route-note";
      n.textContent = rt.source === "osrm" ? "საცობების გარეშე" : (rt.delaySec >= 120 ? "საცობი +" + Math.round(rt.delaySec / 60) + " წთ" : "თავისუფალია");
      b.appendChild(n);
      b.addEventListener("click", () => selectRoute(i));
      box.appendChild(b);
    });
  }

  function selectRoute(i) {
    if (!S.routes[i]) return;
    S.routeIdx = i; S.stepIdx = 0; S.segIdx = 0; if (S.pace) S.pace.reset();
    drawRoutes(); renderRouteOptions(); updateNavBanner();
  }

  function updateEta() {
    const el = $("gmap-eta");
    if (!el) return;
    const rt = S.routes[S.routeIdx];
    if (!S.navigating || !rt || !rt.coords || rt.coords.length < 2) { el.classList.remove("show"); return; }
    if (!rt.cum) rt.cum = routeCum(rt.coords);
    const remain = S.carPos ? remainingOnRoute(rt.coords, rt.cum, S.carPos, S.segIdx) : rt.cum[rt.cum.length - 1];
    const e = etaInfo(remain, rt.cum[rt.cum.length - 1], rt.durationSec || 0, Date.now(), S.pace ? S.pace.pace() : 1);
    $("gmap-eta-time").textContent = e.arrive;
    $("gmap-eta-rest").textContent = e.dur + " · " + e.dist;
    S.leftM = remain;
    showSoc();
    el.classList.add("show");
  }

  /** v3.10.160 (104): % of the battery per km for the chosen car (its learned factor included), or null without the battery engine. */
  function socPerKm() {
    const be = typeof window !== "undefined" ? window.batteryEngine : null;
    if (!be || typeof be.getModelConfig !== "function" || !isFinite(be.currentSoC)) return null;
    const cfg = be.getModelConfig(), usable = cfg.usableKwh || cfg.batteryKwh;
    const cal = typeof window.consumptionCalibration === "function" ? (Number(window.consumptionCalibration()) || 1) : 1;
    return usable > 0 ? cfg.consumptionPer100Km / 100 * cal / usable * 100 : null;
  }

  /** v3.10.160 (104): the arrival % on the Google map (the estimate lived only on our map's route card). plan = { soc, arrive }:
   *  set at the start from the whole route, a reroute adds the extra km (old km left -> new route), a % typed by the driver
   *  moves it by the same amount. Flat road and the car's own factor only: an estimate, shown as "~". */
  function socPlanStart(soc, rate, routeKm) { return isFinite(soc) && rate > 0 && isFinite(routeKm) ? { soc, arrive: soc - rate * routeKm } : null; }
  function socPlanReroute(plan, rate, oldLeftKm, newKm) {
    if (!plan || !(rate > 0) || !isFinite(oldLeftKm) || !isFinite(newKm)) return plan;
    return { soc: plan.soc, arrive: plan.arrive - rate * (newKm - oldLeftKm) };
  }
  function socPlanSoc(plan, soc) { return plan && isFinite(soc) && soc !== plan.soc ? { soc, arrive: plan.arrive + soc - plan.soc } : plan; }
  function showSoc() {
    const el = $("gmap-eta-soc");
    if (!el) return;
    const be = typeof window !== "undefined" ? window.batteryEngine : null;
    if (be) S.socPlan = socPlanSoc(S.socPlan, be.currentSoC);
    if (!S.socPlan || /[?&]gsoc=0(&|$)/.test(location.search)) { if (el.textContent) el.textContent = ""; return; }
    const a = Math.round(S.socPlan.arrive), txt = "🔋 ~" + a + "%";
    if (el.textContent !== txt) {
      el.textContent = txt;
      const BE = window.BatteryEngine, st = BE && BE.statusOf ? BE.statusOf(a) : "ok";
      el.classList.toggle("low", st === "low"); el.classList.toggle("critical", st === "critical");
    }
  }

  function updateNavBanner() {
    const nav = $("gmap-nav");
    if (!nav) return;
    updateEta();
    const rt = S.routes[S.routeIdx];
    if (!S.navigating || !rt || !rt.steps.length) { nav.classList.remove("show"); return; }
    const onRoute = S.carPos && S.carAlong != null;
    if (onRoute) {
      if (!rt.cum) rt.cum = routeCum(rt.coords);
      if (!rt.stepAlong) rt.stepAlong = stepAlongs(rt.coords, rt.cum, rt.steps);
    }
    if (S.carPos) {
      const k = onRoute ? nextStepAlong(rt.stepAlong, S.carAlong, S.stepIdx) : -1;
      S.stepIdx = k >= 0 ? k : nextStepIndex(rt.steps, S.carPos, S.stepIdx);
    }
    const st = rt.steps[S.stepIdx];
    let d = S.carPos ? meters(S.carPos, st.loc) : st.distanceM;
    if (onRoute) d = distToStep(d, rt.stepAlong[S.stepIdx], S.carAlong);
    // v3.10.157 (60, 61): stepped distance; "turn now" (150 m, 300 m above 70 km/h) makes the banner brighter
    const NE = typeof window !== "undefined" && window.NavExtras;
    $("gmap-nav-dist").textContent = NE && NE.stepDist ? NE.stepDist(d) : fmtDist(d);
    $("gmap-nav-text").textContent = st.text;
    {
      const lim = NE && NE.turnNowM ? NE.turnNowM(S.lastKmh || 0) : 150;
      const now = d <= lim && !!st.maneuver && !/straight|depart|continue/i.test(st.maneuver);
      if (nav.classList.contains("turn-now") !== now) nav.classList.toggle("turn-now", now);
    }
    const icon = $("gmap-nav-icon");
    if (icon && icon.getAttribute("data-m") !== st.maneuver) {
      icon.setAttribute("data-m", st.maneuver);
      const mi = maneuverIcon(st.maneuver);
      icon.classList.toggle("show", !!mi);
      if (mi) { $("gmap-nav-icon-path").setAttribute("d", mi.d); $("gmap-nav-icon-g").setAttribute("transform", mi.left ? "translate(24,0) scale(-1,1)" : ""); }
    }
    // v3.10.115: "then …" when the maneuver after this one comes within 150 m of it
    const nx = rt.steps[S.stepIdx + 1];
    let thenTxt = "";
    if (nx) {
      const gap = rt.stepAlong && rt.stepAlong[S.stepIdx + 1] != null && rt.stepAlong[S.stepIdx] != null ? rt.stepAlong[S.stepIdx + 1] - rt.stepAlong[S.stepIdx] : meters(st.loc, nx.loc);
      if (thenIsClose(gap)) thenTxt = thenPhrase(nx.maneuver);
    }
    let th = $("gmap-nav-then");
    if (!th) { th = document.createElement("div"); th.id = "gmap-nav-then"; th.className = "gmap-nav-then"; nav.insertBefore(th, $("gmap-nav-signal") || null); }
    th.textContent = thenTxt ? "შემდეგ: " + thenTxt : "";
    th.classList.toggle("show", !!thenTxt);
    if (S.voice) { const t = S.voice.update(S.stepIdx, st, d, window.currentSpeedKmhForLock || 0); if (t) speak(thenTxt ? t + ", შემდეგ " + thenTxt : t); }
    nav.classList.add("show");
  }

  /** v3.10.140 (Tesla manual): the whole route on the screen. kind "park": navigation started while standing, the map
   *  goes to the car by itself once it drives off (syncCar); kind "tap": the compass during navigation, until the next tap. */
  function enterOverview(kind) {
    const r = S.routes[S.routeIdx];
    if (!S.map || !r || !r.coords || !r.coords.length) return;
    S.overview = kind;
    S.follow = false;
    $("gmap-btn-me") && $("gmap-btn-me").classList.remove("active");
    $("gmap-compass") && $("gmap-compass").classList.add("overview");
    if (S.vector && S.map.setHeading) S.map.setHeading(0);
    if (S.vector && S.map.setTilt) S.map.setTilt(0);
    updateCompass(0);
    const b = new S.g.core.LatLngBounds();
    r.coords.forEach((c) => b.extend(c));
    if (S.carPos) b.extend(S.carPos);
    S.map.fitBounds(b, { top: 110, right: 90, bottom: 70, left: 40 });
    const m = S.map, l = m.addListener("idle", () => { l.remove(); if (S.overview && m.getZoom() > 17) m.setZoom(17); });   // a short route: not closer than driving
  }
  function exitOverview() {
    if (!S.overview) return;
    S.overview = null;
    $("gmap-compass") && $("gmap-compass").classList.remove("overview");
    if (!S.map) return;
    if (S.vector && lookTilt() && S.map.setTilt) S.map.setTilt(lookTilt());
    S.follow = true; S.manualZoomAt = 0; S.lastCam = null;
    $("gmap-btn-me") && $("gmap-btn-me").classList.add("active");
    S.map.setZoom(17);
    const p = S.lastMarker || S.carPos;   // a parked car's glide has no new frame: put the camera on the car now
    if (p) drawCar({ lat: p.lat, lng: p.lng, heading: S.carHeading || 0 });
    wakeCar();
  }

  // ---- v3.10.146: a faster route while driving (every 10 min, trips with 12+ min left, at most 6 checks = 6 Routes calls) ----
  async function checkBetterRoute() {
    const rt = S.routes[S.routeIdx];
    if (!S.open || !S.navigating || S.rerouting || S.betterBusy || S.betterOffer || !S.place || !S.carPos || !rt || rt.source === "osrm" || S.carAlong == null) return;
    if (Date.now() - (S.betterAt || 0) < 600000 || (S.betterChecks || 0) >= 6) return;
    if (!rt.cum) rt.cum = routeCum(rt.coords);
    const total = rt.cum[rt.cum.length - 1], remainM = total - S.carAlong;
    const restSec = liveRemainSec((rt.durationSec || 0) * remainM / total, S.pace ? S.pace.pace() : 1);
    if (restSec < 720 || remainM < 3000) return;
    S.betterBusy = true; S.betterAt = Date.now(); S.betterChecks = (S.betterChecks || 0) + 1;
    try {
      const routes = await fetchGoogleRoutes(S.carPos, S.place.loc, 0, true, true, "check");   // v3.10.148: with colours, to refresh them
      if (!S.navigating || S.routes[S.routeIdx] !== rt || S.rerouting) return;
      const pick = pickBetter(routes, rt.coords.slice(Math.max(0, S.segIdx)), restSec);
      if (pick.same != null && remainM > 0) {   // the same roads, fresh traffic: the arrival time follows Google again
        rt.durationSec = pick.same * total / remainM;
        if (S.pace) S.pace.reset();
        if (pick.sameRoute && pick.sameRoute.trafficLine) { rt.speeds = remapSpeeds(pick.sameRoute, rt.coords, S.segIdx); rt.trafficLine = true; drawRoutes(); }
        updateEta();
      }
      if (pick.better) showBetter(pick.better);
    } catch (e) {
      if (e && /^cap/.test(e.code || "")) S.betterChecks = 99;   // the Routes cap: no more checks on this trip
    } finally { S.betterBusy = false; }
  }

  function showBetter(b) {
    const min = Math.round(b.gainSec / 60);
    S.betterOffer = b;
    if (S.betterLine) S.betterLine.setMap(null);
    S.betterLine = new S.g.maps.Polyline({ path: b.route.coords, map: S.map, strokeColor: "#e879f9", strokeOpacity: 0.9, strokeWeight: 6, zIndex: 10, clickable: false });   // v3.10.157 (57): magenta, not green (green / orange look alike to colour-blind eyes)
    let el = $("gmap-better");
    if (!el) {
      el = document.createElement("button");
      el.id = "gmap-better"; el.type = "button"; el.className = "gmap-better";
      const stop = (e) => e.stopPropagation();
      ["touchstart", "mousedown", "pointerdown"].forEach((t) => el.addEventListener(t, stop));
      el.addEventListener("click", (e) => { e.stopPropagation(); takeBetter(); });
      ($("gmap-layer") || document.body).appendChild(el);
    }
    el.textContent = "⚡ " + min + " წთ-ით სწრაფი გზა · გადასვლა";
    el.classList.add("show");
    speak("ნაპოვნია " + min + " წუთით სწრაფი გზა");
    clearTimeout(S.betterTimer);
    S.betterTimer = setTimeout(hideBetter, 20000);   // not taken: stay on the current route
  }

  function hideBetter() {
    clearTimeout(S.betterTimer);
    S.betterOffer = null;
    if (S.betterLine) { S.betterLine.setMap(null); S.betterLine = null; }
    const el = typeof document !== "undefined" && $("gmap-better");
    if (el) el.classList.remove("show");
  }

  function takeBetter() {
    const b = S.betterOffer;
    hideBetter();
    if (!b || !S.navigating) return;
    S.routes = [b.route]; S.routeIdx = 0; S.stepIdx = 0; S.segIdx = 0; S.carAlong = null;
    if (S.pace) S.pace.reset();
    if (S.offRouteTracker) S.offRouteTracker.reset();
    S.betterAt = Date.now();
    drawRoutes();
    if (S.voice) S.voice.reset();
    prefetchSignals();
    updateNavBanner();
    speak("გადავედით სწრაფ გზაზე");
    setStatus("გადავედით სწრაფ გზაზე", 3000);
  }

  /** v3.10.155: navigation events for drive-extras.js (learned roads, the ETA link): nav:start / reroute / eta / arrive / stop. */
  function emitNav(type, detail) {
    try { if (typeof window !== "undefined" && window.dispatchEvent && typeof CustomEvent === "function") window.dispatchEvent(new CustomEvent("nav:" + type, { detail: Object.assign({ src: "google" }, detail || {}) })); } catch (_) {}
  }

  /** opts.resumed (v3.10.160, 96): carried on after a page reload (shift into R): no start voice, no weather line, no
   *  zoom-out to the whole route; the driver is already on the way. */
  function startNavigation(opts) {
    if (!S.routes.length) return;
    const resumed = !!(opts && opts.resumed);
    S.navigating = true; S.follow = true; S.stepIdx = 0; S.segIdx = 0; S.carAlong = null; S.leftM = null;
    // v3.10.104: remembered, so a page reload (the car browser reloads on shifting into R) carries on with the same destination
    saveNav();
    drawRoutes();   // v3.10.105: without the grey alternatives (a tap on one would switch the route while driving)
    S.offRouteTracker = createOffRouteTracker({ thresholdM: OFF_ROUTE_M, ticks: 4, cooldownMs: 20000, maxReroutes: 12 });
    S.pace = createPaceTracker();
    S.betterAt = Date.now(); S.betterChecks = 0; hideBetter();
    S.voice = createVoiceCues();
    { const rate = socPerKm(), be = window.batteryEngine, rt = S.routes[S.routeIdx]; S.socPlan = rate && be && rt ? socPlanStart(be.currentSoC, rate, (rt.distanceM || 0) / 1000) : null; }   // v3.10.160 (104)
    prefetchSignals();
    window.__gmapNavigating = true;   // routing.js stays quiet: one voice at a time
    const first = S.routes[S.routeIdx] && S.routes[S.routeIdx].steps[0];
    if (!resumed) speak("მარშრუტი დაწყებულია." + (first && first.text ? " " + first.text : ""));
    // v3.10.116: bad weather on the way, said once at the start (a safety prompt: "ყურადღება" = priority 1)
    if (!resumed && S.routeWeather && S.routeWeather.length) speak("ყურადღება, გზაზე " + S.routeWeather[0].replace(/^\S+\s/, "").replace(/\(≈ [^)]*\)/, "").trim());
    const layer = $("gmap-layer");
    if (layer) layer.classList.add("navigating");
    document.body.classList.add("gmap-navigating");
    $("gmap-btn-me") && $("gmap-btn-me").classList.add("active");
    $("gmap-card").classList.remove("show");
    S.map.setZoom(17);
    wakeCar();
    updateNavBanner();
    if (!resumed && (S.lastKmh || 0) < 5) enterOverview("park");   // v3.10.140: standing, the whole route until the car drives off
    const rt0 = S.routes[S.routeIdx];
    emitNav("start", { dest: S.place && S.place.loc ? { lat: S.place.loc.lat, lng: S.place.loc.lng, name: S.place.name } : null, durSec: rt0 ? rt0.durationSec : null, distM: rt0 ? rt0.distanceM : null, from: S.carPos || null, resumed });
  }

  /** Saves the running navigation; called on start and every 30 s while driving (the 10 min freshness above). */
  function saveNav() {
    S.navSavedAt = Date.now();
    try { if (S.place && S.place.loc) localStorage.setItem(NAV_KEY, JSON.stringify({ name: S.place.name, address: S.place.address, lat: S.place.loc.lat, lng: S.place.loc.lng, t: S.navSavedAt })); } catch (_) {}
  }

  function stopNavigation() {
    const was = S.navigating;
    if (was) emitNav("stop");
    if (S.overview) exitOverview();   // v3.10.142: back to the 3D tilt and to following the car (the overview had both off)
    if (was) { try { localStorage.removeItem(NAV_KEY); } catch (_) {} }
    S.navigating = false;
    S.carAlong = null; S.socPlan = null; S.leftM = null;
    if (was && S.map && S.routes.length) drawRoutes();   // the alternatives come back with the route card
    S.offRouteTracker = null;
    S.pace = null;
    if (S.map) applyTraffic();   // v3.10.147: the whole-map traffic comes back if the driver had it on
    hideBetter();
    S.voice = null;
    if (typeof window !== "undefined") window.__gmapNavigating = false;
    const layer = $("gmap-layer");
    if (layer) layer.classList.remove("navigating");
    if (typeof document !== "undefined") document.body.classList.remove("gmap-navigating");
    const nav = $("gmap-nav");
    if (nav) nav.classList.remove("show");
    const eta = $("gmap-eta");
    if (eta) eta.classList.remove("show");
  }

  async function reroute() {
    if (!S.place || S.rerouting) return;
    S.rerouting = true;
    setStatus("მარშრუტი გადაითვალა...");
    const from = S.carPos || currentCenter();
    try {
      let routes, note = "";
      try {
        routes = await fetchGoogleRoutes(from, S.place.loc, 0, true, false, "reroute");   // v3.10.148: a reroute keeps the colours (own cap)
      } catch (ge) {
        console.warn("[GMap] Reroute Routes API:", ge && ge.message);
        const o = await fetchRoute(from, S.place.loc);
        routes = [{ coords: o.coords, durationSec: o.durationSec, staticSec: o.durationSec, delaySec: 0, distanceM: o.distanceM, steps: o.steps || [], source: "osrm" }];
        note = fallbackNote((ge && ge.code) || "");
      }
      // v3.10.160 (104): the arrival % carries on from the old plan, plus the new route's extra km
      if (S.socPlan && isFinite(S.leftM) && routes[0]) S.socPlan = socPlanReroute(S.socPlan, socPerKm(), S.leftM / 1000, (routes[0].distanceM || 0) / 1000);
      S.routes = routes;
      S.routeIdx = 0;
      S.stepIdx = 0;
      S.segIdx = 0;
      emitNav("reroute", { from, durSec: routes[0] && routes[0].durationSec });
      if (S.pace) S.pace.reset();   // a new plan (new traffic ETA): the pace is measured against it from now
      S.betterAt = Date.now(); hideBetter();
      drawRoutes();
      renderRouteOptions();
      updateNavBanner();
      if (S.voice) S.voice.reset();
      prefetchSignals();
      speak("მარშრუტი გადაითვალა");
      setStatus(note || "მარშრუტი გადაითვალა", note ? 6000 : 3000);
    } catch (e) {
      console.warn("[GMap] reroute failed:", e && e.message);
      setStatus("მარშრუტი ვერ გადაითვალა, ვცდი ისევ, როცა გზიდან გადახვევთ", 5000);   // v3.10.105: was stuck on "გადაითვალა..."
    } finally {
      S.rerouting = false;
    }
  }

  /** v3.10.104: after a page reload, the saved navigation goes on: the car's position (up to 10 s for the GPS), a fresh Google
   *  route to the same place, navigation started. One Routes call per reload. */
  async function resumeSavedNav() {
    let saved = null;
    try { saved = parseSavedNav(localStorage.getItem(NAV_KEY), Date.now()); } catch (_) {}
    if (!saved || S.navigating) return;
    for (let k = 0; k < 20 && !S.carPos && S.open; k++) await new Promise((r) => setTimeout(r, 500));
    if (!S.open || S.navigating) return;
    if (S.carPos && meters(S.carPos, saved) < NAV_NEAR_M) { try { localStorage.removeItem(NAV_KEY); } catch (_) {} return; }   // already there
    showPlace({ name: saved.name, address: saved.address, loc: { lat: saved.lat, lng: saved.lng } });
    await routeToPlace(undefined, "reload");
    if (!S.open || !S.place || !S.routes.length || S.navigating) return;
    startNavigation({ resumed: true });
    setStatus("ნავიგაცია გაგრძელდა: " + saved.name, 4000);
  }

  /** v3.10.116: weather along the chosen route (Open-Meteo, free, one request for all points; place names from our
   *  /api/reverse for the bad spots only). The line shows on the route card; at the start it is said once. */
  async function checkRouteWeather(rt) {
    const box = $("gmap-card-weather");
    S.routeWeather = null;
    if (box) { box.textContent = ""; box.classList.remove("show"); }
    if (!rt || !rt.coords) return;
    if (!rt.cum) rt.cum = routeCum(rt.coords);
    const pts = routeWeatherPoints(rt.coords, rt.cum, rt.durationSec || 0);
    if (!pts.length) return;
    const token = S.weatherToken = (S.weatherToken || 0) + 1;
    try {
      const hours = Math.min(48, Math.ceil((rt.durationSec || 0) / 3600) + 2);
      const url = "https://api.open-meteo.com/v1/forecast?latitude=" + pts.map((p) => p.lat.toFixed(3)).join(",") + "&longitude=" + pts.map((p) => p.lng.toFixed(3)).join(",") +
        "&hourly=temperature_2m,weather_code,precipitation&forecast_hours=" + hours + "&timeformat=unixtime&timezone=auto";
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) return;
      let j = await r.json();
      if (!Array.isArray(j)) j = [j];
      const now = Date.now(), found = [];
      pts.forEach((p, i) => {
        const h = j[i] && j[i].hourly;
        if (!h || !h.time) return;
        const at = now + p.etaSec * 1000;
        let best = 0;
        h.time.forEach((t, k) => { if (Math.abs(t * 1000 - at) < Math.abs(h.time[best] * 1000 - at)) best = k; });
        const hz = weatherHazard(h.weather_code[best], h.temperature_2m[best], h.precipitation[best]);
        if (hz) found.push({ hz, p, temp: h.temperature_2m[best], at });
      });
      if (token !== S.weatherToken || !found.length) return;
      found.sort((a, b) => b.hz.sev - a.hz.sev || a.p.alongM - b.p.alongM);
      const shown = found.slice(0, 2);
      const lines = [];
      for (const f of shown) {
        let name = "";
        try { const rr = await fetch("/api/reverse?lat=" + f.p.lat.toFixed(4) + "&lon=" + f.p.lng.toFixed(4), { credentials: "same-origin" }); if (rr.ok) name = ((await rr.json()) || {}).name || ""; } catch (_) {}
        lines.push(hazardText(f.hz, name, f.temp, f.p.alongM, f.at));
      }
      if (token !== S.weatherToken) return;
      S.routeWeather = lines;
      if (box) { box.textContent = lines.join("\n"); box.classList.add("show"); }
    } catch (e) { console.warn("[GMap] route weather:", e && e.message); }
  }

  /** v3.10.117: a trip planned on the phone. Checked when the Google map opens and every 10 min: within 90 min of its time the
   *  place card opens with the traffic forecast for the departure, and the plan is cleared on the server (used once). */
  async function checkPlannedTrip() {
    const code = window.__remoteCode;
    if (!code || !S.open || S.navigating) return;
    let p = null;
    try { const r = await fetch("/api/session/plan?code=" + encodeURIComponent(code), { cache: "no-store", credentials: "same-origin" }); if (r.ok) p = ((await r.json()) || {}).plan; } catch (_) { return; }
    if (!p || !isFinite(p.lat)) return;
    const st = planState(p.departAt, Date.now());
    if (st === "later") {
      if (S.planNoticed !== p.t) { S.planNoticed = p.t; setStatus("📅 დაგეგმილია: " + p.name + ", " + whenText(p.departAt), 7000); }
      return;
    }
    if (st !== "now" || S.place || S.planShown === p.t) return;
    S.planShown = p.t;
    showPlace({ name: p.name, address: p.fullName || "", loc: { lat: p.lat, lng: p.lng } });
    await routeToPlace(Math.max(0, Math.round((p.departAt - Date.now()) / 60000)), "plan");
    setStatus("📅 დაგეგმილი მგზავრობა: " + p.name + ", " + whenText(p.departAt), 9000);
    speak("დაგეგმილი მგზავრობა: " + p.name);
    fetch("/api/session/plan?code=" + encodeURIComponent(code), { method: "DELETE", credentials: "same-origin" }).catch(() => {});
  }

  async function routeToPlace(departOverride, reason) {   // reason (v3.10.151): "reload" / "plan"; a tap or a search = "start"
    if (!S.place) return;
    const btn = $("gmap-card-go"), info = $("gmap-card-route");
    btn.disabled = true;
    info.textContent = "ითვლება...";
    const from = S.carPos || currentCenter();
    const sel = $("gmap-depart");
    const depart = typeof departOverride === "number" ? departOverride : (sel ? parseInt(sel.value, 10) || 0 : 0);   // v3.10.117: a planned trip
    try {
      let routes, note = "";
      try {
        routes = await fetchGoogleRoutes(from, S.place.loc, depart, true, false, typeof reason === "string" ? reason : "start");
      } catch (ge) {
        console.warn("[GMap] Routes API:", ge && ge.message);
        const o = await fetchRoute(from, S.place.loc);
        routes = [{ coords: o.coords, durationSec: o.durationSec, staticSec: o.durationSec, delaySec: 0, distanceM: o.distanceM, steps: o.steps || [], source: "osrm" }];
        note = fallbackNote((ge && ge.code) || "");
      }
      S.routes = routes; S.routeIdx = 0; S.stepIdx = 0;
      drawRoutes(); renderRouteOptions();
      const bounds = new S.g.core.LatLngBounds();
      routes[0].coords.forEach((c) => bounds.extend(c));
      S.follow = false;
      S.map.fitBounds(bounds, 90);
      info.textContent = note || (depart > 0 ? "პროგნოზი გასვლისთვის +" + depart + " წთ-ში" : "");
      $("gmap-card-start").hidden = false;
      checkRouteWeather(routes[0]);   // v3.10.116, does not hold the card up   // v3.10.104: the OSRM fallback (no turn list) can be driven too: line, ETA, rerouting
    } catch (e) {
      info.textContent = "მარშრუტი ვერ დაითვალა: " + (e && e.message);
    } finally { btn.disabled = false; }
  }

  // ---------- category chips (nearby search) ----------
  function clearCategory() {
    S.catMarkers.forEach((m) => m.setMap(null));
    S.catMarkers = [];
    S.activeCat = null;
    document.querySelectorAll("#gmap-layer [data-cat]").forEach((b) => b.classList.remove("active"));
  }

  /** ⚡ chip (v3.10.51): our own charger database (570 stations with tariffs, free) instead of Google Nearby Search
   *  (Pro, 5,000 free a month). Our data on the Google map is allowed. */
  function toggleCategory(cat, chipEl) {
    if (S.activeCat === cat.id) { clearCategory(); return; }
    clearCategory();
    S.activeCat = cat.id;
    chipEl.classList.add("active");
    const c = S.map.getCenter();
    const list = nearestChargers((window.chargersEngine && window.chargersEngine.chargers) || [], { lat: c.lat(), lng: c.lng() }, 30, 8000);
    list.forEach((st) => {
      const m = new S.g.core.Marker({ position: { lat: st.lat, lng: st.lon }, map: S.map, title: st.name || "EV დამტენი", label: { text: "⚡", fontSize: "16px" }, zIndex: 500 });
      m.addListener("click", () => showPlace({ name: st.name || "EV დამტენი", address: [st.operator, st.power, st.price].filter(Boolean).join(" · "), loc: { lat: st.lat, lng: st.lon } }));
      S.catMarkers.push(m);
    });
    if (!list.length) say("8 კმ-ის რადიუსში დამტენი ვერ მოიძებნა");
  }

  // ---------- shortcuts from the main map (v3.10.50; data only flows main map -> Google mode, never back) ----------
  /** Opens Google mode with the driver's text already searched (Places autocomplete, counted like typed text). */
  async function openWithQuery(text) {
    const q = String(text || "").trim();
    await open();
    if (!S.open || !S.map) return false;
    const input = $("gmap-search-input");
    if (input) input.value = q;
    if (q.length >= 3) await suggest(q);
    return true;
  }

  /** Takes our own (OSM) destination into Google mode and computes the traffic-aware routes there. */
  async function openWithDestination(dest) {
    if (!dest || !isFinite(dest.lat) || !isFinite(dest.lng)) return false;
    await open();
    if (!S.open || !S.map) return false;
    showPlace({ name: dest.name || "დანიშნულების ადგილი", address: dest.address || "", loc: { lat: dest.lat, lng: dest.lng } });
    await routeToPlace();
    return true;
  }

  /** A place from our own data (charger list, phone) shown on the Google map with its card; Google mode must be open. */
  function focusPlace(p) {
    if (!S.open || !S.map || !p || !isFinite(p.lat) || !isFinite(p.lng)) return false;
    showPlace({ name: p.name || "ადგილი", address: p.address || "", loc: { lat: +p.lat, lng: +p.lng } });
    return true;
  }

  // ---------- open / close ----------
  /** v3.10.55: while Google mode is open its search box sits in our top bar (weather, battery, clock stay visible). */
  function dockSearch(intoTopBar) {
    const top = document.querySelector(".gmap-top"), bar = document.querySelector(".top-bar"), layer = $("gmap-layer");
    if (!top || !bar || !layer) return;
    if (intoTopBar) {
      const slot = bar.querySelector(".search-container");
      if (top.parentNode !== bar) bar.insertBefore(top, slot ? slot.nextSibling : null);
    } else if (top.parentNode !== layer) {
      layer.insertBefore(top, $("gmap-status"));
    }
  }

  async function open() {
    if (!S.enabled || S.open) return;
    const layer = $("gmap-layer");
    if (!layer) return;
    S.open = true;
    layer.classList.add("show");
    document.body.classList.add("gmap-open");
    // v3.10.132 (Samvel: "it loads slowly at first"): until Google draws its first picture a cover stays on the screen (no dark
    // empty layer with "loading..."); v3.10.133: the cover is the Tesla logo (#gmap-splash), then the Google map shows
    if (!S.map) document.body.classList.add("gmap-loading");
    dockSearch(true);
    if (window.__setMainMapPaused) window.__setMainMapPaused(true);   // one map rendering at a time on the MCU2
    setStatus("Google რუკა იტვირთება...");
    try {
      // v3.10.126: the map-load permit is asked while the Maps script loads (was one after the other); init() may have started both
      const pm = S.map ? null : (S.earlyPermit || permit("mapload"));
      S.earlyPermit = null;
      await Promise.all([loadGoogle(S.key), pm]);
      if (!S.open) return;
      if (!S.map) { createMap(); revealWhenDrawn(S.map); }
      setTimeout(() => { ensurePlaces().catch(() => {}); }, 4000);   // search ready a few seconds after the first picture
      setStatus("");
      S.follow = true;
      $("gmap-btn-me") && $("gmap-btn-me").classList.add("active");
      syncCar();
      updatePanelButtons();
      startDebugMeter();
      // v3.10.160 (85, 89): app.js hands every new fix over at once (__onCarFix); the poll is only a 1 s fallback (was 250 ms)
      window.__onCarFix = () => { if (S.open && !S.fixQueued) { S.fixQueued = true; setTimeout(() => { S.fixQueued = false; syncCar(); }, 0); } };
      S.timers.push(setInterval(syncCar, 1000));
      resumeSavedNav();
      setTimeout(checkPlannedTrip, 4000);   // v3.10.117: after a possible resumed navigation
      S.timers.push(setInterval(checkPlannedTrip, 600000));
      S.timers.push(setInterval(checkBetterRoute, 60000));   // v3.10.146: does its own 10 min spacing
      setSideOpen(true);
      S.timers.push(setInterval(sideTick, 1000));
    } catch (e) {
      // v3.10.77: no Google map (no network, the free-tier cap, a key problem): back to our map instead of an empty layer
      const msg = (e && e.message) || "Google რუკა მიუწვდომელია";
      setStatus("");
      close();
      say(isCap(e) ? "ჩვენს რუკაზე ხართ (Google-ის ლიმიტი)" : "Google რუკა ვერ ჩაიტვირთა: " + msg + " · ჩვენს რუკაზე ხართ");
    }
  }

  // ---- v3.10.77: the Google map is the main map (Samvel). It opens by itself when the app starts, unless the driver chose
  // our map in the settings (localStorage tesla_nav_main_map = "ours") or the address has ?map=ours / ?map=lite. ----
  const MAIN_MAP_KEY = "tesla_nav_main_map";
  // v3.10.93: once, forget the start map chosen before, so the app opens on Google 3D (Samvel wants only the Google 3D map;
  // our map stays as the automatic fallback when Google cannot load). The v87 flag is set too, so that reset never runs again.
  try { if (typeof localStorage !== "undefined" && !localStorage.getItem("tesla_nav_main_map_v93")) { localStorage.removeItem(MAIN_MAP_KEY); localStorage.setItem("tesla_nav_main_map_v93", "1"); localStorage.setItem("tesla_nav_main_map_v87", "1"); } } catch (_) {}
  function mainMapIsGoogle(search) {
    const q = String(search || "");
    if (/[?&]map=(ours|lite|raster|vector)\b/.test(q)) return false;
    if (/[?&]gmap3d=1/.test(q)) return true;
    return currentMainMap() !== "ours";
  }
  function autoOpen() {
    // v3.10.80: Google 3D unless "google" (classic) was chosen; wait until our map exists (open() pauses it) so the two never
    // render at once; give up quietly after ~15 s
    S.vector = true;   // v3.10.129 (Samvel): the classic (raster) Google map is gone; every Google look is the vector map
    // v3.10.128: the look of the vector map; ?glook=sat|dark|3d (test) wins, the full test (?gmap3d=1) is 3D unless ?glook says otherwise
    const gl = /[?&]glook=(sat|dark|3d)(&|$)/.exec(location.search);
    S.look = gl ? gl[1] : (/[?&]gmap3d=1/.test(location.search) ? "3d" : lookOf(currentMainMap()));
    let tries = 0;
    const t = setInterval(() => {
      if (S.open || ++tries > 100) { clearInterval(t); if (!S.open) { document.body.classList.remove("gmap-loading"); needOurMap(); } return; }
      // v3.10.144 (perf audit A1): our map is not built under Google any more; app.js sets this pause switch at the start
      if (window.__setMainMapPaused) { clearInterval(t); open(); }
    }, 150);   // v3.10.126: was 500 ms (up to half a second before the first picture even started)
  }

  // ---- v3.10.80 one map picker (Samvel): "google3d" (default, main), "google" (classic), "ours" (OSM). The choice is shown at
  // once and opens with the app next time. Used by the map menu of our dock and of the Google side panel, and the settings. ----
  // v3.10.128: + satellite and dark plain (Tesla-like, flat); v3.10.129: the classic "google" map removed (a saved "google" opens Google 3D)
  const MAP_KINDS = ["google3d", "gsat", "gdark", "ours"];
  function lookOf(kind) { return kind === "gsat" ? "sat" : kind === "gdark" ? "dark" : "3d"; }
  function currentMainMap() {
    let v = null;
    try { v = localStorage.getItem(MAIN_MAP_KEY); } catch (_) {}
    return MAP_KINDS.includes(v) ? v : "google3d";   // v3.10.93: Google 3D is the start map again (Samvel: only Google 3D)
  }
  /** The map on the screen right now. */
  function shownMap() { return S.open ? (S.look === "sat" ? "gsat" : S.look === "dark" ? "gdark" : "google3d") : "ours"; }
  function selectMap(kind) {
    if (!MAP_KINDS.includes(kind)) return false;
    try { localStorage.setItem(MAIN_MAP_KEY, kind); } catch (_) {}
    if (kind === "ours") { close(); return true; }
    if (!S.enabled) { say("Google რუკა მიუწვდომელია (გასაღები არ არის): ჩვენს რუკაზე ხართ"); return false; }
    const look = lookOf(kind);
    S.vector = true;
    if (!S.open) { S.look = look; open(); return true; }
    if (S.look !== look) {
      const was = S.look;
      S.look = look;
      rebuildMap(() => { S.look = was; updatePanelButtons(); });
      updatePanelButtons();
    }
    return true;
  }

  /** v3.10.144: our MapLibre map is built only when Google is not shown (app.js ensureOurMap loads it once). */
  function needOurMap() {
    try { if (typeof window !== "undefined" && window.ensureOurMap) window.ensureOurMap(); } catch (_) {}
  }

  /** v3.10.132: shows the Google layer once the map has its first tiles (at the latest after 15 s). v3.10.144 (perf audit Q4):
   *  then tells app.js ("gmap:firstpicture"), which only now starts the background downloads (chargers, cameras, limits). */
  function revealWhenDrawn(m) {
    const done = () => {
      clearTimeout(t);
      document.body.classList.remove("gmap-loading");
      try { window.dispatchEvent(new Event("gmap:firstpicture")); } catch (_) {}
    };
    const t = setTimeout(done, 15000);
    if (!m || !m.addListener) { done(); return; }
    const l = m.addListener("tilesloaded", () => { l.remove(); done(); });
  }

  function close() {
    document.body.classList.remove("gmap-loading");
    if (!S.open) return;
    S.open = false;
    gpuReset();
    stopNavigation();
    S.timers.forEach(clearInterval);
    S.timers = [];
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = null; }
    if (S.carTimer) { clearTimeout(S.carTimer); S.carTimer = null; }
    S.lastCam = null;
    S.lastFrame = 0;
    const layer = $("gmap-layer");
    if (layer) layer.classList.remove("show");
    document.body.classList.remove("gmap-open");
    dockSearch(false);
    if (window.__setMainMapPaused) window.__setMainMapPaused(false);
    try { if (window.map && window.map.resize) setTimeout(() => window.map.resize(), 50); } catch (_) {}
    needOurMap();   // v3.10.144: the first time our map is shown it is built now
  }

  function wireUi() {
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
    on("btn-google-mode", "click", () => (S.open ? close() : open()));
    on("gmap-btn-close", "click", close);
    // v3.10.140 (Tesla manual): during navigation the compass shows the whole route; the next tap goes back to the car
    on("gmap-compass", "click", (e) => { e.stopPropagation(); if (S.navigating) { if (S.overview) exitOverview(); else enterOverview("tap"); } else toggleNorthUp(); });
    on("gmap-side-tab", "click", (e) => { e.stopPropagation(); setSideOpen(true); });
    on("gmap-fab-me", "click", (e) => { e.stopPropagation(); const me = $("gmap-btn-me"); if (me) me.click(); sideTick(); });
    { const side = document.querySelector("#gmap-layer .gmap-side"); if (side) side.addEventListener("click", () => { S.sideTouchAt = Date.now(); }, true); }
    on("gmap-btn-zoom-in", "click", () => { if (!S.map) return; S.manualZoomAt = Date.now(); S.zoomTgt = null; S.map.setZoom(Math.round(S.map.getZoom()) + 1); });
    on("gmap-btn-zoom-out", "click", () => { if (!S.map) return; S.manualZoomAt = Date.now(); S.zoomTgt = null; S.map.setZoom(Math.round(S.map.getZoom()) - 1); });
    on("gmap-btn-me", "click", () => {
      if (!S.map) return;
      if (S.overview) { exitOverview(); return; }   // v3.10.140
      S.follow = true;
      S.manualZoomAt = 0;   // v3.10.110: back to the speed zoom
      $("gmap-btn-me").classList.add("active");
      wakeCar();   // the glide re-centres (and on the vector map turns heading-up) on its next frame
    });
    on("gmap-btn-traffic", "click", () => {
      // v3.10.123: a tap while the layer is auto-paused shows it again and keeps it for this visit (no more auto-pause)
      if (S.trafficOn && (S.trafficPaused || (routeHasColors() && !S.trafficManual))) { S.trafficPaused = false; S.trafficManual = true; applyTraffic(); return; }
      S.trafficOn = !S.trafficOn;
      try { localStorage.setItem("gmapTraffic2", S.trafficOn ? "1" : "0"); } catch (_) {}
      applyTraffic();
    });
    on("gmap-btn-night", "click", () => { if (window.toggleNightMode) window.toggleNightMode(); syncNight(); });
    on("gmap-btn-places", "click", (e) => { if (e) e.stopPropagation(); togglePlaces(); });
    // v3.10.80: this button opens the map picker (Google 3D / Google classic / ours) instead of toggling 3D
    on("gmap-btn-vector", "click", (e) => { if (e) e.stopPropagation(); if (window.openMapPicker) window.openMapPicker(); });
    on("gmap-card-close", "click", closeCard);
    on("gmap-card-go", "click", routeToPlace);
    on("gmap-card-start", "click", startNavigation);
    on("gmap-nav-stop", "click", () => { stopNavigation(); const c = $("gmap-card"); if (c && S.place) c.classList.add("show"); });
    const input = $("gmap-search-input");
    if (input) {
      const deb = createDebouncer(suggest, 300);
      input.addEventListener("input", () => { S.quickShown = false; S.pendingFav = null; if (input.value.trim().length < 3) { deb.cancel(); if (!input.value.trim()) showQuickList(); else clearResults(); } else deb(input.value); });
      input.addEventListener("focus", () => { if (!input.value.trim()) showQuickList(); });
      input.addEventListener("blur", () => { setTimeout(() => { if (S.quickShown) { S.quickShown = false; clearResults(); } }, 250); });
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") { deb.cancel(); suggest(input.value); } });
    }
    on("gmap-search-clear", "click", () => { if (input) input.value = ""; clearResults(); closeCard(); });
    // v3.10.56: the side panel holds what the main dock has: ⚡ chargers (was a chip under the search), then the main dock
    // buttons that make sense over the Google map (they click the same main button, so the logic and state stay one).
    const side = document.querySelector(".gmap-side"), closeBtn = $("gmap-btn-close");
    if (side) {
      // v3.10.113: the buttons written in index.html get the same line icons
      [["gmap-btn-traffic", "traffic", "green"], ["gmap-btn-places", "pin", "amber"], ["gmap-btn-night", "night", "violet"], ["gmap-btn-vector", "map", "sky"], ["gmap-btn-me", "locate", "sky"],
        ["gmap-btn-zoom-in", "plus", ""], ["gmap-btn-zoom-out", "minus", ""], ["gmap-btn-close", "close", "red"]].forEach(([id, ic, tone]) => setPanelIcon($(id), ic, tone));
      const add = (icon, title, fn) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "gmap-btn";
        b.title = title;
        b.textContent = icon;
        b.addEventListener("click", (e) => { e.stopPropagation(); fn(b); });
        side.insertBefore(b, closeBtn || null);
        return b;
      };
      CATEGORIES.forEach((cat) => { const b = add(cat.label.split(" ")[0], cat.label.split(" ").slice(1).join(" ") || cat.label, () => { if (S.map) toggleCategory(cat, b); }); b.dataset.cat = cat.id; setPanelIcon(b, "bolt", "amber"); });
      SIDE_PROXIES.forEach((p) => {
        const main = $(p.target);
        if (!main) return;
        const b = add(p.icon, p.title, () => { main.click(); mirror(); });
        setPanelIcon(b, p.ikey, p.tone);
        const mirror = () => {
          const on = !!p.activeClass && main.classList.contains(p.activeClass);
          b.classList.toggle("active", on);
          if (p.ikeyOff) setPanelIcon(b, on ? p.ikey : p.ikeyOff, p.tone);
        };
        mirror();
        if (typeof MutationObserver !== "undefined" && p.activeClass) new MutationObserver(mirror).observe(main, { attributes: true, attributeFilter: ["class"] });
      });
      // v3.10.139 (Samvel): the more-menu of v3.10.136 is gone; all 14 buttons fit at 30 px height (style.css)
    }
  }

  async function init() {
    if (typeof document === "undefined") return;
    wireUi();
    const fresh = fetchConfig().then(storeConfig);
    const cfg = cachedConfig() || await fresh;
    S.enabled = cfg.enabled;
    S.key = cfg.key || "";
    S.mapId = cfg.mapId || "";
    S.mapIdClean = cfg.mapIdClean || "";
    try { S.clean = localStorage.getItem("gmapClean") === "1"; } catch (_) { S.clean = false; }
    // v3.10.131: the full test (?gmap3d=1) measures the normal map unless the row says ?gclean=1 (nothing saved)
    if (/[?&]gmap3d=1/.test((typeof location !== "undefined" && location.search) || "")) S.clean = /[?&]gclean=1(&|$)/.test(location.search);
    // the cached config is used at once; a new GOOGLE_MAP_ID_CLEAN on the server shows the 📍 button when the fresh answer comes
    fresh.then((c) => { if (c && c.enabled && (c.mapIdClean || "") !== S.mapIdClean && !S.map) S.mapIdClean = c.mapIdClean || ""; updatePlacesBtn(); }).catch(() => {});
    const q = (typeof location !== "undefined" && location.search) || "";
    S.debug = /[?&]debug=1/.test(q);
    const gf = /[?&]gfps=(\d+)/.exec(q);
    if (gf) S.gfps = Math.min(30, Math.max(2, parseInt(gf[1], 10)));
    const gs = /[?&]gscale=(0?\.\d+|1(?:\.0+)?)/.exec(q);
    if (gs) { const v = parseFloat(gs[1]); S.gscale = v >= 1 ? 0 : Math.max(0.5, v); }
    // v3.10.93 lightening tests for the Google 3D map: ?gtilt=N (0..60) tilt, ?gtraffic=0 no traffic layer
    const gt = /[?&]gtilt=(\d+)/.exec(q);
    if (gt) S.gtilt = Math.min(60, Math.max(0, parseInt(gt[1], 10)));
    S.noTraffic = /[?&]gtraffic=0(&|$)/.test(q);
    // v3.10.138 (perf audit, Samvel): Lite mode = the lightest Google map in one switch (settings, or ?tlite=1 / ?tlite=0 for tests).
    // The URL test flags (?gdpr ?gtilt ?gfps ?gtraffic) still win. Not changed: the chosen map look (satellite stays satellite).
    let lite = false;
    try { lite = localStorage.getItem("teslaLite") === "1"; } catch (_) {}
    const tl = /[?&]tlite=([01])(&|$)/.exec(q);
    if (tl) lite = tl[1] === "1";
    S.lite = lite;
    if (lite) {
      document.documentElement.classList.add("tesla-lite");
      if (!gt) S.gtilt = 0;                 // flat 3D map (the tilt costs 30-40% in the car tests)
      if (!gf) S.gfps = 6;                  // at most 6 camera moves a second (the emulated car makes ~6; this caps the peaks)
      if (!/[?&]gtraffic=1(&|$)/.test(q)) S.noTraffic = true;   // no traffic layer at all
      if (S.mapIdClean) S.clean = true;      // the Map ID without places (no 📍 icons to draw)
    }
    // v3.10.125 ?gdpr=N (0.75..2): the pixel density Google's map renders at. The car screen is 1.53; Google reads
    // window.devicePixelRatio, so it is overridden before the Maps script loads (our MapLibre map sets its own pixelRatio,
    // the page's text stays sharp, and taps stay exact; ?gscale scaled the picture and put taps off by 1.4-2x)
    const gd = /[?&]gdpr=(\d(?:\.\d+)?)(&|$)/.exec(q);
    // v3.10.125 (Samvel: "the minimum"): 1 by default on a denser screen (the car: 1.53 -> 43% of the pixels for the MCU2 GPU);
    // ?gdpr=0 keeps the screen's own density
    const nativeDpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    S.gdpr = gd ? (parseFloat(gd[1]) === 0 ? 0 : Math.min(2, Math.max(0.75, parseFloat(gd[1])))) : (S.lite ? 0.75 : (nativeDpr > 1 ? 1 : 0));   // v3.10.138: Lite 0.75 (44% fewer pixels than 1)
    if (S.gdpr) { try { Object.defineProperty(window, "devicePixelRatio", { get: () => S.gdpr, configurable: true }); } catch (_) {} }
    S.forceTraffic = /[?&]gtraffic=1(&|$)/.test(q);   // v3.10.124 (test): traffic on although the default is off
    S.noAutoZoom = /[?&]gzoom=0(&|$)/.test(q);
    S.noZoomEase = /[?&]gzoomease=0(&|$)/.test(q);   // v3.10.160 (87): ?gzoomease=0 = the old one-step zoom
    S.noTrafficAuto = /[?&]gtrafficauto=0(&|$)/.test(q);   // v3.10.123: keep the traffic layer while driving fast
    const gzl = /[?&]gzoom=(1[4-9]|20)(&|$)/.exec(q);   // v3.10.123 (test): ?gzoom=N fixes the zoom at N (14..20)
    if (gzl) { S.noAutoZoom = true; S.fixedZoom = parseInt(gzl[1], 10); }
    S.noSigMarkers = !/[?&]gsig=1(&|$)/.test(q);   // v3.10.122: no traffic light markers by default (CPU profile: ~2 fps, ~480 DOM nodes); ?gsig=1 shows them
    // v3.10.135 (Samvel: a see-through panel, 60% by default in style.css): ?gglass=N (20..90) tries another strength
    const gg = /[?&]gglass=(\d{2})(&|$)/.exec(q);
    if (gg) { document.documentElement.style.setProperty("--gside-alpha", String(Math.min(90, Math.max(20, parseInt(gg[1], 10))) / 100)); }
    S.sideFixed = /[?&]gside=fixed/.test(q);   // v3.10.112: the side panel never hides itself   // v3.10.110: no speed zoom (e.g. for the fps suite)
    // v3.10.79 ?gcam=gpu: GPU camera on the 3D (vector) map; ?gcamms=N ms between real camera moves (default 250)
    S.gpuOn = /[?&]gcam=gpu/.test(q);
    try { S.northUp = localStorage.getItem("gmapNorthUp") === "1"; } catch (_) { S.northUp = false; }   // v3.10.111
    if ($("gmap-compass")) $("gmap-compass").classList.toggle("north-up", !!S.northUp);
    const gm = /[?&]gcamms=(\d+)/.exec(q);
    S.gpuMs = gm ? Math.min(2000, Math.max(50, parseInt(gm[1], 10))) : 250;
    if (S.gpuOn) document.body.classList.add("gcam-gpu");
    S.vector = true;   // v3.10.129: no classic (raster) Google map any more
    try { localStorage.removeItem("gmapVector"); } catch (_) {}
    const btn = $("btn-google-mode");
    if (btn) btn.hidden = !S.enabled;
    if (S.enabled && mainMapIsGoogle(q)) {
      // v3.10.126: the Maps script and the map-load permit start now, while our map is still being set up (the first picture
      // waited for both one after the other, 4-15 s on a slow CPU in the emulated car)
      loadGoogle(S.key).catch(() => {});
      S.earlyPermit = permit("mapload"); S.earlyPermit.catch(() => {});
      autoOpen();
    } else { document.body.classList.remove("gmap-loading"); needOurMap(); }   // v3.10.133: no Google map at the start: no logo
  }

  const api = { init, open, close, isOpen: () => S.open, isEnabled: () => S.enabled, camMoves: () => S.camCount, firstTilesMs: () => S.firstTilesMs || null, isVector: () => !!S.vector, tilt: () => (S.map && S.map.getTilt ? Math.round(S.map.getTilt() || 0) : 0), renderType: () => (S.map && S.map.getRenderingType ? String(S.map.getRenderingType() || "") : ""), gpuOn: () => !!S.gpuOn, mainMapIsGoogle, MAIN_MAP_KEY, selectMap, lookOf, placesHidden: () => cleanOn(), togglePlaces, look: () => S.look || "3d", shownMap, currentMainMap, MAP_KINDS, gpuPlan, openWithQuery, openWithDestination, focusPlace, SIDE_PROXIES, mapKey, distToPolylineM, nearestOnPolyline, createOffRouteTracker, createVoiceCues, nearestChargers, createCarGlide, aheadPoint, mapOptions, cameraNeedsUpdate, createFpsMeter, createTrafficGovernor, scaledBoxStyle, capText, warnText, decodePolyline, parseRoutesResponse, routesRequestBody, nextStepIndex, fmtDist, hazardLine, whenText, planState, nearForm, routeWeatherPoints, weatherHazard, hazardText, addRecent, thenPhrase, thenIsClose, autoZoom, sideShouldHide, maneuverIcon, routeCum, remainingOnRoute, etaInfo, pointAlong, routeSnap, slowStretches, wrongWay, routeOverlap, pickBetter, remapSpeeds, createPaceTracker, liveRemainSec, SNAP_M, stepAlongs, nextStepAlong, distToStep, hasArrived, parseSavedNav, buildLoaderUrl, createDebouncer, osrmUrl, voiceTiers, offRouteCounts, socPlanStart, socPlanReroute, socPlanSoc, osrmManeuver, maneuverText, osrmSteps, summarizeRoute, mapStyles, bearing, meters, CATEGORIES };
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => init());
    else init();
  }
  return api;
});
