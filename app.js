/**
 * Tesla Model 3 Navigation - Main Application Controller
 * Enhanced with Live Weather, Battery/Energy calculations, EV Chargers layer,
 * and Multi-Style Map Engine.
 */

// Global State
let map = null;
let carMarker = null;
let destMarker = null;

let mapCamera = null;
let currentMapStyle = "openfreemap";
let currentMapOrientation = "heading-up";
localStorage.setItem("tesla_nav_map_orientation", "heading-up");

let trafficEngine = null;
let trafficSignalsEngine = null;
let camerasEngine = null;
let routingEngine = null;
let speechAssistant = null;
let weatherEngine = null;
let batteryEngine = null;
let chargersEngine = null;
let speedLimitEngine = null;

// Driving lockout switch (false keeps search unrestricted while driving by user command)
const DRIVING_LOCKOUT = false;
window.DRIVING_LOCKOUT = DRIVING_LOCKOUT;

let currentPos = { lat: 41.7166, lng: 44.7833 }; // Default Tbilisi Freedom Square
window.currentPos = currentPos;
let currentHeading = 0;
let currentSpeedKmh = 0;
let isFollowCar = true;
let wakeLock = null;

/** v3.10.160 (98): the Google map's turn arrows (gmap.js maneuverIcon) on our map too: slight, sharp, fork, ramp and merge get
 *  their own arrow (a slight left used to show a full left turn). null = no such arrow: the old filled icons are used. */
function turnIconSvg(maneuver) {
  if (!maneuver || /^(ARRIVE|DEPART)$/.test(maneuver) || /(^|[?&])look160=0(&|$)/.test(location.search)) return null;
  const G = window.GMapMode, mi = G && typeof G.maneuverIcon === "function" ? G.maneuverIcon(maneuver) : null;
  if (!mi || !mi.d) return null;
  return '<svg viewBox="0 0 24 24" class="turn-stroke" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><g' +
    (mi.left ? ' transform="translate(24 0) scale(-1 1)"' : "") + '><path d="' + mi.d + '"/></g></svg>';
}

// SVG Icons for Turn-by-Turn HUD
const MANEUVER_ICONS = {
  "straight": `<svg viewBox="0 0 24 24"><path d="M12 2L6 8h4v12h4V8h4L12 2z"/></svg>`,
  "turn-left": `<svg viewBox="0 0 24 24"><path d="M9 4L3 10l6 6v-4h6a5 5 0 0 1 5 5v3h4v-3a9 9 0 0 0-9-9H9V4z"/></svg>`,
  "turn-right": `<svg viewBox="0 0 24 24"><path d="M15 4l6 6-6 6v-4H9a5 5 0 0 0-5 5v3H0v-3a9 9 0 0 1 9-9h6V4z"/></svg>`,
  "u-turn": `<svg viewBox="0 0 24 24"><path d="M18 10a6 6 0 0 0-12 0v10h4V10a2 2 0 0 1 4 0v10h4V10z"/><polygon points="3,13 6,20 9,13"/></svg>`,
  "roundabout": `<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm1 14.5v-3h-2v3H8l4 4 4-4h-3z"/></svg>`,
  "arrive": `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="#10b981" stroke-width="2" fill="none"/><circle cx="12" cy="12" r="5" fill="#10b981"/></svg>`
};

document.addEventListener("DOMContentLoaded", () => {
  // v3.10.144 (perf audit A1): body.gmap-loading = the Google map opens by itself (index.html, same rules as gmap.js). Then our
  // MapLibre map (maplibre-gl.js, 784 KB, a second WebGL map) is not loaded at all; ensureOurMap() builds it only when it is
  // really needed (Google closed or failed, "ours" chosen, a route preview on our map, the rotation test of our map).
  const deferOurMap = ourMapCanWait();
  installMainMapPauseStub();
  try { initClock(); } catch (e) { console.error("initClock error:", e); }
  try { applyNightMode(isNightMode); } catch (e) { console.error("applyNightMode error:", e); }
  try { initSubsystems(); } catch (e) { console.error("initSubsystems error:", e); }
  try { setMapStyle(currentMapStyle, { persist: false }); } catch (e) { console.error("setMapStyle error:", e); }   // body classes now, the style itself when the map exists
  if (!deferOurMap) ensureOurMap().catch((e) => console.error("initMap error:", e));
  else setTimeout(ourMapWatchdog, 2000);
  try { initEventListeners(); } catch (e) { console.error("initEventListeners error:", e); }
  try { requestWakeLock(); } catch (e) { console.error("requestWakeLock error:", e); }
  try { initGeolocation(); } catch (e) { console.error("initGeolocation error:", e); }
  try { initCompassSensor(); } catch (e) { console.error("initCompassSensor error:", e); }
  try { initRemoteSession(); } catch (e) { console.error("initRemoteSession error:", e); }
  try { restoreActiveRouteState(); } catch (e) { console.error("restoreActiveRouteState error:", e); }
  try { initCamReport(); } catch (e) { console.error("initCamReport error:", e); }
  // v3.10.154: index.html switched Lite on by itself on an MCU2 (Intel): say so once, and where to switch it off
  try {
    if (localStorage.getItem("teslaLiteAuto") === "1" && !localStorage.getItem("teslaLiteAutoTold")) {
      localStorage.setItem("teslaLiteAutoTold", "1");
      setTimeout(() => showToast("⚡ MCU2 ამოიცნო: Lite რეჟიმი ჩაირთო (გამორთვა: პარამეტრები → Lite)", "info", 6000), 4000);
    }
  } catch (_) {}
  // v3.10.153: ?accel=1 = the GPS 0–100 timer (accel-timer.js is loaded only then: without the flag it costs nothing)
  if (/[?&]accel=1(&|$)/.test(location.search)) loadAccelTimer();
  window.__appBooted = true;   // index.html: the "იტვირთება… / ↻ ხელახლა" screen is no longer needed
});

// Clean ?key= from browser address bar immediately (prevents leaking in Referer)
try {
  const currentUrl = new URL(window.location.href);
  if (currentUrl.searchParams.has("key")) {
    currentUrl.searchParams.delete("key");
    window.history.replaceState({}, document.title, currentUrl.pathname + (currentUrl.search ? currentUrl.search : "") + currentUrl.hash);
  }
} catch (_) {}

// Automotive Client Error Telemetry -> Server Log
// v3.10.154: the last 15 errors are also kept in the page for the one-tap diagnostics (window.__errLog)
window.__errLog = [];
function logClientError(msg, where) {
  try { window.__errLog.push({ t: Date.now(), msg: String(msg || "?").slice(0, 160), where: String(where || "").slice(0, 80) }); if (window.__errLog.length > 15) window.__errLog.shift(); } catch (_) {}
}
window.addEventListener("unhandledrejection", (e) => { const r = e && e.reason; logClientError("promise: " + ((r && r.message) || r), r && r.stack ? String(r.stack).split("\n")[1] : ""); });
window.addEventListener("error", (event) => {
  logClientError(event.message || (event.target && event.target.src ? "load failed: " + event.target.src : "error"), event.filename ? String(event.filename).split("/").pop() + ":" + event.lineno : "");
  try {
    const payload = {
      message: event.message,
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
      time: new Date().toISOString()
    };
    if (navigator.sendBeacon) {
      navigator.sendBeacon("/api/telemetry/error", JSON.stringify(payload));
    }
  } catch (_) {}
});

// Automotive Service Worker for instant reload on Tesla Reverse (R)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then((reg) => {
      console.log('[SW] ServiceWorker active with scope:', reg.scope);
      // Auto-update check on load
      reg.update().catch(() => {});
    }).catch((err) => {
      console.warn('[SW] Registration failed:', err);
      window.__swError = String((err && err.message) || err).slice(0, 60);   // shown in the debug HUD (v3.10.72)
    });
  });
  // When a new Service Worker takes control, reload cleanly so Tesla browser runs the fresh code immediately
  // Never reload while the car is moving (a deploy during a drive must not blank the map), and not on the very first install.
  const hadSwController = !!navigator.serviceWorker.controller;
  let swReloadPending = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadSwController || swReloadPending) return;
    swReloadPending = true;
    const tryReload = () => {
      if ((window.currentSpeedKmhForLock || 0) > 3) { setTimeout(tryReload, 5000); return; }
      window.location.reload();
    };
    tryReload();
  });
}

// Real-time Top Clock (Strict 24-Hour Format)
function initClock() {
  const clockEl = document.getElementById("top-clock");
  const update = () => {
    const now = new Date();
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    clockEl.textContent = `${hours}:${minutes}`;
  };
  update();
  setInterval(update, 1000);
}

// ---------------------------------------------------------------------------------------------------------------
// Map (MapLibre GL JS)
//  - "openfreemap": vector tiles (OpenFreeMap, OSM data). Street names follow the roads and are never upside down,
//    point labels stay upright, the map can be rotated (heading-up) and tilted like the Tesla navigation.
//  - "google-roads" / "google-sat": Google raster tiles. Raster tiles have their labels baked in, so on a rotated
//    map those labels rotate with it (that is why the vector map is the default).
// Route line, traffic lights and the TomTom flow layer are registered in layerRegistry (map-gl.js) and re-injected on
// every style switch; chargers and the car/destination pins are DOM markers pinned to the screen.
// ---------------------------------------------------------------------------------------------------------------
const OFM_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
const OFM_STYLE_CACHE_KEY = "tesla_nav_ofm_style_v1";
const MAP_STYLE_KEYS = ["openfreemap", "google-roads"];
const APP_VERSION = "3.10.160";
const MAP_DEFAULT_ZOOM = 16;      // MapLibre zoom (Leaflet-equivalent 17)
// Performance experiments (all default to the normal behaviour): ?labels=0 hides the base-map labels/icons, ?markers=0 skips the
// charger DOM markers, ?pitch=N sets the heading-up tilt (0-60). Used to find what makes the car's browser slow.
const PERF = (function () {
  const q = new URLSearchParams(location.search);
  const p = parseFloat(q.get("pitch"));
  // Lite is remembered only for this browser session (sessionStorage): an old permanent flag from earlier versions is wiped,
  // so the full map is the normal start and auto-Lite re-decides after a few slow seconds.
  let stored = null; try { stored = sessionStorage.getItem("lite"); localStorage.removeItem("lite"); } catch (_) {}
  const lq = q.get("lite");   // ?lite=1 forces Lite, ?lite=0 forces the full map (and disables auto-Lite)
  // v3.10.85 ?labels=points: no street names along the roads (their letters are re-projected by the CPU on every frame
  // of a turn), house numbers and place names stay; ?labels=major: only the big streets keep their names
  return { labels: q.get("labels") !== "0", labelMode: q.get("labels") === "points" || q.get("labels") === "major" ? q.get("labels") : null, markers: q.get("markers") !== "0", pitch: isFinite(p) && p >= 0 && p <= 60 ? p : null,
           lite: lq === "1" || (lq == null && stored === "1"), liteAuto: lq == null };
})();
window.__perf = PERF;
// v3.10.82 profiling for the rotation test: time spent handling GPS fixes (the car sends ~10 a second) and the browser's
// long tasks (>50 ms of busy main thread). Both are only summed up; the test reads and resets them.
window.__prof = { gpsMs: 0, gpsN: 0, longN: 0, longMs: 0, longMax: 0 };
try {
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) { const p = window.__prof; p.longN++; p.longMs += e.duration; if (e.duration > p.longMax) p.longMax = e.duration; }
  }).observe({ type: "longtask", buffered: false });
} catch (_) {}
// v3.10.76 speed experiments for the car (URL only, nothing remembered): ?map=lite = the light base map (~34 of ~111 layers,
// MapGL.lightStyle), ?camfps=N = follow-camera frames per second (default 30), ?dpr=N = pixel ratio (default min(device, 1.25)).
const MAP_LIGHT = (function () { try { return new URLSearchParams(location.search).get("map") === "lite"; } catch (_) { return false; } })();
const CAM_FPS = (function () { try { const n = parseFloat(new URLSearchParams(location.search).get("camfps")); return n >= 5 && n <= 60 ? n : null; } catch (_) { return null; } })();
window.__mapLight = MAP_LIGHT;
// v3.10.84 picture map (OSM raster tiles): the car's CPU has nothing to parse or lay out (vector tiles + labels are what
// kept it busy); turning is pure GPU work, labels turn with the map. v3.10.87: the DEFAULT for our map, because the car
// measured it ~10x smoother while driving (13 fps vs 1-4 for the vector map). The old vector map: ?map=vector or ?map=lite.
const MAP_RASTER = (function () { try { const m = new URLSearchParams(location.search).get("map"); return m !== "vector" && m !== "lite"; } catch (_) { return true; } })();
if (MAP_RASTER) {
  document.body.classList.add("map-raster");
  const credit = document.createElement("div");   // the OSM tile licence asks for a visible credit
  credit.id = "osm-credit";
  credit.textContent = /[?&]labels=upright\b/.test(location.search) ? "© Esri © OpenStreetMap" : "© OpenStreetMap";
  document.body.appendChild(credit);
}
window.__mapRaster = MAP_RASTER;
// v3.10.78 ?cam=gpu: the "GPU camera" (MapGL.FollowCamera.gpuStep): MapLibre draws a few times a second, the compositor turns and
// moves the picture in between. ?gpums=N = ms between real draws (default 250). The map container is made larger than the
// screen (body.cam-gpu) so the turned picture never shows its corners.
const CAM_GPU = (function () { try { return new URLSearchParams(location.search).get("cam") === "gpu"; } catch (_) { return false; } })();
const GPU_MS = (function () { try { const n = parseFloat(new URLSearchParams(location.search).get("gpums")); return n >= 50 && n <= 2000 ? n : 250; } catch (_) { return 250; } })();
const GPU_OVERSCAN = 1.5;   // 773x601 screen, 12 deg turn around the car: a corner moves ~115 px, the margin is 150-190 px
window.__camMode = CAM_GPU ? "gpu " + GPU_MS + "ms" : null;
if (CAM_GPU) document.body.classList.add("cam-gpu");
// ?style=mono is a flat map by default (pitch 0); ?pitch=N still overrides
// Look: since v3.10.25 the grey "mono" flat map is the default; ?style=classic = the old coloured map, ?style=tesla = the Tesla palette.
const LOOK_PARAM = (function () {
  try { const st = new URLSearchParams(location.search).get("style"); return st === "classic" || st === "tesla" ? st : "mono"; } catch (_) { return "mono"; }
})();
// Auto-flatten: if the map is still slow after Lite (see the governor in initMap), the tilt is dropped for the rest of the session
let flatStored = false; try { flatStored = sessionStorage.getItem("flat") === "1"; } catch (_) {}
let MAP_HEADING_PITCH = PERF.pitch != null ? PERF.pitch : (flatStored || LOOK_PARAM === "mono" ? 0 : 45);

// "Tesla look" (opt-in, URL only): it is on ONLY while the address contains ?style=tesla. Nothing is remembered, so the plain
// address always shows the original map. (An old remembered flag from v3.10.10-12 is wiped here.)
const TESLA_LOOK = (function () {
  let on = false;
  try {
    localStorage.removeItem("tesla_look");
    on = LOOK_PARAM !== "classic";
    window.__lookMode = on ? LOOK_PARAM : null;
  } catch (_) {}
  return on && !!window.TeslaStyle;
})();
window.__teslaLook = TESLA_LOOK;
window.__night = false;
if (TESLA_LOOK) document.body.classList.add("tesla-look");

const layerRegistry = new window.MapGL.LayerRegistry();
window.layerRegistry = layerRegistry;

/** Day: OSM colours a little toned down. Night: the picture inverted by the GPU (brightness min/max swapped) with hues
 *  turned back, i.e. dark streets on a dark map. A paint change, not a CSS filter: no extra cost per frame. */
function rasterPaint(night) {
  return night
    ? { "raster-brightness-min": 0.88, "raster-brightness-max": 0.06, "raster-hue-rotate": 180, "raster-saturation": -0.45, "raster-contrast": 0.05, "raster-fade-duration": 0 }
    : { "raster-brightness-min": 0, "raster-brightness-max": 1, "raster-hue-rotate": 0, "raster-saturation": -0.3, "raster-contrast": 0, "raster-fade-duration": 0 };
}
// v3.10.89 test ?labels=upright: a picture map WITHOUT labels and our own street names on top that stay upright while the
// map turns (MapGL.streetLabelFeatures from the streets the speed-limit engine already loads). Day and night are two layers
// of one style; only the visible one loads its tiles. v3.10.90: CARTO now answers every tile without a key with an
// "API KEY REQUIRED" picture (checked 2026-10-29). The free non-commercial key lives in Render (CARTO_BASEMAPS_KEY) and
// comes from /api/tiles-config. Without it the base is Esri's light / dark gray canvas: it works without a key, but it
// has small street names baked in (they turn with the map), so it is only a stand-in.
const UPRIGHT_LABELS = (function () { try { return new URLSearchParams(location.search).get("labels") === "upright"; } catch (_) { return false; } })();
const TILES_CARTO = UPRIGHT_LABELS;   // the label-free day/night base below (layer ids kept from the v3.10.88 CARTO test)
// v3.10.92 new side panel (?labels=upright or ?dock=v2): two columns of raised "keys" with a short Georgian word under each
// icon, so the whole panel fits the car screen without scrolling. Static gradients and shadows only (no blur, no animation).
const DOCK_V2 = UPRIGHT_LABELS || /[?&]dock=v2\b/.test(location.search);
const DOCK_SHORT = { "btn-follow-car": "ცენტრი", "btn-map-orientation": "კურსი", "btn-zoom-in": "ახლოს", "btn-zoom-out": "შორს",
  "btn-map-style": "რუკა", "btn-toggle-night": "ღამე", "btn-toggle-chargers": "დამტენი", "btn-chargers-list": "სია",
  "btn-toggle-signals": "შუქნიშანი", "btn-toggle-cameras": "კამერა", "btn-toggle-voice": "ხმა", "btn-remote-phone": "ტელეფონი",
  "btn-sim-drive": "ტესტი", "btn-google-mode": "Google", "btn-settings": "პარამეტრი" };
if (DOCK_V2) {
  document.body.classList.add("dock-v2");
  for (const [id, word] of Object.entries(DOCK_SHORT)) { const b = document.getElementById(id); if (b) b.setAttribute("data-short", word); }
}
function streetNamePaint(night) {
  return night ? { "text-color": "#e6e9ee", "text-halo-color": "#111418", "text-halo-width": 1.6 }
    : { "text-color": "#2b3038", "text-halo-color": "#ffffff", "text-halo-width": 1.8 };
}
let cartoKeyPromise = null;
function cartoKey() {
  if (!cartoKeyPromise) cartoKeyPromise = fetch("/api/tiles-config", { cache: "no-store", credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : {})).then((j) => (j && j.cartoKey) || "").catch(() => "");
  return cartoKeyPromise;
}
function cartoRasterStyle(key) {
  const carto = (path) => ({ type: "raster", tiles: ["a", "b", "c", "d"].map((s) => `https://${s}.basemaps.cartocdn.com/${path}/{z}/{x}/{y}@2x.png?key=${encodeURIComponent(key)}`),
    tileSize: 256, maxzoom: 20, attribution: "© OpenStreetMap contributors © CARTO" });
  const esri = (name) => ({ type: "raster", tiles: [`https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${name}/MapServer/tile/{z}/{y}/{x}`],
    tileSize: 256, maxzoom: 16, attribution: "© Esri, © OpenStreetMap contributors" });
  window.__tilesBase = key ? "carto" : "esri";
  const credit = document.getElementById("osm-credit");
  if (credit) credit.textContent = key ? "© OpenStreetMap © CARTO" : "© Esri © OpenStreetMap";
  const night = !!window.__night;
  const style = {
    version: 8,
    sources: key ? { "carto-day": carto("rastertiles/voyager_nolabels"), "carto-night": carto("rastertiles/dark_nolabels") }
      : { "carto-day": esri("World_Light_Gray_Base"), "carto-night": esri("World_Dark_Gray_Base") },
    layers: [
      { id: "carto-day-layer", type: "raster", source: "carto-day", layout: { visibility: night ? "none" : "visible" }, paint: { "raster-fade-duration": 0 } },
      { id: "carto-night-layer", type: "raster", source: "carto-night", layout: { visibility: night ? "visible" : "none" }, paint: { "raster-fade-duration": 0 } }
    ]
  };
  if (UPRIGHT_LABELS) {
    style.glyphs = "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";
    style.sources["street-names"] = { type: "geojson", data: window.__streetNames || { type: "FeatureCollection", features: [] } };
    style.layers.push({ id: "street-names-layer", type: "symbol", source: "street-names",
      layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"],
        "text-size": ["interpolate", ["linear"], ["get", "rank"], 0, 11.5, 4, 13.5, 6, 14.5],
        "symbol-sort-key": ["-", 0, ["get", "rank"]], "text-rotation-alignment": "viewport", "text-pitch-alignment": "viewport",
        "text-max-width": 14, "text-padding": 14 },   // v3.10.91: one or two lines, more room between names
      paint: Object.assign(streetNamePaint(night), { "text-opacity-transition": { duration: 0 } }) });
  }
  return style;
}
// Rebuilds the street names every 3 s from the loaded streets around the car and asks for the tiles around it
// (the engine fetches at most 2 at a time and caches them; the server caches Overpass tiles too).
function startUprightLabels() {
  if (!UPRIGHT_LABELS) return;
  let lastKey = "", lastSrc = null;
  setInterval(() => {
    const eng = window.speedLimitEngine, m = window.map;
    if (!eng || !eng.osmTiles || !m || !currentPos) return;
    try {
      const [i, j] = eng.tileIndex(currentPos.lat, currentPos.lng);
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) eng.requestTile(i + di, j + dj);
    } catch (_) {}
    const ways = [];
    for (const t of eng.osmTiles.values()) for (const w of t.ways) ways.push(w);
    const fc = window.MapGL.streetLabelFeatures(ways, currentPos);
    const key = fc.features.length + ":" + fc.features.map((f) => f.properties.name + f.geometry.coordinates.join()).join("|").length + ":" + currentPos.lat.toFixed(3) + currentPos.lng.toFixed(3);
    // v3.10.91: also when the style (and with it the source) was rebuilt since the last update: the new source started
    // from whatever names existed at that moment (often none), so the same names must be sent again.
    let src = null;
    try { src = m.getSource("street-names"); } catch (_) {}
    if (key === lastKey && src === lastSrc) return;
    lastKey = key;
    window.__streetNames = fc;
    if (!src) return;
    lastSrc = src;
    try { src.setData(fc); } catch (_) {}
    try { if (m.getLayer("street-names-layer")) m.moveLayer("street-names-layer"); } catch (_) {}   // above the route line
  }, 3000);
}
function osmRasterStyle() {
  return {
    version: 8,
    sources: { "osm-raster": { type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], tileSize: 256, maxzoom: 19,
      attribution: "© OpenStreetMap contributors" } },
    layers: [{ id: "osm-raster-layer", type: "raster", source: "osm-raster", paint: rasterPaint(!!window.__night) }]
  };
}

function googleRasterStyle(lyrs, id) {
  return {
    version: 8,
    sources: {
      [id]: {
        type: "raster",
        tiles: [0, 1, 2, 3].map(n => `https://mt${n}.google.com/vt/lyrs=${lyrs}&hl=ka&gl=GE&x={x}&y={y}&z={z}`),
        tileSize: 256,
        maxzoom: 20
      }
    },
    layers: [{ id: id + "-layer", type: "raster", source: id }]
  };
}

/** Georgian street/place names first, no 3D buildings (heavy on the Tesla GPU and they hide labels). */
function tuneVectorStyle(style) {
  const out = Object.assign({}, style);
  out.layers = (style.layers || []).map((l) => {
    if (l.id === "building-3d") {
      return Object.assign({}, l, { layout: Object.assign({}, l.layout, { visibility: "none" }) });
    }
    const tf = l.type === "symbol" && l.layout ? l.layout["text-field"] : null;
    if (tf != null) {
      const txt = JSON.stringify(tf);
      if (txt.includes("name:latin") || txt.includes("name_en")) {
        return Object.assign({}, l, {
          layout: Object.assign({}, l.layout, { "text-field": ["coalesce", ["get", "name:ka"], ["get", "name"], ["get", "name_en"]] })
        });
      }
    }
    return l;
  });
  // The Liberty style has no house-number layer although the tiles carry the data: add one (zoom 17+, small, no collisions with names).
  if (!out.layers.some((l) => l["source-layer"] === "housenumber") && out.sources && out.sources.openmaptiles) {
    const ref = out.layers.find((l) => l.type === "symbol" && l.layout && l.layout["text-font"] && l["source-layer"] === "transportation_name") ||
                out.layers.find((l) => l.type === "symbol" && l.layout && l.layout["text-font"]);
    out.layers.push({
      // minzoom 15: ensures house numbers remain visible across navigation zoom levels (including default zoom 16).
      // They stay visible at all normal city driving speeds (<= 75 km/h).
      id: "housenumber", type: "symbol", source: "openmaptiles", "source-layer": "housenumber", minzoom: 15,
      layout: { "text-field": ["get", "housenumber"], "text-font": ref ? ref.layout["text-font"] : ["Noto Sans Regular"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 15, 10, 18, 14] },
      paint: { "text-color": "#3f4650", "text-halo-color": "#ffffff", "text-halo-width": 1.5 }
    });
  }
  return out;
}

function teslaLook(style) { return TESLA_LOOK ? window.TeslaStyle.apply(style, window.__night, window.__lookMode) : style; }

async function loadStyleJson(styleKey) {
  if (styleKey === "google-roads") return googleRasterStyle("m", "google-roads");
  if (styleKey === "google-sat") return googleRasterStyle("y", "google-sat");
  if (TILES_CARTO && styleKey === "openfreemap") { window.__teslaBase = null; return cartoRasterStyle(await cartoKey()); }
  if (MAP_RASTER && styleKey === "openfreemap") { window.__teslaBase = null; return osmRasterStyle(); }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(OFM_STYLE_URL, { signal: ctrl.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const json = await res.json();
    try { localStorage.setItem(OFM_STYLE_CACHE_KEY, JSON.stringify(json)); } catch (_) {}
    window.__teslaBase = MAP_LIGHT ? window.MapGL.lightStyle(tuneVectorStyle(json)) : tuneVectorStyle(json);
    return teslaLook(window.__teslaBase);
  } catch (err) {
    // style server slow/unreachable: use the last good copy (the tiles themselves may still come from the browser cache)
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(OFM_STYLE_CACHE_KEY)); } catch (_) {}
    if (cached && cached.layers) { window.__teslaBase = MAP_LIGHT ? window.MapGL.lightStyle(tuneVectorStyle(cached)) : tuneVectorStyle(cached); return teslaLook(window.__teslaBase); }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Vector map health: when the style or its tiles cannot be loaded at all, fall back to Google tiles.
const vectorHealth = { active: false, errors: 0, tilesOk: false };
let styleRequestToken = 0;

async function applyMapStyle(styleKey) {
  if (!map) return;
  const token = ++styleRequestToken;
  vectorHealth.active = styleKey === "openfreemap";
  vectorHealth.errors = 0;
  vectorHealth.tilesOk = false;
  let style;
  try {
    style = await loadStyleJson(styleKey);
  } catch (err) {
    console.warn("[Map] style load failed:", styleKey, err && err.message);
    if (styleKey === "openfreemap") fallbackToGoogleRoads("მიუწვდომელია");
    return;
  }
  if (token !== styleRequestToken || !map) return;   // a newer style request replaced this one
  // v3.10.90 safety: the picture-map styles are ready at once, before MapLibre has finished its empty start style. Wait for
  // that start style before replacing it (a blank map was seen in a test; the cause was not proven). No wait afterwards.
  if (!map.isStyleLoaded()) await new Promise((resolve) => { map.once("style.load", resolve); setTimeout(resolve, 3000); });
  if (token !== styleRequestToken || !map) return;
  map.setStyle(layerRegistry.inject(style), { diff: false });
}

function fallbackToGoogleRoads(reason) {
  if (currentMapStyle !== "openfreemap") return;
  showToast(`⚠️ ვექტორული რუკა ${reason} — დროებით Google რუკაზე გადავედი`, "error", 5000);
  setMapStyle("google-roads", { persist: false });
}

// ---- v3.10.144 (perf audit A1 + Q4): our MapLibre map only when it is needed, background loads after Google's first picture ----
let ourMapPromise = null;
/** True when the Google map opens by itself at the start (index.html set body.gmap-loading from the saved Google config). */
function ourMapCanWait() {
  try {
    if (!document.body.classList.contains("gmap-loading")) return false;
    const g = window.GMapMode;
    return !!(g && g.isEnabled() && g.mainMapIsGoogle(location.search));
  } catch (_) { return false; }
}
/** Google mode pauses/resumes our map through this; until our map exists it only remembers the state (initMap replaces it). */
function installMainMapPauseStub() {
  window.__mainMapPaused = false;
  window.__setMainMapPaused = (on) => {
    window.__mainMapPaused = !!on;
    try { if (window.routingEngine && window.routingEngine.setMapHidden) window.routingEngine.setMapHidden(on); } catch (_) {}
  };
}
function loadMapLibreScript() {
  if (typeof maplibregl !== "undefined") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "maplibre-gl.js?v=" + APP_VERSION;   // the same URL as the service worker's precache: no download when cached
    s.onload = resolve;
    s.onerror = () => reject(new Error("maplibre-gl.js"));
    document.head.appendChild(s);
  });
}
/** Builds our map once (loads maplibre-gl.js first); every later call gets the same map. Resolves null when MapLibre cannot load. */
function ensureOurMap() {
  if (map) return Promise.resolve(map);
  if (!ourMapPromise) {
    ourMapPromise = loadMapLibreScript().catch((e) => console.warn("[Map] MapLibre script:", e && e.message)).then(() => {
      const paused = !!window.__mainMapPaused;   // Google mode is on top: our map starts paused, as before
      initMap();                                  // without the script it shows its own "map engine could not load" message
      if (!map) { ourMapPromise = null; return null; }
      attachOurMap(map);
      applyMapStyle(currentMapStyle);
      if (paused) window.__setMainMapPaused(true);
      return map;
    });
  }
  return ourMapPromise;
}
window.ensureOurMap = ensureOurMap;
/** The engines were made before our map existed: give them the map (markers, layers, map events). */
function attachOurMap(m) {
  [trafficSignalsEngine, trafficEngine, chargersEngine, routingEngine].forEach((e) => {
    if (!e) return;
    try { if (typeof e.attachMap === "function") e.attachMap(m); else e.map = m; } catch (err) { console.warn("attachMap:", err); }
  });
}
/** Safety net: no Google map and no map of ours ~20 s after the start (Google config or script never came): build ours. */
function ourMapWatchdog(tries = 0) {
  if (map || ourMapPromise) return;
  if (window.GMapMode && window.GMapMode.isOpen()) return;   // Google is shown; its close() asks for our map when it gives up
  if (tries >= 9) { ensureOurMap(); return; }
  setTimeout(() => ourMapWatchdog(tries + 1), 2000);
}
// Q4: the first seconds belong to the Google map's first picture. Chargers (~200 KB JSON), speed cameras and the speed-limit
// prefetch (Overpass) start after it (+0.3 s), or at once when no Google map is loading.
let startupQuiet = false;
function afterFirstPicture(fn) {
  const loading = () => typeof document !== "undefined" && document.body.classList.contains("gmap-loading");
  if (!loading()) { fn(); return; }
  startupQuiet = true;
  let fired = false, iv = null;
  const go = () => {
    if (fired) return;
    fired = true;
    clearInterval(iv);
    setTimeout(() => { startupQuiet = false; try { fn(); } catch (e) { console.warn("afterFirstPicture:", e); } }, 300);
  };
  window.addEventListener("gmap:firstpicture", go, { once: true });
  iv = setInterval(() => { if (!loading()) go(); }, 500);   // logo gone any other way (Google closed, the 20 s limit)
}

function initMap() {
  const saved = localStorage.getItem("tesla_nav_map_style");
  // Only the vector map is offered in the menu; Google raster is an emergency fallback (never restored from storage)
  currentMapStyle = "openfreemap";

  if (typeof maplibregl === "undefined") {
    console.error("MapLibre GL JS not loaded");
    const mapEl = document.getElementById("map");
    if (mapEl) {
      mapEl.innerHTML = `
        <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; color:#f1f5f9; text-align:center; padding:20px;">
          <div style="font-size:2rem; margin-bottom:12px;">🗺️</div>
          <div style="font-size:1.2rem; font-weight:700; margin-bottom:8px;">რუკის ძრავის ჩატვირთვა ვერ მოხერხდა</div>
          <div style="font-size:0.9rem; color:#94a3b8; margin-bottom:20px; max-width:400px;">გთხოვთ დააჭიროთ განახლებას (Ctrl + Shift + R ან ქვედა ღილაკი)</div>
          <button onclick="if('caches' in window){caches.keys().then(k=>Promise.all(k.map(n=>caches.delete(n)))).then(()=>location.reload(true))}else{location.reload(true)}" style="background:#e82127; color:#fff; border:none; border-radius:10px; padding:12px 24px; font-size:1rem; font-weight:600; cursor:pointer;">
            🔄 რუკის განახლება
          </button>
        </div>
      `;
    }
    return;
  }

  const headingUp = currentMapOrientation === "heading-up";
  map = new maplibregl.Map({
    container: "map",
    style: { version: 8, sources: {}, layers: [] },   // the real style is applied by setMapStyle() once the layers are registered
    center: [currentPos.lng, currentPos.lat],
    zoom: MAP_DEFAULT_ZOOM,
    pitch: headingUp ? MAP_HEADING_PITCH : 0,
    bearing: headingUp ? lastKnownValidHeading : 0,
    maxPitch: 60,
    attributionControl: false,
    antialias: false,               // saves GPU on the Tesla MCU
    fadeDuration: 0,
    crossSourceCollisions: false,
    dragRotate: false,              // car screen: an accidental rotate/pitch must never take the camera away from the car
    pitchWithRotate: false,
    touchPitch: false,
    clickTolerance: 12,             // touch jitter below 12 px is a tap, not a drag
    pixelRatio: (function () { const q = parseFloat(new URLSearchParams(location.search).get('dpr')); return q > 0 ? q : Math.min(window.devicePixelRatio || 1, 1.25); })()   // ?dpr=1 for perf experiments
  });
  window.map = map;
  startUprightLabels();
  if (!PERF.labels) {
    const hideLabels = () => {
      try {
        map.getStyle().layers.forEach((l) => {
          if (l.type === "symbol" && l.source === "openmaptiles" && !(l.layout && l.layout.visibility === "none")) map.setLayoutProperty(l.id, "visibility", "none");
        });
      } catch (_) {}
    };
    map.on("styledata", hideLabels);
  }
  if (PERF.labelMode) {
    const isLine = (l) => l.layout && /^line/.test(String(l.layout["symbol-placement"] || ""));
    const hideLineLabels = () => {
      try {
        map.getStyle().layers.forEach((l) => {
          if (l.type !== "symbol" || l.source !== "openmaptiles" || !isLine(l) || (l.layout && l.layout.visibility === "none")) return;
          if (PERF.labelMode === "major" && /major|primary|trunk|motorway/.test(l.id)) return;
          map.setLayoutProperty(l.id, "visibility", "none");
        });
      } catch (_) {}
    };
    map.on("styledata", hideLineLabels);
  }
  window.__renderCount = 0;
  map.on("render", () => { window.__renderCount++; });

  // Lite mode: hide minor labels/icons (the main cost on the car's CPU). Re-applied after every style change.
  const liteHidden = new Set();
  // While the car stands (speed < 3 km/h for 2 s) minor street names come back; they hide again when moving.
  let detailOn = false, stillSince = 0;
  const applyLite = () => {
    try {
      if (!PERF.lite) return;
      const layers = map.getStyle().layers;
      // The street names that setDetail() shows while standing stay visible. Hiding them here was a render loop: every
      // setLayoutProperty fires "styledata" on the next frame, the handler below re-ran applyLite (hide) + setDetail (show),
      // and MapLibre redrew ~20 times a second at every stop (seen as "render 18-22/s" in the car HUD, v3.10.46).
      const shown = detailOn ? new Set(window.MapGL.pickLiteDetail(layers, "openmaptiles")) : null;
      window.MapGL.pickLiteHidden(layers, "openmaptiles").forEach((id) => {
        if (id === "housenumber") return; // keep house numbers visible in Lite mode
        if (shown && shown.has(id)) return;
        if (map.getLayoutProperty(id, "visibility") !== "none") { liteHidden.add(id); map.setLayoutProperty(id, "visibility", "none"); }
      });
    } catch (_) {}
  };
  window.__setLite = (on, persist) => {
    PERF.lite = !!on;
    if (persist) { try { sessionStorage.setItem("lite", on ? "1" : "0"); } catch (_) {} }
    try { hnOn = null; } catch (_) {}
    if (on) applyLite();
    else { detailOn = false; liteHidden.forEach((id) => { try { map.setLayoutProperty(id, "visibility", "visible"); } catch (_) {} }); liteHidden.clear(); }
  };
  const setDetail = (on) => {
    if (on === detailOn || !PERF.lite) return;
    detailOn = on;
    try {
      // House numbers are NOT toggled here: they follow the city driving watcher below.
      window.MapGL.pickLiteDetail(map.getStyle().layers, "openmaptiles").filter((id) => id !== "housenumber")
        .forEach((id) => map.setLayoutProperty(id, "visibility", on ? "visible" : "none"));
    } catch (_) {}
  };
  setInterval(() => {
    if (!PERF.lite || window.__mainMapPaused) return;   // v3.10.137 (perf audit Q3): nothing to do under the Google map
    if (currentSpeedKmh < 3) { if (!stillSince) stillSince = Date.now(); if (Date.now() - stillSince > 2000) setDetail(true); }
    else { stillSince = 0; setDetail(false); }
  }, 500);
  map.on("styledata", () => { applyLite(); if (detailOn) { detailOn = false; setDetail(true); } hnOn = null; });
  // House numbers: visible while driving in the city (speed up to 75 km/h) and while standing/crawling.
  // Hides only at highway speeds (> 75 km/h) to conserve resources where house numbers do not exist.
  let hnOn = null;
  setInterval(() => {
    if (window.__mainMapPaused) return;   // v3.10.137 (perf audit Q3): our map is hidden under Google; checked again when it shows
    const want = currentSpeedKmh <= 75;
    if (want === hnOn) return;
    hnOn = want;
    try { if (map.getLayer("housenumber")) map.setLayoutProperty("housenumber", "visibility", want ? "visible" : "none"); } catch (_) { hnOn = null; }
  }, 700);
  if (PERF.liteAuto && !PERF.lite) {
    const gov = new window.MapGL.LiteGovernor({ minFps: 6, need: 5 });
    let lastCount = 0, lastT = performance.now();
    setInterval(() => {
      const now = performance.now(), fps = (window.__renderCount - lastCount) * 1000 / (now - lastT);
      lastCount = window.__renderCount; lastT = now;
      if (window.__mainMapPaused) return;   // Google mode on top: 0 fps is on purpose, not a slow car
      if (gov.sample(fps, currentSpeedKmh > 3)) window.__setLite(true, true);
    }, 1000);
  }
  // Stage 2 (no driver action needed): Lite is on and the map is still below 8 fps for 8 moving seconds -> flat map (pitch 0).
  if (PERF.liteAuto && PERF.pitch == null && MAP_HEADING_PITCH > 0) {
    const gov2 = new window.MapGL.LiteGovernor({ minFps: 8, need: 8 });
    let c2 = 0, t2 = performance.now();
    const iv2 = setInterval(() => {
      const now = performance.now(), fps = (window.__renderCount - c2) * 1000 / (now - t2);
      c2 = window.__renderCount; t2 = now;
      if (!PERF.lite || window.__mainMapPaused) return;   // only after stage 1; never while Google mode covers the map
      if (gov2.sample(fps, currentSpeedKmh > 3)) {
        clearInterval(iv2);
        MAP_HEADING_PITCH = 0;
        try { sessionStorage.setItem("flat", "1"); } catch (_) {}
        try { if (mapCamera) { mapCamera.headingPitch = 0; if (typeof mapCamera.recenter === "function") mapCamera.recenter(currentPos, lastKnownValidHeading || currentHeading || 0, 0); } } catch (_) {}
      }
    }, 1000);
  }

  // zoom around the screen centre so a pinch/scroll never fights the follow camera
  try {
    map.scrollZoom.enable({ around: "center" });
    map.touchZoomRotate.enable({ around: "center" });
    map.touchZoomRotate.disableRotation();
  } catch (_) {}

  map.on("click", (e) => {
    const t = e.originalEvent && e.originalEvent.target;
    if (t && t.closest && t.closest(".maplibregl-marker, .maplibregl-popup")) return;   // a pin was tapped, not the map
    if (trafficSignalsEngine && trafficSignalsEngine.handleClick(e)) return;
    handleMapClick({ lat: e.lngLat.lat, lng: e.lngLat.lng });
  });

  // Only genuine gestures of the driver switch to manual mode (programmatic camera moves have no originalEvent and pass followCamera: true)
  map.on("dragstart", (e) => { if (e && e.originalEvent) { setFollowCarMode(false); scheduleFollowResume(); } });
  map.on("dragend", (e) => { if (e && e.originalEvent) scheduleFollowResume(); });
  const manualGesture = (e) => {
    if (e && e.originalEvent && !e.followCamera && currentMapOrientation !== "manual") {
      setMapOrientation("manual");
      setFollowCarMode(false);
      scheduleFollowResume();
    }
  };
  map.on("rotatestart", manualGesture);
  map.on("pitchstart", manualGesture);

  map.on("rotate", () => {
    const needleEl = document.getElementById("compass-needle-svg");
    if (needleEl) needleEl.style.transform = `rotate(${-map.getBearing()}deg)`;
  });

  // vector map health (see fallbackToGoogleRoads)
  map.on("sourcedata", (e) => { if ((e.sourceId === "openmaptiles" || e.sourceId === "osm-raster" || /^carto-/.test(e.sourceId || "")) && e.tile) vectorHealth.tilesOk = true; });
  map.on("error", (e) => {
    if (!vectorHealth.active || vectorHealth.tilesOk || currentMapStyle !== "openfreemap") return;
    const msg = String((e && e.error && (e.error.url || e.error.message)) || "");
    if (e.sourceId === "openmaptiles" || msg.includes("openfreemap")) {
      vectorHealth.errors++;
      if (vectorHealth.errors >= 6) { vectorHealth.active = false; fallbackToGoogleRoads("ვერ ჩაიტვირთა"); }
    }
  });

  createVehiclePuck();

  mapCamera = new window.MapGL.FollowCamera(map, Object.assign({ headingPitch: MAP_HEADING_PITCH, onFrame: onCameraFrame },
    CAM_GPU ? { gpu: { el: document.getElementById("map"), renderEveryMs: GPU_MS, maxAngle: 12 }, minFrameMs: 16, padTopFraction: 0.30 / GPU_OVERSCAN } : {},
    CAM_FPS ? { minFrameMs: 1000 / CAM_FPS } : {}));
  mapCamera.setMode(currentMapOrientation);
  mapCamera.setFix({ lng: currentPos.lng, lat: currentPos.lat, headingDeg: lastKnownValidHeading || currentHeading || 0, speedMs: 0 });
  window.mapCamera = mapCamera;
  // Google mode (gmap.js) covers this map: stop its camera frames so the MCU2 renders one map, not two.
  window.__mainMapPaused = false;
  window.__setMainMapPaused = (on) => {
    window.__mainMapPaused = !!on;
    try { if (window.routingEngine && window.routingEngine.setMapHidden) window.routingEngine.setMapHidden(on); } catch (_) {}
    if (on) mapCamera.pause();
    else { mapCamera.resume(); try { map.resize(); } catch (_) {} }
  };
  // a route preview (fitBounds) must not be pulled back to the car, and our follow padding must not add to its padding
  window.onBeforeRouteFit = () => { setFollowCarMode(false); mapCamera.clearPadding(); };

  updateOrientationUI();
}

// After the driver pans the map and lets go, the camera returns to the car by itself (Waze/Google behaviour).
// Not while a route preview is open (the driver is looking at the whole route).
const FOLLOW_RESUME_MS = 8000;
let followResumeTimer = null;
function scheduleFollowResume() {
  clearTimeout(followResumeTimer);
  followResumeTimer = setTimeout(() => {
    followResumeTimer = null;
    if (!isFollowCar && !pendingDestination) recenterOnCar();
  }, FOLLOW_RESUME_MS);
}

function createVehiclePuck() {
  const carEl = document.createElement("div");
  carEl.className = "tesla-car-marker-container";
  carEl.style.cursor = "pointer";
  carEl.title = "მანქანის ცენტრირება";
  carEl.addEventListener("click", (e) => {
    e.stopPropagation();
    recenterOnCar();
  });
  carEl.innerHTML = `
    <div class="car-heading-cone" id="car-cone"></div>
    <svg class="tesla-car-icon-body nav-arrow-body" id="car-svg-icon" viewBox="0 0 36 36" width="36" height="36">
      <defs>
        <linearGradient id="navArrowGrad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#ff473a"/>
          <stop offset="100%" stop-color="#cc1a1a"/>
        </linearGradient>
      </defs>
      <path d="M18 3.5 L31.5 30 L18 23.5 L4.5 30 Z"
            fill="url(#navArrowGrad)"
            stroke="#ffffff"
            stroke-width="2.6"
            stroke-linejoin="round"
            stroke-linecap="round"/>
    </svg>
  `;

  carMarker = new maplibregl.Marker({
    element: carEl,
    anchor: "center",
    rotationAlignment: "viewport",
    pitchAlignment: "viewport"
  })
    .setLngLat([currentPos.lng, currentPos.lat])
    .addTo(map);

  window.carMarker = carMarker;
}

/** Called by the follow camera every frame: moves the car pin and turns the arrow. */
function onCameraFrame(f) {
  if (!carMarker) return;
  carMarker.setLngLat([f.lng, f.lat]);
  if (!cachedCarIconEl || !cachedCarIconEl.isConnected) {
    const el = carMarker.getElement();
    cachedCarIconEl = el ? el.querySelector(".tesla-car-icon-body") : null;
  }
  if (!cachedCarIconEl) return;
  const heading = f.headingDeg != null && isFinite(f.headingDeg) ? f.headingDeg : continuousHeading;
  let rot;
  // GPU camera: the icon is drawn in the last rendered picture, which the compositor then turns to the live bearing
  const drawnBearing = CAM_GPU && mapCamera && mapCamera._gpuR ? mapCamera._gpuR.bearing : f.bearing;
  if (currentMapOrientation === "heading-up") rot = window.MapGL.shortestDelta(heading, drawnBearing);   // road ahead is UP
  else if (currentMapOrientation === "north-up") rot = window.MapGL.normDeg(heading);
  else rot = window.MapGL.shortestDelta(heading, map.getBearing());
  cachedCarIconEl.style.transform = `rotate(${rot.toFixed(1)}deg)`;
}

function createDestMarker(lngLat) {
  const wrap = document.createElement("div");
  wrap.className = "dest-marker-wrap";
  wrap.innerHTML = `
    <div class="dest-custom-icon">
      <svg viewBox="0 0 24 24" width="38" height="38" fill="#e82127" style="filter: drop-shadow(0 3px 6px rgba(0,0,0,0.6));">
        <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/>
      </svg>
    </div>`;
  return new maplibregl.Marker({ element: wrap, anchor: "bottom", rotationAlignment: "viewport", pitchAlignment: "viewport" })
    .setLngLat(lngLat);
}

function removeDestMarker() {
  if (destMarker) {
    destMarker.remove();
    destMarker = null;
  }
}

function setMapOrientation(mode) {
  currentMapOrientation = mode;
  try { localStorage.setItem("tesla_nav_map_orientation", mode); } catch (_) {}
  if (mapCamera) { mapCamera.syncFromMap(); mapCamera.setMode(mode); }
  updateOrientationUI();
}

// Map Style Switcher: OpenFreeMap (vector), Google Roads, Google Satellite
function setMapStyle(styleKey, opts = {}) {
  if (!MAP_STYLE_KEYS.includes(styleKey)) styleKey = "openfreemap";
  currentMapStyle = styleKey;
  if (opts.persist !== false) localStorage.setItem("tesla_nav_map_style", styleKey);

  applyMapStyle(styleKey);

  document.body.classList.remove("map-style-openfreemap", "map-style-google-roads", "map-style-google-sat");
  document.body.classList.add(`map-style-${styleKey}`);
  document.querySelectorAll(".map-style-opt").forEach(opt => {
    opt.classList.toggle("active", opt.dataset.style === styleKey);
  });
}

// Global Night Mode (1-Click Dark/Light Toggle for ALL maps)
// Default to Day Mode (clean, authentic Google Maps daylight appearance)
let isNightMode = false;
localStorage.setItem("tesla_nav_night_mode", "false");

function toggleNightMode() {
  applyNightMode(!isNightMode);
  // v3.10.155: a manual choice; drive-extras.js auto night keeps it (also across reloads) until the next sunset / sunrise
  try { localStorage.setItem("tesla_nav_night_manual", JSON.stringify({ night: isNightMode, at: Date.now() })); } catch (_) {}
  showToast(isNightMode ? "🌙 ღამის რეჟიმი ჩართულია" : "☀️ დღის რეჟიმი ჩართულია", "info", 1800);
}
window.toggleNightMode = toggleNightMode; // the Google mode panel has its own 🌙 button

function applyNightMode(enable) {
  const nightChanged = isNightMode !== enable;
  isNightMode = enable;
  window.__night = enable;
  localStorage.setItem("tesla_nav_night_mode", isNightMode ? "true" : "false");
  // Tesla look has its own dark palette: rebuild the style instead of filtering the canvas
  // (patched in place: a full setStyle rebuild blanks the map and freezes the car's browser)
  if (MAP_RASTER && nightChanged && map && currentMapStyle === "openfreemap") {
    try {
      if (map.getLayer("carto-day-layer")) { map.setLayoutProperty("carto-day-layer", "visibility", enable ? "none" : "visible"); map.setLayoutProperty("carto-night-layer", "visibility", enable ? "visible" : "none"); }
      if (map.getLayer("street-names-layer")) for (const [k, v] of Object.entries(streetNamePaint(enable))) map.setPaintProperty("street-names-layer", k, v);
    } catch (_) {}
    try { if (map.getLayer("osm-raster-layer")) for (const [k, v] of Object.entries(rasterPaint(enable))) map.setPaintProperty("osm-raster-layer", k, v); } catch (_) {}
  } else if (TESLA_LOOK && nightChanged && map && currentMapStyle === "openfreemap") {
    let patched = false;
    try {
      if (window.__teslaBase && map.isStyleLoaded()) {
        for (const c of window.TeslaStyle.diff(window.__teslaBase, !enable, enable, window.__lookMode)) {
          if (map.getLayer(c.id)) map.setPaintProperty(c.id, c.prop, c.value);
        }
        patched = true;
      }
    } catch (e) { console.warn("night paint patch failed, rebuilding:", e); }
    if (!patched) applyMapStyle(currentMapStyle);
  }
  document.body.classList.toggle("night-mode-active", isNightMode);

  const btnNight = document.getElementById("btn-toggle-night");
  const iconSvg = document.getElementById("night-icon-svg");
  const tooltipText = document.getElementById("night-tooltip-text");

  if (btnNight) {
    btnNight.classList.toggle("night-active", isNightMode);
  }
  if (tooltipText) {
    tooltipText.textContent = isNightMode ? "დღის რეჟიმი" : "ღამის რეჟიმი";
  }
  if (iconSvg) {
    if (isNightMode) {
      iconSvg.setAttribute("fill", "none");
      iconSvg.innerHTML = `
        <circle cx="12" cy="12" r="5" stroke="currentColor" stroke-width="2" fill="currentColor"/>
        <line x1="12" y1="1" x2="12" y2="3" stroke="currentColor" stroke-width="2"/>
        <line x1="12" y1="21" x2="12" y2="23" stroke="currentColor" stroke-width="2"/>
        <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" stroke="currentColor" stroke-width="2"/>
        <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" stroke="currentColor" stroke-width="2"/>
        <line x1="1" y1="12" x2="3" y2="12" stroke="currentColor" stroke-width="2"/>
        <line x1="21" y1="12" x2="23" y2="12" stroke="currentColor" stroke-width="2"/>
        <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" stroke="currentColor" stroke-width="2"/>
        <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" stroke="currentColor" stroke-width="2"/>
      `;
    } else {
      iconSvg.setAttribute("fill", "currentColor");
      iconSvg.innerHTML = `<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>`;
    }
  }
}

function initSubsystems() {
  try { speechAssistant = new SpeechAssistant(); window.speechAssistant = speechAssistant; } catch (e) { console.warn("speechAssistant init notice:", e); }
  try { batteryEngine = new BatteryEngine(); window.batteryEngine = batteryEngine; } catch (e) { console.warn("batteryEngine init notice:", e); }
  try { weatherEngine = new WeatherEngine(); window.weatherEngine = weatherEngine; } catch (e) { console.warn("weatherEngine init notice:", e); }
  try { camerasEngine = new SpeedCamerasEngine({ autoLoad: false }); window.camerasEngine = camerasEngine; afterFirstPicture(() => camerasEngine.load()); } catch (e) { console.warn("camerasEngine init notice:", e); }
  try { trafficSignalsEngine = new TrafficSignalsEngine(map, true); window.trafficSignalsEngine = trafficSignalsEngine; } catch (e) { console.warn("trafficSignalsEngine init notice:", e); }
  try { trafficEngine = new TrafficEngine(map, true); window.trafficEngine = trafficEngine; } catch (e) { console.warn("trafficEngine init notice:", e); }
  try {
    chargersEngine = new ChargersEngine(map, (chargerData) => {
      // "მარშრუტი" from the list while Google mode is open: the traffic route is built there, not on the hidden map
      if (window.GMapMode && window.GMapMode.isOpen()) { window.GMapMode.openWithDestination({ lat: chargerData.lat, lng: chargerData.lng, name: chargerData.name || "EV დამტენი", address: chargerData.address || "" }); return; }
      prepareRoutePreview(chargerData, chargerData.name || "EV დამტენი სადგური", chargerData.address || "ელექტრომობილის დამტენი");
    }, false, { later: afterFirstPicture });   // map markers are OFF by default: chargers live in the list drawer (dock button); the bolt button still shows them on the map
    window.chargersEngine = chargersEngine;
  } catch (e) { console.warn("chargersEngine init notice:", e); }

  try {
    routingEngine = new RoutingEngine(map, trafficEngine, trafficSignalsEngine, speechAssistant, batteryEngine);
    window.routingEngine = routingEngine;
  } catch (e) { console.warn("routingEngine init notice:", e); }

  try {
    speedLimitEngine = new SpeedLimitEngine(routingEngine);
    window.speedLimitEngine = speedLimitEngine;
    afterFirstPicture(() => speedLimitEngine.update(currentPos.lat, currentPos.lng, currentSpeedKmh));
  } catch (e) { console.warn("speedLimitEngine init notice:", e); }

  // Initial battery stats render
  if (batteryEngine) {
    updateBatteryUI(batteryEngine.getStats());
    batteryEngine.onBatteryChange = (stats) => {
      updateBatteryUI(stats);
      // v3.10.160 (104): the driver corrected the % during a trip: the arrival % moves by the same amount (it stayed frozen)
      const bi = routingEngine && routingEngine.activeRoute && routingEngine.activeRoute.batteryImpact;
      if (bi && isFinite(bi.arrivalSoC) && isFinite(bi.startSoC) && stats && isFinite(stats.currentSoC) && stats.currentSoC !== bi.startSoC) {
        bi.arrivalSoC = Math.round(bi.arrivalSoC + stats.currentSoC - bi.startSoC);
        bi.startSoC = stats.currentSoC;
        if (window.BatteryEngine && window.BatteryEngine.statusOf) bi.status = window.BatteryEngine.statusOf(bi.arrivalSoC);
        const pa = document.getElementById("preview-battery-arrival");
        if (pa && !routingEngine.isNavigating) pa.textContent = "🔋 ჩასვლისას: ~" + bi.arrivalSoC + "% (შეფასება)";
      }
    };
  }

  // Cached DOM elements & dirty-checking states for 60 FPS HUD rendering
  const navHudEl = document.getElementById("nav-hud");
  const maneuverDistEl = document.getElementById("maneuver-dist");
  const maneuverInstEl = document.getElementById("maneuver-instruction");
  const maneuverStreetEl = document.getElementById("maneuver-street");
  const maneuverIconEl = document.getElementById("maneuver-icon-container");
  const laneContainer = document.getElementById("hud-lane-guidance");

  const lastManeuverState = {
    dist: "",
    instruction: "",
    street: "",
    icon: "",
    lanesKey: ""
  };

  const summaryDistEl = document.getElementById("summary-dist");
  const summaryTimeEl = document.getElementById("summary-time");
  const summaryEtaEl = document.getElementById("summary-eta");
  const bRow = document.getElementById("hud-battery-row");
  const kwhEl = document.getElementById("hud-battery-kwh");
  const arrivalEl = document.getElementById("hud-battery-arrival");

  const lastSummaryState = {
    dist: "",
    time: "",
    eta: "",
    batteryKey: ""
  };

  // Setup Routing Engine Callbacks
  routingEngine.onManeuverUpdate = (data) => {
    if (navHudEl && !navHudEl.classList.contains("active")) {
      navHudEl.classList.add("active");
    }
    if (data.distanceStr !== lastManeuverState.dist && maneuverDistEl) {
      maneuverDistEl.textContent = data.distanceStr;
      lastManeuverState.dist = data.distanceStr;
    }
    if (data.instruction !== lastManeuverState.instruction && maneuverInstEl) {
      maneuverInstEl.textContent = data.instruction;
      lastManeuverState.instruction = data.instruction;
    }
    if (data.streetName !== lastManeuverState.street && maneuverStreetEl) {
      maneuverStreetEl.textContent = data.streetName;
      lastManeuverState.street = data.streetName;
    }
    const iconKey = (data.maneuver || "") + "|" + data.icon;
    if (iconKey !== lastManeuverState.icon && maneuverIconEl) {
      maneuverIconEl.innerHTML = turnIconSvg(data.maneuver) || MANEUVER_ICONS[data.icon] || MANEUVER_ICONS["straight"];
      lastManeuverState.icon = iconKey;
    }

    // v3.10.157 (61): "turn now": under 150 m (300 m above 70 km/h) the card is brighter, the street line gives way to a bar that
    // empties towards the turn (set once per GPS fix, no animation)
    if (navHudEl) {
      const NE = window.NavExtras, lim = NE && NE.turnNowM ? NE.turnNowM(data.kmh || 0) : 150;
      const now = isFinite(data.distM) && data.distM <= lim && !/straight/.test(data.icon || "");
      if (navHudEl.classList.contains("turn-now") !== now) navHudEl.classList.toggle("turn-now", now);
      if (now) {
        let bar = document.getElementById("turn-now-bar");
        if (!bar) { bar = document.createElement("div"); bar.id = "turn-now-bar"; bar.className = "turn-now-bar"; bar.innerHTML = "<i></i>"; const row = navHudEl.querySelector(".maneuver-text-box"); if (row) row.appendChild(bar); }
        const f = Math.max(0, Math.min(1, data.distM / lim));
        if (bar.firstChild) bar.firstChild.style.transform = "scaleX(" + f.toFixed(2) + ")";
      }
    }
    // v3.10.157 (66): the next turn in the header of an open window (settings / phone), which covers the turn card
    {
      const chip = (data.distanceStr || "") + " " + (data.instruction || "");
      document.querySelectorAll(".modal-nav-chip").forEach((el) => { if (el.textContent !== chip) el.textContent = chip; if (el.hidden) el.hidden = false; });
    }

    // Render Lane Guidance with dirty check
    if (laneContainer) {
      const lanesKey = JSON.stringify(data.lanes || []);
      if (lanesKey !== lastManeuverState.lanesKey) {
        lastManeuverState.lanesKey = lanesKey;
        if (data.lanes && data.lanes.length > 0) {
          laneContainer.style.display = "flex";
          laneContainer.innerHTML = data.lanes.map(l =>
            `<div class="lane-arrow ${l.recommended ? 'recommended' : ''}">${l.arrow}</div>`
          ).join("");
        } else {
          laneContainer.style.display = "none";
        }
      }
    }
  };

  routingEngine.onRouteSelected = (route) => {
    // The user tapped another route in the preview: refresh the card numbers
    if (pendingDestination) fillPreviewCard(route, pendingDestination.title, pendingDestination.address);
  };
  routingEngine.onSummaryUpdate = (summary) => {
    const distStr = `${summary.distanceKm} კმ`;
    const timeStr = `${summary.durationMin} წთ`;
    if (distStr !== lastSummaryState.dist && summaryDistEl) {
      summaryDistEl.textContent = distStr;
      lastSummaryState.dist = distStr;
    }
    if (timeStr !== lastSummaryState.time && summaryTimeEl) {
      summaryTimeEl.textContent = timeStr;
      lastSummaryState.time = timeStr;
    }
    if (summary.etaStr !== lastSummaryState.eta && summaryEtaEl) {
      summaryEtaEl.textContent = summary.etaStr;
      lastSummaryState.eta = summary.etaStr;
    }

    // Update Battery Consumption & Arrival SoC with dirty check
    if (summary.batteryImpact) {
      const bKey = `${summary.batteryImpact.energyKwh}_${summary.batteryImpact.arrivalSoC}_${summary.batteryImpact.status}`;
      if (bKey !== lastSummaryState.batteryKey) {
        lastSummaryState.batteryKey = bKey;
        if (bRow) {
          bRow.style.display = "flex";
          bRow.className = `hud-battery-row ${summary.batteryImpact.status}`;
        }
        if (kwhEl) kwhEl.textContent = `⚡ ~${summary.batteryImpact.energyKwh} kWh`;
        if (arrivalEl) arrivalEl.textContent = `🔋 ჩასვლა: ~${summary.batteryImpact.arrivalSoC}% (შეფასება)`;
      }
    }
  };

  routingEngine.onViaDone = () => {   // v3.10.156: a reached stop is not restored after a reload
    if (routingEngine.activeRoute) saveActiveRouteState(routingEngine.activeRoute.destination, routingEngine.activeRoute.destName);
  };
  routingEngine.onPositionUpdate = (state) => {
    updateVehicleMarker(state.pos.lat, state.pos.lng, state.heading, state.speed);

    // Save active route state for auto-resume
    if (routingEngine && routingEngine.activeRoute) {
      saveActiveRouteState(routingEngine.activeRoute.destination, routingEngine.activeRoute.destName);
    }

    // Traffic signal alert banner
    const alertBanner = document.getElementById("traffic-signal-alert");
    if (state.signalAhead) {
      alertBanner.classList.add("active");
      document.getElementById("signal-alert-text").textContent = `🚦 შუქნიშანი ${state.signalAhead.distanceMeters} მეტრში`;
    } else {
      alertBanner.classList.remove("active");
    }
  };

  routingEngine.onArrival = () => {
    clearActiveRouteState();
    document.getElementById("maneuver-instruction").textContent = "მიხვედით დანიშნულების ადგილზე!";
    document.getElementById("maneuver-dist").textContent = "0 მ";
    document.getElementById("maneuver-icon-container").innerHTML = MANEUVER_ICONS["arrive"];
    setTimeout(() => {
      cancelNavigation();
    }, 8000);
  };
}

// Update Top Battery Chip UI
function updateBatteryUI(stats) {
  const socEl = document.getElementById("top-battery-soc");
  const rangeEl = document.getElementById("top-battery-range");
  // AUDIT FIX: SoC is manually entered (not read from the car) -> label as such
  if (socEl) socEl.textContent = `${stats.currentSoC}% ✎`;
  if (rangeEl) rangeEl.textContent = `≈${stats.remainingRangeKm} კმ`;
}

// Geolocation GPS & Live Weather Fetch
// Speed cameras (v3.10.54, OSM): a badge next to the speedometer (it stays visible in Google mode) and one prompt per camera.
// Nothing is drawn on the map (the v3.10.19 layer cost frames on the MCU2).
function checkSpeedCameras(pos, speedKmh) {
  const badge = document.getElementById("camera-badge");
  if (!camerasEngine || !badge) return;
  const { hit, announce } = camerasEngine.update(pos, currentHeading, speedKmh);
  const text = window.SpeedCameras.badgeText(hit);
  if (badge.textContent !== text) badge.textContent = text;
  badge.classList.toggle("show", !!hit);
  if (announce && speechAssistant) speechAssistant.speak(window.SpeedCameras.promptText(hit));
}

function initGeolocation() {
  if (!navigator.geolocation) {
    console.warn("Geolocation not supported by browser");
    fetchWeatherForPos(currentPos.lat, currentPos.lng);
    return;
  }

  const gpsBadge = document.getElementById("gps-status-dot");

  if (!navigator.geolocation.__timed) navigator.geolocation.__timed = true, navigator.geolocation.watchPosition = ((orig) => function (ok, err, opts) {
    // v3.10.82: every GPS fix handler is timed (window.__prof.gpsMs) to see how much of the busy time it is
    return orig.call(navigator.geolocation, function (pos) { const t0 = performance.now(); try { return ok(pos); } finally { window.__prof.gpsMs += performance.now() - t0; window.__prof.gpsN++; } }, err, opts);
  })(navigator.geolocation.watchPosition);
  watchSystemStatus(gpsBadge);
  navigator.geolocation.watchPosition(
    (position) => {
      gpsBadge.classList.remove("simulated");
      const coords = position.coords;
      const lat = coords.latitude;
      const lng = coords.longitude;
      // v3.10.157 (68): a fix worse than 60 m or an impossible jump is dropped (10 s at most): no fake reroute, no wasted permit
      if (gpsGuard && !gpsGuard.accept({ t: Date.now(), lat, lng, acc: coords.accuracy })) return;
      window.__lastGpsAt = Date.now();
      const now = performance.now();

      let speed = (typeof coords.speed === "number" && !isNaN(coords.speed) && coords.speed !== null)
        ? Math.round(coords.speed * 3.6)
        : null;

      // Fallback: derive speed from GPS displacement over time if browser didn't supply speed
      if (speed === null && lastGpsPos && lastGpsTime > 0) {
        const dt = (now - lastGpsTime) / 1000;
        if (dt >= 0.4 && dt <= 10) {
          const dM = routingEngine ? routingEngine.haversineMeters(lastGpsPos.lat, lastGpsPos.lng, lat, lng) : 0;
          speed = Math.round((dM / dt) * 3.6);
        } else {
          speed = 0;
        }
      } else if (speed === null) {
        speed = 0;
      }

      const rawHeading = (typeof coords.heading === "number" && isFinite(coords.heading) && coords.heading !== null)
        ? coords.heading
        : null;

      currentPos = { lat, lng };
      window.currentPos = currentPos; // read by gmap.js (Google mode)
      currentSpeedKmh = speed;
      try { const d = (window.__dbg = window.__dbg || { fixes: [] }); d.fixes.push({ t: Date.now(), lat, lng, acc: coords.accuracy, spd: coords.speed, hdg: coords.heading }); if (d.fixes.length > 40) d.fixes.shift(); } catch (_) {}

      updateVehicleMarker(lat, lng, rawHeading, speed, coords.accuracy);
      // v3.10.160 (88): the arrow/camera got the fix above; the checks below run in their own task right after, so the
      // browser can draw a frame in between instead of one long GPS callback
      const fixT = position.timestamp || Date.now(), acc = coords.accuracy;
      const rawKmh = typeof coords.speed === "number" && isFinite(coords.speed) ? coords.speed * 3.6 : speed;
      if (window.__accelHook) window.__accelHook({ t: fixT, kmh: rawKmh, lat, lng });   // v3.10.153 ?accel=1 only: raw speed, fix time stamp
      setTimeout(() => {
        checkSpeedCameras({ lat, lng }, speed);
        if (window.__navFixHook) { try { window.__navFixHook({ t: Date.now(), lat, lng, kmh: speed, acc, rawHdg: rawHeading }); } catch (e) { console.warn("nav extras:", e); } }   // v3.10.157 (69, 70)
        if (window.__tripHook) window.__tripHook({ t: fixT, kmh: speed, lat, lng, acc });   // v3.10.154 trip log (local only)
        fetchWeatherForPos(lat, lng);
      }, 0);

      if (routingEngine && routingEngine.isNavigating) {
        const signalAhead = routingEngine.updateVehiclePosition(currentPos, speed, currentHeading);
        const alertBanner = document.getElementById("traffic-signal-alert");
        if (signalAhead) {
          alertBanner.classList.add("active");
          document.getElementById("signal-alert-text").textContent = `🚦 შუქნიშანი ${signalAhead.distanceMeters} მეტრში`;
        } else {
          alertBanner.classList.remove("active");
        }
      }
    },
    (err) => {
      console.warn("GPS watch position notice:", err.message);
      gpsBadge.classList.add("simulated");
      fetchWeatherForPos(currentPos.lat, currentPos.lng);
    },
    {
      enableHighAccuracy: true,
      maximumAge: 1000,
      timeout: 10000
    }
  );
}

// v3.10.156 (32) tunnel mode: navigating on our map and the GPS goes quiet (a tunnel) while driving 20+ km/h: the arrow keeps moving
// along the route at the last speed, for at most 90 s or 2 km, so turns and the distance count stay right. Ends with the next fix.
let tunnelRun = null;
setInterval(() => {
  try {
    const re = routingEngine;
    if (!re || !re.isNavigating || !window.__lastGpsAt || window.__benchActive) { tunnelRun = null; return; }
    const gap = Date.now() - window.__lastGpsAt;
    if (gap < 3000) { tunnelRun = null; return; }
    if (!tunnelRun) {
      if (!(currentSpeedKmh >= 20) || gap > 10000) return;
      tunnelRun = { t0: window.__lastGpsAt, kmh: currentSpeedKmh, prog0: re.progressMeters(currentPos) };
      showToast("🚇 GPS არ არის: ისარი მარშრუტზე ბოლო სიჩქარით მიდის", "info", 3000);
    }
    const dt = (Date.now() - tunnelRun.t0) / 1000;
    if (dt > 90) { window.__tunnel = false; return; }
    // never past the next maneuver (30 m before it the arrow waits for the GPS: a stop in the tunnel must not skip a turn)
    const next = re.stepRouteDist && re.stepRouteDist[re.currentStepIndex];
    let target = tunnelRun.prog0 + Math.min(2000, tunnelRun.kmh / 3.6 * dt);
    if (isFinite(next) && next > tunnelRun.prog0) target = Math.min(target, next - 30);
    const pt = re.pointAtDistance(Math.max(tunnelRun.prog0, target));
    if (!pt) return;
    window.__tunnel = true;
    updateVehicleMarker(pt.lat, pt.lng, pt.heading, tunnelRun.kmh, null);
    // v3.10.158 (audit #2): a guessed point is not a GPS fix: forget it for the jump filter, or the first real fix after the
    // tunnel looks like a jump, gets 85 % smoothing, and the arrow stayed 95-140 m behind at 60-90 km/h (it never caught up)
    lastGpsPos = null;
    re.deadReckoning = true;   // no arrival / stop "reached" from a guessed position
    try { re.updateVehiclePosition({ lat: pt.lat, lng: pt.lng }, tunnelRun.kmh, pt.heading); } finally { re.deadReckoning = false; }
  } catch (_) {} finally { if (!tunnelRun) window.__tunnel = false; }
}, 1000);

async function fetchWeatherForPos(lat, lng) {
  if (!weatherEngine) return;
  const data = await weatherEngine.fetchWeather(lat, lng);
  if (data) {
    // v3.10.158: called on every fix; write only when the text changes (each write invalidates style on the MCU)
    const wi = document.getElementById("weather-icon"), wt = document.getElementById("weather-temp"), tt = `${data.temp}°C`;
    if (wi.textContent !== data.icon) wi.textContent = data.icon;
    if (wt.textContent !== tt) wt.textContent = tt;
    // v3.10.59: rain / snow within 2 hours, road ice at +3 °C or below (once per episode; the toast shows in Google mode too)
    for (const a of weatherEngine.alertsFor(data)) {
      showToast(({ rain: "🌧️ ", snow: "🌨️ ", wind: "💨 ", fog: "🌫️ " }[a.kind] || "🧊 ") + a.text.replace(/^ყურადღება, /, ""), "info", 6000);
      if (speechAssistant) speechAssistant.speak(a.text);
    }
  }
}

// DOM element caches & dirty-checking state for vehicle updates
let lastRenderedSpeed = -1;
let lastRenderedHeading = -999;
let cachedSpeedValEl = null;
let cachedCarIconEl = null;
let lastGpsPos = null;
let lastGpsTime = 0;
let gpsJumpRun = 0;   // v3.10.158: fixes in a row held back by the jump filter
let savedHeadingAt = 0, savedHeadingVal = 0;   // v3.10.160 (88): last heading written to localStorage
let lastHeadingFixPos = null;
let lastKnownValidHeading = (() => {
  const saved = parseFloat(localStorage.getItem("tesla_nav_saved_heading"));
  return (isFinite(saved) && saved >= 0 && saved <= 360) ? saved : 0;
})();
let continuousHeading = lastKnownValidHeading; // Continuous rotation angle (prevents 359->0 360-spin glitch)
let stationaryCompassHeading = null; // Stationary device compass heading (deviceorientation)
const smoothedVelocityVector = { vx: 0, vy: 0, initialized: false };

function calculateBearing(lat1, lon1, lat2, lon2) {
  const toRad = deg => (deg * Math.PI) / 180;
  const toDeg = rad => (rad * 180) / Math.PI;
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
            Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
  let brng = toDeg(Math.atan2(y, x));
  return (brng + 360) % 360;
}

function shortestAngleDiff(targetDeg, currentDeg) {
  let diff = (targetDeg - currentDeg) % 360;
  if (diff > 180) diff -= 360;
  if (diff < -180) diff += 360;
  return diff;
}

function updateVehicleMarker(lat, lng, headingDeg, speedKmh, accuracyMeters = null) {
  const now = performance.now();

  // GPS Jitter & Impossible Jump Filter (TMap standard)
  if (lastGpsPos && lastGpsTime > 0) {
    const dt = Math.max(0.2, (now - lastGpsTime) / 1000);
    const dMeters = routingEngine ? routingEngine.haversineMeters(lastGpsPos.lat, lastGpsPos.lng, lat, lng) : 0;
    // If impossible speed (> 270 km/h) or crazy glitch, apply heavy smoothing
    // v3.10.158 (audit #2): the smoothed point becomes the next "last" point, so a real jump kept looking like a jump and the
    // lag settled at about 5.7 x the speed per second. A jump that is still there after 3 fixes is real: take the GPS as it is.
    if (!(dMeters / dt > 75 && dMeters > 50)) gpsJumpRun = 0;
    if (dMeters / dt > 75 && dMeters > 50 && gpsJumpRun < 3) {
      gpsJumpRun++;
      lat = lastGpsPos.lat * 0.85 + lat * 0.15;
      lng = lastGpsPos.lng * 0.85 + lng * 0.15;
    } else if (dMeters / dt > 75 && dMeters > 50) {
      gpsJumpRun = 0;
    } else if (dMeters > 0.4) {
      // Gentle smoothing for clean motion (80% new, 20% previous)
      lat = lastGpsPos.lat * 0.20 + lat * 0.80;
      lng = lastGpsPos.lng * 0.20 + lng * 0.80;
    }
  }

  // --- AUTOMOTIVE HEADING & COURSE OVER GROUND (COG) DETERMINATION ---
  const dFromLastGps = (lastGpsPos && routingEngine)
    ? routingEngine.haversineMeters(lastGpsPos.lat, lastGpsPos.lng, lat, lng)
    : 0;
  const isMoving = speedKmh >= 3.5 || dFromLastGps >= 1.8;
  let targetHeading = null;

  // PRIORITY 1: Hardware GNSS Doppler / Gyro Heading
  // In Tesla's Chromium browser or modern smartphones, coords.heading provides
  // satellite Doppler carrier-phase heading with 0.1-0.5 deg precision (zero position jitter).
  const hasHardwareHeading = typeof headingDeg === "number" && isFinite(headingDeg) && headingDeg !== null &&
                             headingDeg >= 0 && headingDeg <= 360;

  if (hasHardwareHeading) {
    // Hardware Doppler or vehicle gyro heading is highly accurate whether moving or stationary!
    targetHeading = headingDeg;
  } else if (isMoving) {
    // PRIORITY 2: Exponentially Smoothed Velocity Vector (EMA)
    // When hardware heading is null/unavailable, filter (vx, vy) displacement
    // rather than computing noisy point-to-point bearing over short distances.
    if (lastGpsPos && lastGpsTime > 0) {
      const dt = Math.max(0.2, Math.min(3.0, (now - lastGpsTime) / 1000));
      const radLat = lat * (Math.PI / 180);
      const kx = 111320 * Math.cos(radLat);
      const ky = 110540;
      const instVx = ((lng - lastGpsPos.lng) * kx) / dt;
      const instVy = ((lat - lastGpsPos.lat) * ky) / dt;
      const instSpeedMps = Math.hypot(instVx, instVy);

      if (instSpeedMps >= 0.8) { // moving at least ~3 km/h
        if (!smoothedVelocityVector.initialized) {
          smoothedVelocityVector.vx = instVx;
          smoothedVelocityVector.vy = instVy;
          smoothedVelocityVector.initialized = true;
        } else {
          // EMA filter: cancels zero-mean lateral GPS noise while tracking forward travel
          smoothedVelocityVector.vx = smoothedVelocityVector.vx * 0.65 + instVx * 0.35;
          smoothedVelocityVector.vy = smoothedVelocityVector.vy * 0.65 + instVy * 0.35;
        }
        targetHeading = (Math.atan2(smoothedVelocityVector.vx, smoothedVelocityVector.vy) * 180 / Math.PI + 360) % 360;
      }
    }

    // Fallback: if smoothed vector still not ready, check displacement over >= 6 meters
    if (targetHeading === null) {
      if (!lastHeadingFixPos) {
        lastHeadingFixPos = { lat, lng, time: now };
      } else {
        const dMetersFromFix = routingEngine
          ? routingEngine.haversineMeters(lastHeadingFixPos.lat, lastHeadingFixPos.lng, lat, lng)
          : 0;
        if (dMetersFromFix >= 6.0) {
          targetHeading = calculateBearing(lastHeadingFixPos.lat, lastHeadingFixPos.lng, lat, lng);
          lastHeadingFixPos = { lat, lng, time: now };
        }
      }
    }
  } else {
    // Stationary mode (< 3.5 km/h) without hardware GNSS heading:
    // If device orientation compass is active, use it! Otherwise freeze heading.
    if (stationaryCompassHeading !== null) {
      targetHeading = stationaryCompassHeading;
    }
    lastHeadingFixPos = { lat, lng, time: now };
    smoothedVelocityVector.initialized = false;
  }

  // PRIORITY 3: Road & Route Alignment (Keep Arrow Straight in Lane)
  const candidateBearing = targetHeading !== null ? targetHeading : lastKnownValidHeading;

  if (candidateBearing !== null) {
    if (routingEngine && routingEngine.isNavigating && !routingEngine.isRerouting && !window.isSimulatingDrive) {
      // CASE A: Active Navigation Route - snap to route segment if aligned within 45 deg
      const routeBearing = routingEngine.getCurrentSegmentBearing ? routingEngine.getCurrentSegmentBearing() : null;
      if (routeBearing !== null) {
        const diffWithRoute = Math.abs(shortestAngleDiff(routeBearing, candidateBearing));
        if (diffWithRoute <= 45) {
          targetHeading = routeBearing;
        }
      }
    } else if (window.speedLimitEngine && typeof window.speedLimitEngine.getRoadBearing === "function") {
      // CASE B: Free Driving Mode (No Active Route) - snap to OSM road / corridor centerline
      // Prevents slanted arrow when cruising down city avenues, expressways or highways
      const roadBearing = window.speedLimitEngine.getRoadBearing(lat, lng, candidateBearing);
      if (roadBearing !== null) {
        targetHeading = roadBearing;
      }
    }
  }

  // Angular interpolation with adaptive shortest-angular-path smoothing
  if (targetHeading !== null) {
    lastKnownValidHeading = targetHeading;
    // v3.10.160 (88): saved only when it turned 5+ degrees or every 10 s (a localStorage write on every fix is a synchronous disk write)
    const hs = Math.round(lastKnownValidHeading), hNow = Date.now();
    if (savedHeadingAt === 0 || hNow - savedHeadingAt > 10000 || Math.abs(shortestAngleDiff(hs, savedHeadingVal)) >= 5) {
      savedHeadingAt = hNow; savedHeadingVal = hs;
      try { localStorage.setItem("tesla_nav_saved_heading", String(hs)); } catch (_) {}
    }
  }
  if (lastKnownValidHeading !== null) {
    const normCur = ((continuousHeading % 360) + 360) % 360;
    const diff = shortestAngleDiff(lastKnownValidHeading, normCur);
    if (lastRenderedHeading === -999) {
      // First fix: snap immediately without slow rotation
      continuousHeading = lastKnownValidHeading;
    } else if (isMoving) {
      // Adaptive smoothing: gentle (0.28) when cruising straight to kill jitter;
      // dynamic (0.55) when turning corners or intersections
      const factor = Math.abs(diff) <= 30 ? 0.28 : 0.55;
      continuousHeading += diff * factor;
    } else if (Math.abs(diff) > 2) {
      // Stationary: smooth towards compass/target heading
      continuousHeading += diff * 0.45;
    }
  }

  currentHeading = Math.round(((continuousHeading % 360) + 360) % 360);

  lastGpsPos = { lat, lng };
  lastGpsTime = now;
  currentPos = { lat, lng };
  window.currentPos = currentPos;
  currentSpeedKmh = speedKmh;
  window.currentSpeedKmhForLock = speedKmh;
  window.hasRealFix = true;

  if (DRIVING_LOCKOUT) {
    const driving = speedKmh > 5;
    const si = document.getElementById("search-input");
    if (si && si.disabled !== driving) {
      si.disabled = driving;
      si.placeholder = driving ? "🚫 ძებნა მოძრაობისას გამორთულია" : "მოძებნეთ მისამართი ან ობიექტი...";
    }
  }

  // The follow camera (map-gl.js) glides the car pin and the camera between the 1 Hz GPS fixes
  lastRenderedHeading = Math.round(continuousHeading);
  if (mapCamera) {
    // lastKnownValidHeading = GNSS heading snapped to the route/road. The camera does its own smoothing, so it
    // gets this (not continuousHeading, which is already smoothed per fix and would make turns lag by seconds).
    mapCamera.setFix({ lng, lat, headingDeg: lastKnownValidHeading, speedMs: speedKmh / 3.6 });
  }
  // v3.10.160 (85): `t` = when the fix arrived; gmap.js starts its glide from that time (it used to stamp the 250 ms poll time: a 0-3.5 m surge each second)
  if (!window.__benchActive) {
    window.__carFix = { lat, lng, headingDeg: lastKnownValidHeading, speedMs: speedKmh / 3.6, t: now }; // Google mode (gmap.js) glides its arrow from this; the rotation test feeds it meanwhile
    if (typeof window.__onCarFix === "function") { try { window.__onCarFix(); } catch (e) { console.warn("gmap fix:", e); } }
  }

  // Dirty check: only update DOM textContent when speed actually changes
  if (speedKmh !== lastRenderedSpeed) {
    if (!cachedSpeedValEl) cachedSpeedValEl = document.getElementById("speed-val");
    if (cachedSpeedValEl) cachedSpeedValEl.textContent = speedKmh;
    lastRenderedSpeed = speedKmh;
  }

  // Dynamic Road Speed Limit & Overspeed Alert
  if (window.speedLimitEngine && !startupQuiet && !window.__tunnel) {   // v3.10.158: no limit check / alarm at a guessed tunnel point   // v3.10.144 (Q4): no Overpass fetch before Google's first picture
    window.speedLimitEngine.update(lat, lng, speedKmh, currentHeading);
  }

  // GPS Accuracy status update
  if (accuracyMeters != null) {
    updateGpsStatusQuality(accuracyMeters);
  }

}

/**
 * v3.10.107 (EU HMI principles, ESoP: the driver sees when the system is not working): a GPS that stopped while the car was
 * moving (tunnel, garage, the browser lost the permission) turns the dot red with a toast; no internet shows 📵 with a toast.
 * Only after a real fix and at > 5 km/h, because a parked car may get no new fixes at all.
 */
const GPS_LOST_MS = 15000;
function gpsLost(lastFixAt, now, lastSpeedKmh, simulated) {
  return !!lastFixAt && !simulated && lastSpeedKmh > 5 && now - lastFixAt > GPS_LOST_MS;
}
const GPS_STALE_MS = 5000;   // v3.10.157 (62): the turn card's numbers fade with a "~" when the position is older than this
const gpsGuard = window.NavExtras && window.NavExtras.createGpsGuard && !/[?&]gpsguard=0(&|$)/.test(location.search) ? window.NavExtras.createGpsGuard() : null;
function watchSystemStatus(dot) {
  let lostShown = false, staleShown = false;
  setInterval(() => {
    const stale = !!window.__lastGpsAt && !dot.classList.contains("simulated") && (window.currentSpeedKmhForLock || 0) > 5 && Date.now() - window.__lastGpsAt > GPS_STALE_MS;
    if (stale !== staleShown) { staleShown = stale; document.documentElement.classList.toggle("gps-stale", stale); }
    const lost = gpsLost(window.__lastGpsAt, Date.now(), window.currentSpeedKmhForLock || 0, dot.classList.contains("simulated"));
    if (lost === lostShown) return;
    lostShown = lost;
    dot.classList.toggle("gps-lost", lost);
    if (lost) { dot.title = "GPS სიგნალი დაკარგულია"; showToast("📡 GPS სიგნალი დაიკარგა: მდებარეობა არ ახლდება", "warning", 6000); }
    else showToast("📡 GPS სიგნალი აღდგა", "info", 2500);
  }, 2000);
  const net = (on) => {
    const el = document.getElementById("net-offline");
    if (el) el.hidden = on;
    showToast(on ? "🌐 ინტერნეტი აღდგა" : "📵 ინტერნეტი გაითიშა: რუკა და მარშრუტი არ განახლდება", on ? "info" : "warning", on ? 2500 : 6000);
  };
  window.addEventListener("offline", () => net(false));
  window.addEventListener("online", () => net(true));
  if (navigator.onLine === false) { const el = document.getElementById("net-offline"); if (el) el.hidden = false; }
}

let gpsQualityShown = "";   // v3.10.160 (88): the dot's classes change only when the level changes, not on every fix
function updateGpsStatusQuality(accuracyMeters) {
  const dot = document.getElementById("gps-status-dot");
  if (!dot) return;
  const lvl = accuracyMeters <= 8 ? "gps-exact" : (accuracyMeters <= 20 ? "gps-good" : "gps-weak");
  if (lvl === gpsQualityShown && dot.classList.contains(lvl) && !dot.classList.contains("simulated")) return;
  gpsQualityShown = lvl;
  dot.classList.remove("simulated", "gps-weak", "gps-good", "gps-exact");
  if (accuracyMeters <= 8) {
    dot.classList.add("gps-exact");
    dot.title = `GPS: ზუსტი (±${Math.round(accuracyMeters)} მ)`;
  } else if (accuracyMeters <= 20) {
    dot.classList.add("gps-good");
    dot.title = `GPS: მისაღები (±${Math.round(accuracyMeters)} მ)`;
  } else {
    dot.classList.add("gps-weak");
    dot.title = `GPS: სუსტი (±${Math.round(accuracyMeters)} მ)`;
  }
}

function setFollowCarMode(enabled) {
  isFollowCar = !!enabled;
  if (isFollowCar) { clearTimeout(followResumeTimer); followResumeTimer = null; }
  const btn = document.getElementById("btn-follow-car");
  if (btn) btn.classList.toggle("active", isFollowCar);
  if (mapCamera) {
    mapCamera.setFollowing(isFollowCar);
  }
}

function recenterOnCar() {
  clearTimeout(followResumeTimer);
  followResumeTimer = null;
  setFollowCarMode(true);
  if (currentMapOrientation === "manual") {
    setMapOrientation("heading-up");
  }
  const headingUp = currentMapOrientation === "heading-up";
  const targetBearing = headingUp ? (lastKnownValidHeading || currentHeading || 0) : 0;
  const targetPitch = headingUp ? MAP_HEADING_PITCH : 0;

  if (mapCamera && typeof mapCamera.recenter === "function") {
    mapCamera.recenter(currentPos, targetBearing, targetPitch);
  } else if (map) {
    const h = map.getContainer ? map.getContainer().clientHeight : window.innerHeight;
    const padTop = headingUp ? Math.round(h * 0.30) : 0;
    if (map.easeTo) {
      map.easeTo({
        center: [currentPos.lng, currentPos.lat],
        bearing: targetBearing,
        pitch: targetPitch,
        padding: { top: padTop, bottom: 0, left: 0, right: 0 },
        duration: 400
      });
    } else if (map.jumpTo) {
      map.jumpTo({
        center: [currentPos.lng, currentPos.lat],
        bearing: targetBearing,
        pitch: targetPitch,
        padding: { top: padTop, bottom: 0, left: 0, right: 0 }
      }, { followCamera: true });
    }
  }

  showToast("🎯 მანქანის ცენტრირება", "info", 1500);
}

function toggleMapOrientation() {
  if (currentMapOrientation === "heading-up") {
    setMapOrientation("north-up");
    showToast("🧭 ჩრდილოეთის რეჟიმი (North-Up)", "info", 1800);
  } else {
    setMapOrientation("heading-up");
    showToast("🧭 კურსის რეჟიმი (Heading-Up)", "info", 1800);
  }
  setFollowCarMode(true);
}

function updateOrientationUI() {
  const btn = document.getElementById("btn-map-orientation");
  const tip = document.getElementById("orientation-tooltip");
  if (!btn) return;

  btn.classList.remove("manual-active");
  document.body.classList.remove("orientation-north-up", "orientation-heading-up", "orientation-manual");

  if (currentMapOrientation === "manual") {
    btn.classList.add("manual-active");
    btn.classList.remove("active");
    document.body.classList.add("orientation-manual");
    if (tip) tip.textContent = "დააჭირეთ კურსზე (Heading-Up) დასაბრუნებლად";
  } else if (currentMapOrientation === "north-up") {
    btn.classList.remove("active");
    document.body.classList.add("orientation-north-up");
    if (tip) tip.textContent = "ჩრდილოეთის რეჟიმი (North-Up)";
  } else {
    currentMapOrientation = "heading-up";
    btn.classList.add("active");
    document.body.classList.add("orientation-heading-up");
  }
}

// 1-Tap 180-Degree Quick Inversion for Parked Vehicle Orientation Ambiguity
function flipVehicleHeading180() {
  const newHeading = Math.round(((continuousHeading + 180) % 360 + 360) % 360);
  continuousHeading += 180;
  lastKnownValidHeading = newHeading;
  currentHeading = newHeading;
  try {
    localStorage.setItem("tesla_nav_saved_heading", String(currentHeading));
  } catch (_) {}

  // The follow camera turns the arrow and the map smoothly
  if (mapCamera) {
    lastRenderedHeading = Math.round(continuousHeading);
    mapCamera.setFix({ lng: currentPos.lng, lat: currentPos.lat, headingDeg: lastKnownValidHeading, speedMs: 0 });
  }

  showToast(`🔄 მიმართულება შებრუნდა 180°-ით (${currentHeading}°)`, "info", 2000);
}
window.flipVehicleHeading180 = flipVehicleHeading180;

// Device Orientation Compass Fallback for Stationary Orientation
function initCompassSensor() {
  if (typeof window === "undefined") return;

  const handleOrientation = (e) => {
    // 1. webkitCompassHeading (iOS Safari / modern Chromium)
    if (typeof e.webkitCompassHeading === "number" && isFinite(e.webkitCompassHeading)) {
      stationaryCompassHeading = (e.webkitCompassHeading + 360) % 360;
      return;
    }
    // 2. W3C deviceorientationabsolute or alpha with absolute=true
    if (e.absolute === true && typeof e.alpha === "number" && isFinite(e.alpha)) {
      stationaryCompassHeading = (360 - e.alpha + 360) % 360;
    }
  };

  try {
    if ("ondeviceorientationabsolute" in window) {
      window.addEventListener("deviceorientationabsolute", handleOrientation, { passive: true });
    } else if ("ondeviceorientation" in window) {
      window.addEventListener("deviceorientation", handleOrientation, { passive: true });
    }
  } catch (err) {
    console.warn("Compass sensor not supported:", err);
  }
}

// Map Click to Set Destination
function handleMapClick(latlng) {
  removeDestMarker();

  const popupContent = document.createElement("div");
  popupContent.innerHTML = `
    <div style="font-weight:700; font-size:1.15rem; color:#fff;">დანიშნულების ადგილი</div>
    <div style="font-size:0.9rem; color:#94a3b8; margin:6px 0;">კოორდინატები: ${latlng.lat.toFixed(4)}, ${latlng.lng.toFixed(4)}</div>
    <button class="popup-dest-btn">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
        <path d="M12 2L4.5 20.29l.71.71L12 18l6.79 3 .71-.71z"/>
      </svg>
      აქ წასვლა
    </button>
  `;

  const popup = new maplibregl.Popup({ offset: 35, closeButton: true, closeOnClick: false })
    .setLngLat([latlng.lng, latlng.lat])
    .setDOMContent(popupContent);

  destMarker = createDestMarker([latlng.lng, latlng.lat])
    .setPopup(popup)
    .addTo(map);

  // Instantly display the popup on the very first map click
  destMarker.togglePopup();

  const btn = popupContent.querySelector(".popup-dest-btn");
  if (btn) {
    btn.onclick = () => {
      removeDestMarker();
      prepareRoutePreview(latlng, "მონიშნული ადგილი", `${latlng.lat.toFixed(4)}, ${latlng.lng.toFixed(4)}`);
    };
  }
}

let pendingDestination = null;

// Route Preview (Tesla Model 3 Preview before GO)
window.prepareRoutePreview = (...a) => prepareRoutePreview(...a);
async function prepareRoutePreview(destLatLng, destTitle = "დანიშნულების ადგილი", destAddress = "") {
  try {
    // Hide search dropdown if open
    const searchDropdown = document.getElementById("search-results");
    if (searchDropdown) searchDropdown.classList.remove("show");

    // Close preview if previously open
    const previewCard = document.getElementById("route-preview-card");
    const navHud = document.getElementById("nav-hud");
    if (navHud) navHud.classList.remove("active");

    // Set destination marker
    removeDestMarker();
    if (!map) await ensureOurMap();   // v3.10.144: the preview is drawn on our map; build it now if it was never needed
    if (map) destMarker = createDestMarker([destLatLng.lng, destLatLng.lat]).addTo(map);

    if (!window.hasRealFix) {
      showToast("⚠️ GPS პოზიცია არ არის — მარშრუტი ნაგულისხმევი წერტილიდან ითვლება", "error", 4500);
    } else {
      showToast("მარშრუტი ითვლება... ⏳", "info", 1500);
    }

    // Calculate route with autoStart = false (Draws polyline and zooms bounds without opening Turn-by-Turn HUD)
    const route = await routingEngine.calculateRoute(currentPos, destLatLng, false);
    if (!route) return;

    pendingDestination = {
      latlng: destLatLng,
      title: destTitle,
      address: destAddress || destTitle
    };

    // Populate Preview Card UI
    fillPreviewCard(route, destTitle, destAddress);

    if (previewCard) {
      previewCard.classList.add("active");
    }
  } catch (err) {
    showToast("მარშრუტის დახაზვა ვერ მოხერხდა: " + err.message, "error");
  }
}

/** v3.10.156: the previewed destination stays; `stop` (a charger) is added on the way and the card is filled again. */
async function addStopToPreview(stop) {
  const stops = (Array.isArray(stop) ? stop : [stop]).filter((x) => x && isFinite(x.lat) && isFinite(x.lng)).slice(0, 4);   // v3.10.157 (77): a whole charge plan
  if (!pendingDestination || !stops.length) return false;
  try {
    showToast("⚡ გაჩერება ემატება... ⏳", "info", 1500);
    const route = await routingEngine.calculateRoute(currentPos, pendingDestination.latlng, false, { via: stops });
    if (!route) return false;
    pendingDestination.via = stops;
    fillPreviewCard(route, pendingDestination.title, pendingDestination.address);
    return true;
  } catch (err) {
    showToast("გაჩერება ვერ დაემატა: " + err.message, "error");
    return false;
  }
}
window.addStopToPreview = addStopToPreview;

/** Fills the route preview card (time, distance, ETA, battery) for the given route. Called again when an alternative is tapped. */
function fillPreviewCard(route, destTitle, destAddress) {
  const gBtn = document.getElementById("btn-preview-google");
  if (gBtn) gBtn.hidden = !(window.GMapMode && window.GMapMode.isEnabled());
  const titleEl = document.getElementById("preview-dest-title");
  const addrEl = document.getElementById("preview-dest-address");
  const timeEl = document.getElementById("preview-time");
  const distEl = document.getElementById("preview-dist");
  const etaEl = document.getElementById("preview-eta");
  const kwhEl = document.getElementById("preview-battery-kwh");
  const arrivalEl = document.getElementById("preview-battery-arrival");

  const durationMin = Math.max(1, Math.round(route.durationSeconds / 60) + (route.trafficDelayMin || 0));
  const distKm = (route.distanceMeters / 1000).toFixed(1);

  const now = new Date();
  now.setMinutes(now.getMinutes() + durationMin);
  const etaStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  if (titleEl) titleEl.textContent = destTitle;
  if (addrEl) addrEl.textContent = destAddress || destTitle;
  if (timeEl) timeEl.textContent = `${durationMin} წთ`;
  if (distEl) distEl.textContent = `${distKm} კმ`;
  if (etaEl) etaEl.textContent = etaStr;

  if (route.batteryImpact) {
    if (kwhEl) kwhEl.textContent = `⚡ ~${route.batteryImpact.energyKwh} kWh`;
    if (arrivalEl) arrivalEl.textContent = `🔋 ჩასვლისას: ~${route.batteryImpact.arrivalSoC}% (${route.via && route.via.length ? "დატენვის გარეშე" : "შეფასება"})`;
  } else {
    if (kwhEl) kwhEl.textContent = `⚡ ელემენტი: მზადაა`;
    if (arrivalEl) arrivalEl.textContent = `🔋 ჩასვლისას: OK`;
  }
  // v3.10.155: climbs in the estimate (Open-Meteo heights) + a charger on the way below 15 % (route-extras.js)
  if (window.RouteExtras) { try { window.RouteExtras.enhance(route); } catch (e) { console.warn("route extras:", e); } }
}

// User confirms Start Navigation (GO button clicked)
function confirmStartNavigation() {
  const previewCard = document.getElementById("route-preview-card");
  if (previewCard) previewCard.classList.remove("active");

  if (!pendingDestination && !routingEngine.activeRoute) return;

  const dest = pendingDestination ? pendingDestination.latlng : routingEngine.activeRoute.destination;
  const title = pendingDestination ? pendingDestination.title : (routingEngine.activeRoute.destName || "დანიშნულების ადგილი");

  routingEngine.startNavigation();
  setFollowCarMode(true);
  if (map) map.setZoom(Math.max(map.getZoom(), MAP_DEFAULT_ZOOM)); // navigation zoom after the preview fitBounds
  saveActiveRouteState(dest, title);
  showToast(`🚀 ნავიგაცია დაწყებულია: ${title}`, "success", 2500);
  pendingDestination = null;
}

// User cancels Route Preview (Cancel or Close clicked)
function dismissRoutePreview() {
  const previewCard = document.getElementById("route-preview-card");
  if (previewCard) previewCard.classList.remove("active");
  routingEngine.clearRoute();
  removeDestMarker();
  pendingDestination = null;
  setFollowCarMode(true);   // back to the car after a route preview
}

// Start Navigation (used by auto-resume and direct programmatic invocations)
async function startNavigation(destLatLng, destName = "დანიშნულების ადგილი", saveState = true, via = []) {
  try {
    const searchDropdown = document.getElementById("search-results");
    if (searchDropdown) searchDropdown.classList.remove("show");

    const previewCard = document.getElementById("route-preview-card");
    if (previewCard) previewCard.classList.remove("active");

    const started = await routingEngine.calculateRoute(currentPos, destLatLng, true, via && via.length ? { via } : {});
    if (!started) return;   // v3.10.158: replaced by a newer route / cancelled while it was on its way
    setFollowCarMode(true);

    if (saveState) {
      saveActiveRouteState(destLatLng, destName);
    }
  } catch (err) {
    showToast("მარშრუტის დახაზვა ვერ მოხერხდა: " + err.message, "error");
  }
}

// Active Route Persistence (Tesla Reverse Gear Auto-Resume)
function saveActiveRouteState(destLatLng, destName) {
  try {
    const state = {
      dest: { lat: destLatLng.lat, lng: destLatLng.lng },
      destName: destName || "დანიშნულების ადგილი",
      stepIndex: routingEngine ? routingEngine.currentStepIndex : 0,
      // v3.10.156: stops on the way not reached yet survive the reload (shift into R)
      via: routingEngine && routingEngine.activeRoute && Array.isArray(routingEngine.activeRoute.via) ? routingEngine.activeRoute.via.filter((v) => !v.done).map((v) => ({ lat: v.lat, lng: v.lng, name: v.name })) : [],
      timestamp: Date.now()
    };
    localStorage.setItem("tesla_nav_active_route", JSON.stringify(state));
  } catch (e) {
    console.warn("Failed to save active route state:", e);
  }
}

function clearActiveRouteState() {
  try {
    localStorage.removeItem("tesla_nav_active_route");
  } catch (e) {}
}

function restoreActiveRouteState() {
  try {
    const raw = localStorage.getItem("tesla_nav_active_route");
    if (!raw) return;
    const state = JSON.parse(raw);
    // Auto-resume if saved within last 12 hours
    if (state && state.dest && (Date.now() - state.timestamp < 12 * 3600 * 1000)) {
      // AUDIT FIX: wait for a REAL GPS fix (otherwise the route starts from the default Freedom Square position)
      const started = Date.now();
      const tryResume = async () => {
        if (window.hasRealFix) {
          showToast(`🔄 მარშრუტი აღდგა: ${state.destName}`, "success", 4500);
          await startNavigation(state.dest, state.destName, false, Array.isArray(state.via) ? state.via : []); // step is recomputed from progress
          return;
        }
        if (Date.now() - started > 10000) {
          showToast("მარშრუტის აღდგენა გაუქმდა: GPS პოზიცია ვერ მოიძებნა", "error", 5000);
          return;
        }
        setTimeout(tryResume, 500);
      };
      setTimeout(tryResume, 700);
    }
  } catch (err) {
    console.warn("Error restoring active route:", err);
  }
}

function showResumeButton(saved) {
  let b = document.getElementById("btn-nav-resume");
  if (!b) {
    b = document.createElement("button");
    b.id = "btn-nav-resume"; b.type = "button"; b.className = "nav-resume-btn";
    ["touchstart", "mousedown", "pointerdown"].forEach((t) => b.addEventListener(t, (ev) => ev.stopPropagation()));
    document.body.appendChild(b);
  }
  b.textContent = "↩ გაგრძელება: " + String(saved.destName || "").slice(0, 28);
  b.hidden = false;
  clearTimeout(b._t);
  b.onclick = (ev) => { ev.stopPropagation(); b.hidden = true; clearTimeout(b._t); startNavigation(saved.dest, saved.destName, true, Array.isArray(saved.via) ? saved.via : []); };
  b._t = setTimeout(() => { b.hidden = true; }, 6000);
}

// Cancel Navigation
function cancelNavigation() {
  dismissRoutePreview();
  routingEngine.clearRoute();
  clearActiveRouteState();
  removeDestMarker();
  document.getElementById("nav-hud").classList.remove("active", "turn-now");
  document.getElementById("traffic-signal-alert").classList.remove("active");
  { const hz = document.getElementById("hazard-alert"); if (hz) hz.classList.remove("active"); }
  document.querySelectorAll(".modal-nav-chip").forEach((el) => { el.hidden = true; });
  document.getElementById("hud-battery-row").style.display = "none";
  const laneEl = document.getElementById("hud-lane-guidance");
  if (laneEl) laneEl.style.display = "none";
}

// Search & Favorites (Home & Work)
function initSearch() {
  const searchInput = document.getElementById("search-input");
  const clearBtn = document.getElementById("clear-search-btn");
  const resultsContainer = document.getElementById("search-results");
  let debounceTimer = null, suggestTimer = null;

  // Show favorites when search box is focused or clicked while empty
  searchInput.addEventListener("focus", () => {
    if (!searchInput.value.trim()) {
      renderFavoritesDropdown();
    }
  });

  searchInput.addEventListener("click", () => {
    if (!searchInput.value.trim()) {
      renderFavoritesDropdown();
    }
  });

  searchInput.addEventListener("input", () => {
    const query = searchInput.value.trim();
    if (query.length > 0) {
      clearBtn.classList.add("active");
    } else {
      clearBtn.classList.remove("active");
      renderFavoritesDropdown();
      return;
    }

    // typing: local suggestions at once, Photon suggestions (our /api/suggest proxy) after a short pause.
    // Nominatim (the public geocoder forbids search-as-you-type) still runs only on Enter.
    clearTimeout(debounceTimer);
    clearTimeout(suggestTimer);
    debounceTimer = setTimeout(() => {
      onlineSearchToken++;
      renderSuggestions(query, null);
    }, 120);
    if (query.length >= 3) suggestTimer = setTimeout(() => runSuggest(query), 350);
  });

  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const q = searchInput.value.trim();
      if (q.length >= 2) runOnlineSearch(q);
    }
  });

  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    clearBtn.classList.remove("active");
    renderFavoritesDropdown();
  });

  document.addEventListener("click", (e) => {
    if (!searchInput.contains(e.target) && !resultsContainer.contains(e.target)) {
      resultsContainer.classList.remove("show");
    }
  });
}

// Render 1-Click Favorites (Home & Work)
function renderFavoritesDropdown() {
  const container = document.getElementById("search-results");
  const homeAddr = localStorage.getItem("saved_home") || "";
  const workAddr = localStorage.getItem("saved_work") || "";

  container.innerHTML = `
    <div class="search-favorites-box">
      <div class="fav-header">⭐ რჩეული ადგილები</div>
      <div class="fav-row">
        <button type="button" class="fav-btn" id="fav-go-home">
          <span class="fav-icon">🏠</span>
          <div class="fav-text">
            <div class="fav-title">სახლი</div>
            <div class="fav-sub" title="${escapeHtml(homeAddr) || 'პარამეტრებიდან მითითება'}">${escapeHtml(homeAddr) || 'დააყენეთ...'}</div>
          </div>
        </button>
        <button type="button" class="fav-btn" id="fav-go-work">
          <span class="fav-icon">🏢</span>
          <div class="fav-text">
            <div class="fav-title">სამსახური</div>
            <div class="fav-sub" title="${escapeHtml(workAddr) || 'პარამეტრებიდან მითითება'}">${escapeHtml(workAddr) || 'დააყენეთ...'}</div>
          </div>
        </button>
      </div>
    </div>
  `;

  document.getElementById("fav-go-home").onclick = (e) => {
    e.stopPropagation();
    if (!homeAddr) {
      document.getElementById("settings-modal").classList.add("open");
      showToast("მიუთითეთ სახლის მისამართი პარამეტრებში 🏠", "info");
    } else {
      container.classList.remove("show");
      document.getElementById("search-input").value = homeAddr;
      handleAddressSearchAndNavigate(homeAddr, "🏠 სახლი");
    }
  };

  document.getElementById("fav-go-work").onclick = (e) => {
    e.stopPropagation();
    if (!workAddr) {
      document.getElementById("settings-modal").classList.add("open");
      showToast("მიუთითეთ სამსახურის მისამართი პარამეტრებში 🏢", "info");
    } else {
      container.classList.remove("show");
      document.getElementById("search-input").value = workAddr;
      handleAddressSearchAndNavigate(workAddr, "🏢 სამსახური");
    }
  };

  // v3.10.157 (75): starred places under home / work
  const stars = loadStars();
  if (stars.length) {
    const box = container.querySelector(".search-favorites-box");
    stars.forEach((x) => {
      const it = { title: x.title, subtitle: x.subtitle, lat: x.lat, lon: x.lng };
      const row = searchRow("⭐", x.title, x.subtitle, currentPos && isFinite(currentPos.lat) ? window.SearchUtil.distKm(currentPos.lat, currentPos.lng, x.lat, x.lng) : null, () => {
        container.classList.remove("show");
        prepareRoutePreview({ lat: x.lat, lng: x.lng }, x.title, x.subtitle || x.title);
      });
      const b = document.createElement("button");
      b.type = "button"; b.className = "search-item-tool"; b.textContent = "⭐"; b.title = "ვარსკვლავის მოხსნა";
      ["touchstart", "mousedown", "pointerdown"].forEach((t) => b.addEventListener(t, (e) => e.stopPropagation()));
      b.addEventListener("click", (e) => { e.stopPropagation(); toggleStar(it); renderFavoritesDropdown(); });
      row.appendChild(b);
      (box || container).appendChild(row);
    });
  }
  container.classList.add("show");
}

// v3.10.71 (audit L8): Home / Work are typed as text; the place found the first time is kept for that exact text, so the next
// tap routes at once (no search, works without the geocoder) and always to the same place. Changing the text searches again.
const FAV_COORDS_KEY = "tesla_nav_fav_coords";
function favCoords() { try { return JSON.parse(localStorage.getItem(FAV_COORDS_KEY) || "{}") || {}; } catch (_) { return {}; } }

async function handleAddressSearchAndNavigate(query, label) {
  try {
    const known = favCoords()[query];
    if (known && isFinite(known.lat) && isFinite(known.lng)) {
      prepareRoutePreview({ lat: known.lat, lng: known.lng }, label, known.name || query);
      return;
    }
    showToast(`იძებნება ${label}...`, "info", 2000);
    let url = `/api/search?q=${encodeURIComponent(query)}`;
    if (currentPos && isFinite(currentPos.lat)) url += `&lat=${currentPos.lat.toFixed(3)}&lon=${currentPos.lng.toFixed(3)}`;
    const res = await fetch(url);
    const data = await res.json();
    if (data && data.length > 0) {
      const latlng = { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
      try {
        const all = favCoords();
        all[query] = { lat: latlng.lat, lng: latlng.lng, name: data[0].display_name };
        const keys = Object.keys(all);
        if (keys.length > 10) delete all[keys[0]];
        localStorage.setItem(FAV_COORDS_KEY, JSON.stringify(all));
      } catch (_) {}
      prepareRoutePreview(latlng, label, data[0].display_name);
    } else {
      showToast(`მისამართი ${label} ვერ მოიძებნა`, "error");
    }
  } catch (err) {
    showToast("ძებნის შეცდომა: " + err.message, "error");
  }
}

// ---- search: local suggestions as you type, online geocoder only on Enter / tap (see search.js) ----
let onlineSearchToken = 0;
const RECENTS_KEY = "tesla_nav_recents";

function loadRecents() {
  try { const l = JSON.parse(localStorage.getItem(RECENTS_KEY) || "[]"); return Array.isArray(l) ? l : []; } catch (_) { return []; }
}
function rememberDestination(title, subtitle, lat, lon) {
  try {
    const l = window.SearchUtil.addRecent(loadRecents(), { title, subtitle: subtitle || "", lat, lon, kind: "recent" });
    localStorage.setItem(RECENTS_KEY, JSON.stringify(l));
  } catch (_) {}
}

function localSearchItems() {
  const items = loadRecents().map((r) => Object.assign({}, r, { kind: "recent" }));
  const chs = (window.chargersEngine && window.chargersEngine.chargers) || [];
  for (const st of chs) {
    items.push({ title: st.name || "EV დამტენი", subtitle: [st.operator, st.power].filter(Boolean).join(" · "), lat: st.lat, lon: st.lon, kind: "charger" });
  }
  return items;
}

// Photon rows for the text being typed; kept so an Enter search can merge them under the Nominatim results
let lastSuggest = { query: "", results: [] };
async function runSuggest(query) {
  const token = onlineSearchToken;   // a newer keystroke or an Enter search changes it: then this answer is dropped
  try {
    let url = `/api/suggest?q=${encodeURIComponent(query)}`;
    if (currentPos && isFinite(currentPos.lat)) url += `&lat=${currentPos.lat.toFixed(3)}&lon=${currentPos.lng.toFixed(3)}`;
    const res = await fetch(url);
    if (!res.ok) return;
    let rows = await res.json();
    if (token !== onlineSearchToken || !Array.isArray(rows)) return;
    // v3.10.156: Georgian typed in Latin ("rustavelis"): the same Photon search once more in Georgian letters, merged under
    const ka = window.SearchUtil.latinToGeorgian && window.SearchUtil.latinToGeorgian(query);
    if (ka && ka.length >= 3) {
      try {
        const r2 = await fetch(url.replace(`q=${encodeURIComponent(query)}`, `q=${encodeURIComponent(ka)}`));
        const more = r2.ok ? await r2.json() : [];
        if (token !== onlineSearchToken) return;
        if (Array.isArray(more)) rows = window.SearchUtil.mergeResults(rows, more);
      } catch (_) {}
    }
    lastSuggest = { query, results: rows };
    renderSuggestions(query, { suggest: rows });
  } catch (_) { /* typing must never show an error: Enter still searches */ }
}

async function runOnlineSearch(query) {
  const token = ++onlineSearchToken;
  renderSuggestions(query, { loading: true });
  try {
    let url = `/api/search?q=${encodeURIComponent(query)}`;
    if (currentPos && isFinite(currentPos.lat)) url += `&lat=${currentPos.lat.toFixed(3)}&lon=${currentPos.lng.toFixed(3)}`;
    const res = await fetch(url);
    let data = await res.json();
    if (token !== onlineSearchToken) return;   // a newer query / typing replaced this one
    // v3.10.156: nothing for a Latin-typed Georgian name: once more in Georgian letters
    const ka = window.SearchUtil.latinToGeorgian && window.SearchUtil.latinToGeorgian(query);
    if ((!Array.isArray(data) || !data.length) && ka && ka.length >= 3) {
      try {
        const r2 = await fetch(url.replace(`q=${encodeURIComponent(query)}`, `q=${encodeURIComponent(ka)}`));
        if (r2.ok) data = await r2.json();
      } catch (_) {}
      if (token !== onlineSearchToken) return;
    }
    const nominatim = window.SearchUtil.sortByDistance(Array.isArray(data) ? data : [], currentPos);
    const photon = lastSuggest.query === query ? lastSuggest.results : [];
    renderSuggestions(query, { results: window.SearchUtil.mergeResults(nominatim, photon) });
  } catch (e) {
    if (token !== onlineSearchToken) return;
    renderSuggestions(query, { error: true });
  }
}

// v3.10.157 (75): starred places (up to 10, synced like home / work) and deleting a recent one (only when parked)
const STARS_KEY = "tesla_nav_stars";
function loadStars() { try { const l = JSON.parse(localStorage.getItem(STARS_KEY) || "[]"); return Array.isArray(l) ? l : []; } catch (_) { return []; } }
function isStarred(lat, lng) { return loadStars().some((x) => Math.abs(x.lat - lat) < 1e-4 && Math.abs(x.lng - lng) < 1e-4); }
function toggleStar(it) {
  let l = loadStars();
  if (isStarred(it.lat, it.lon)) l = l.filter((x) => !(Math.abs(x.lat - it.lat) < 1e-4 && Math.abs(x.lng - it.lon) < 1e-4));
  else { if (l.length >= 10) { showToast("⭐ მაქსიმუმ 10 ვარსკვლავი", "info", 2500); return false; } l.push({ title: String(it.title || "").slice(0, 80), subtitle: String(it.subtitle || "").slice(0, 120), lat: it.lat, lng: it.lon }); }
  try { localStorage.setItem(STARS_KEY, JSON.stringify(l)); } catch (_) {}
  if (typeof window.syncFavsSoon === "function") window.syncFavsSoon();
  return true;
}
function addRecentTools(row, it, repaint) {
  const mk = (txt, title, fn) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "search-item-tool"; b.textContent = txt; b.title = title;
    ["touchstart", "mousedown", "pointerdown"].forEach((t) => b.addEventListener(t, (e) => e.stopPropagation()));
    b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
    row.appendChild(b);
  };
  mk(isStarred(it.lat, it.lon) ? "⭐" : "☆", "ვარსკვლავი", () => { if (toggleStar(it)) repaint(); });
  mk("✕", "წაშლა ბოლოდან", () => {
    if ((window.currentSpeedKmhForLock || 0) > 5) { showToast("წაშლა მხოლოდ გაჩერებისას", "info", 2500); return; }
    try { localStorage.setItem(RECENTS_KEY, JSON.stringify(loadRecents().filter((r) => !(r.title === it.title && Math.abs(r.lat - it.lat) < 1e-5)))); } catch (_) {}
    repaint();
  });
}
window.loadStars = loadStars;

function searchRow(icon, title, subtitle, km, onPick) {
  const div = document.createElement("div");
  div.className = "search-item";
  const ic = document.createElement("span");
  ic.className = "search-item-emoji";
  ic.textContent = icon;
  const info = document.createElement("div");
  info.className = "search-item-info";
  const t = document.createElement("div");
  t.className = "search-item-title";
  t.textContent = title;
  info.appendChild(t);
  if (subtitle) {
    const st = document.createElement("div");
    st.className = "search-item-subtitle";
    st.textContent = subtitle;
    info.appendChild(st);
  }
  div.appendChild(ic);
  div.appendChild(info);
  if (km != null && isFinite(km)) {
    const d = document.createElement("div");
    d.className = "search-item-dist";
    d.textContent = "~" + window.SearchUtil.formatKm(km);
    div.appendChild(d);
  }
  div.addEventListener("click", onPick);
  return div;
}

/** online: null (typing) | { suggest } (Photon while typing) | { loading } | { results } | { error }. */
function renderSuggestions(query, online) {
  const container = document.getElementById("search-results");
  const input = document.getElementById("search-input");
  container.textContent = "";
  const pick = (title, subtitle, lat, lon) => {
    container.classList.remove("show");
    input.value = title;
    rememberDestination(title, subtitle, lat, lon);
    prepareRoutePreview({ lat, lng: lon }, title, subtitle || title);
  };

  const local = window.SearchUtil.rankLocal(query, localSearchItems(), currentPos, 8);
  const addLocal = (it) => {
    const row = container.appendChild(searchRow(it.kind === "recent" ? "🕘" : "⚡", it.title, it.subtitle, it.km, () => pick(it.title, it.subtitle, it.lat, it.lon)));
    if (it.kind === "recent") addRecentTools(row, it, () => renderSuggestions(query, online));   // v3.10.157 (75)
  };
  local.filter((it) => it.kind === "recent").slice(0, 3).forEach(addLocal);

  if (online && online.results) {
    for (const r of online.results) {
      const title = window.SearchUtil.resultTitle(r, query);
      // v3.10.156 (49): Nominatim's opening_hours (extratags) for the preview: "open / closed when you arrive"
      container.appendChild(searchRow("📍", title, r.display_name, r.km, () => { window.__destHours = r.extratags && r.extratags.opening_hours ? { lat: parseFloat(r.lat), lng: parseFloat(r.lon), oh: String(r.extratags.opening_hours).slice(0, 200) } : null; pick(title, r.display_name, parseFloat(r.lat), parseFloat(r.lon)); }));
    }
    if (!online.results.length) container.appendChild(searchRow("🔍", "ვერაფერი მოიძებნა", "სცადეთ სხვა სიტყვა", null, () => {}));
  } else if (online && online.loading) {
    container.appendChild(searchRow("⏳", "იძებნება...", query, null, () => {}));
  } else if (online && online.error) {
    container.appendChild(searchRow("⚠️", "ძებნა ვერ შესრულდა", "შეეხეთ ხელახლა საცდელად", null, () => runOnlineSearch(query)));
  } else if (query.length >= 2) {
    for (const r of (online && online.suggest ? online.suggest.slice(0, 5) : [])) {
      const title = window.SearchUtil.resultTitle(r, query);
      const lat = parseFloat(r.lat), lon = parseFloat(r.lon);
      const km = currentPos && isFinite(currentPos.lat) ? window.SearchUtil.distKm(currentPos.lat, currentPos.lng, lat, lon) : null;
      container.appendChild(searchRow("📍", title, r.display_name, km, () => pick(title, r.display_name, lat, lon)));
    }
    container.appendChild(searchRow("🔎", "ძებნა ინტერნეტში: «" + query + "»", "Enter ან შეხება", null, () => runOnlineSearch(query)));
  }

  // Shortcut to Google mode (v3.10.50): the same text searched with Google Places there. Google results stay on the Google map.
  if (query.length >= 3 && window.GMapMode && window.GMapMode.isEnabled()) {
    container.appendChild(searchRow("🌐", "Google-ში ძებნა: «" + query + "»", "Google რეჟიმი იხსნება ამ ტექსტით", null, () => {
      container.classList.remove("show");
      window.GMapMode.openWithQuery(query);
    }));
  }

  // nearby charging stations matching the text (a city name matches dozens, so only the 3 nearest)
  local.filter((it) => it.kind !== "recent").slice(0, 3).forEach(addLocal);

  container.classList.toggle("show", container.childNodes.length > 0);
}

function escapeHtml(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
window.escapeHtml = escapeHtml;

// Toast Notification System (Non-blocking Tesla notifications)
// v3.10.157 (59): a queue. While navigating at most one toast shows (below the turn card, not on it); the same text within 10 s
// is not shown again; longer texts stay longer; an error / warning replaces a plain one, a plain one waits its turn.
const TOAST_RANK = { error: 3, warning: 2, success: 1, info: 1 };
let toastShown = null, toastQueue = [];
const toastSeen = new Map();
function toastNavigating() {
  const hud = document.getElementById("nav-hud");
  // v3.10.160 (102): driving without a destination counts too (5+ km/h): one toast at a time, no repeats within 10 s
  return !!((hud && hud.classList.contains("active")) || document.body.classList.contains("gmap-navigating") || (window.currentSpeedKmhForLock || 0) > 5);
}
/** v3.10.160 (102): what the driver must see first: wrong way, hazards, GPS lost, police/accident/works reports (4) beat an
 *  error answer to a tap (3); a toast pushed off by a higher one comes back after it instead of being lost. */
const TOAST_SAFETY_RE = /^(⛔|🚫|📡|⚠️|💥|🚧|👮|🚸|🛑|🧊)/u;
function toastRank(item) { return TOAST_SAFETY_RE.test(String(item.message || "")) ? 4 : (TOAST_RANK[item.type] || 1); }
/** v3.10.160 (102): a toast that asks for a tap ("შეცვალე ✎", marked with ✎) waits until the car has stood still for ~3 s (2 min at most). */
const TOAST_TAP_RE = /✎/;   // (not "შეეხე": that one answers a tap the driver just made, e.g. "კიდევ ერთხელ შეეხე")
function holdToastUntilStopped(message, type, duration, tries, still) {
  setTimeout(() => {
    const stopped = (window.currentSpeedKmhForLock || 0) <= 3;
    if (stopped && still) { showToast(message, type, duration, true); return; }
    if (tries < 40) holdToastUntilStopped(message, type, duration, tries + 1, stopped);
  }, 3000);
}
function toastDuration(message, duration) {
  return Math.max(duration || 0, Math.min(9000, 2500 + String(message || "").length * 45));
}
function showToast(message, type = "info", duration = 3500, released) {
  if (!released && TOAST_TAP_RE.test(String(message || "")) && (window.currentSpeedKmhForLock || 0) > 3) { holdToastUntilStopped(message, type, duration, 0, false); return; }
  const now = Date.now(), key = type + "|" + message;
  const nav0 = toastNavigating();
  const seen = toastSeen.get(key);
  if (nav0 && seen && now - seen < 10000) return;   // while driving the same text again within 10 s is noise; parked, a tap's answer always shows
  toastSeen.set(key, now);
  if (toastSeen.size > 60) { for (const [k, t] of toastSeen) if (now - t > 10000) toastSeen.delete(k); }
  let container = document.getElementById("tesla-toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "tesla-toast-container";
    container.className = "tesla-toast-container";
    document.body.appendChild(container);
  }
  const nav = nav0;
  container.classList.toggle("nav-mode", nav);
  const item = { message, type, ms: toastDuration(message, duration) };
  if (nav && toastShown && toastShown.el.isConnected) {
    if (toastRank(item) > toastRank(toastShown.item)) {
      clearTimeout(toastShown.timer); toastShown.el.remove();
      if (toastRank(toastShown.item) >= 2) toastQueue.unshift(toastShown.item);   // a warning pushed off comes back after this one
      toastShown = null;
    } else {
      // the queue keeps the most important ones: a full queue drops its lowest-ranked (oldest first), never a safety toast for an info
      toastQueue.push(item);
      if (toastQueue.length > 3) { let lo = 0; toastQueue.forEach((q, k) => { if (toastRank(q) < toastRank(toastQueue[lo])) lo = k; }); toastQueue.splice(lo, 1); }
      return;
    }
  }
  renderToast(container, item);
}
function renderToast(container, item) {
  const toast = document.createElement("div");
  toast.className = `tesla-toast ${item.type}`;
  const iconSpan = document.createElement("span");
  // a message that starts with its own emoji (most of them) gets no second icon
  iconSpan.textContent = /^[^\p{L}\p{N}"„(]/u.test(String(item.message || "")) ? "" : item.type === "error" || item.type === "warning" ? "⚠️" : item.type === "success" ? "✅" : "ℹ️";
  const msgSpan = document.createElement("span");
  msgSpan.textContent = item.message; // AUDIT FIX: textContent, never innerHTML (XSS)
  if (iconSpan.textContent) toast.append(iconSpan, document.createTextNode(" "));
  toast.append(msgSpan);
  container.appendChild(toast);
  const rec = { el: toast, type: item.type, item, timer: 0 };
  toastShown = rec;
  rec.timer = setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transition = "opacity 0.3s ease";
    setTimeout(() => {
      toast.remove();
      if (toastShown === rec) toastShown = null;
      const next = toastQueue.shift();
      if (next) { container.classList.toggle("nav-mode", toastNavigating()); renderToast(container, next); }
    }, 300);
  }, item.ms);
}
window.toastDuration = toastDuration;
window.showToast = showToast;

async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState === 'visible') {
          try {
            wakeLock = await navigator.wakeLock.request('screen');
          } catch (e) {}
        }
      });
    } catch (err) {
      console.warn("WakeLock notice:", err.message);
    }
  }
}

// In-page battery % dialog (replaces the blocking native prompt(), which is unusable on the car screen)
function openBatteryDialog(current, modelName) {
  let ov = document.getElementById("battery-dialog");
  if (!ov) {
    ov = document.createElement("div");
    ov.id = "battery-dialog";
    ov.className = "modal-overlay";
    ov.innerHTML = `
      <div class="modal-window" style="max-width:420px;text-align:center;">
        <div class="modal-header"><h2 class="modal-title">🔋 ბატარეა (%) <span id="battery-dialog-model" style="font-size:.8em;opacity:.7"></span></h2>
          <button type="button" class="modal-close-btn" id="battery-dialog-close">✕</button></div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:14px;align-items:center;">
          <div style="display:flex;gap:10px;align-items:center;">
            <button type="button" class="btn-primary" id="battery-dialog-minus" style="min-width:64px;min-height:56px;font-size:1.6rem;">−</button>
            <input type="number" id="battery-dialog-input" class="setting-input" min="1" max="100" inputmode="numeric" style="width:110px;min-height:56px;font-size:1.6rem;text-align:center;">
            <button type="button" class="btn-primary" id="battery-dialog-plus" style="min-width:64px;min-height:56px;font-size:1.6rem;">+</button>
          </div>
          <div id="battery-dialog-presets" style="display:flex;gap:8px;width:100%;">${[20, 40, 60, 80, 100].map((v) => `<button type="button" class="btn-secondary" data-soc="${v}" style="flex:1;min-height:56px;font-size:1.15rem;font-weight:800;">${v}</button>`).join("")}</div>
          <button type="button" class="btn-primary" id="battery-dialog-ok" style="width:100%;min-height:56px;font-size:1.1rem;">შენახვა</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const inp = ov.querySelector("#battery-dialog-input");
    const clamp = v => Math.max(1, Math.min(100, v));
    const close = () => ov.classList.remove("open");
    ov.querySelector("#battery-dialog-close").addEventListener("click", close);
    ov.addEventListener("click", e => { if (e.target === ov) close(); });
    // v3.10.160 (104): − / + now step 1 % (exact), the 20/40/60/80/100 row saves with one tap
    ov.querySelector("#battery-dialog-minus").addEventListener("click", () => { inp.value = clamp((parseInt(inp.value, 10) || 0) - 1); });
    ov.querySelector("#battery-dialog-plus").addEventListener("click", () => { inp.value = clamp((parseInt(inp.value, 10) || 0) + 1); });
    ov.querySelectorAll("#battery-dialog-presets [data-soc]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation();
      batteryEngine.setSoC(parseInt(b.getAttribute("data-soc"), 10));
      close();
    }));
    ov.querySelector("#battery-dialog-ok").addEventListener("click", () => {
      const val = parseInt(inp.value, 10);
      if (!isNaN(val) && val >= 1 && val <= 100) batteryEngine.setSoC(val);
      close();
    });
  }
  ov.querySelector("#battery-dialog-model").textContent = "[" + modelName + "]";
  ov.querySelector("#battery-dialog-input").value = current;
  ov.classList.add("open");
}

// Event Listeners Setup
function initEventListeners() {
  initSearch();


  // Battery Chip Click -> Quick SoC edit prompt
  const batteryChip = document.getElementById("top-battery-chip");
  if (batteryChip) {
    batteryChip.addEventListener("click", () => {
      openBatteryDialog(batteryEngine.currentSoC, batteryEngine.getModelConfig().name);
    });
  }

  // Dock Buttons
  document.getElementById("btn-follow-car").addEventListener("click", (e) => {
    e.stopPropagation();
    recenterOnCar();
  });

  const btnOrientation = document.getElementById("btn-map-orientation");
  if (btnOrientation) {
    btnOrientation.addEventListener("click", () => {
      toggleMapOrientation();
    });
  }
  updateOrientationUI();

  // Map Zoom Controls (+ and -)
  document.getElementById("btn-zoom-in").addEventListener("click", () => {
    if (map) map.zoomIn({ duration: 220 });
  });
  document.getElementById("btn-zoom-out").addEventListener("click", () => {
    if (map) map.zoomOut({ duration: 220 });
  });

  const btnCameras = document.getElementById("btn-toggle-cameras");
  if (btnCameras) {
    if (camerasEngine) btnCameras.classList.toggle("signals-active", camerasEngine.isEnabled);
    btnCameras.addEventListener("click", () => {
      if (!camerasEngine) return;
      const enabled = camerasEngine.toggle();
      btnCameras.classList.toggle("signals-active", enabled);
      if (!enabled) { const b = document.getElementById("camera-badge"); if (b) b.classList.remove("show"); }
      showToast(enabled ? "📷 სიჩქარის კამერების გაფრთხილება ჩართულია (OSM, ყველა კამერა არ არის)" : "📷 სიჩქარის კამერების გაფრთხილება გამორთულია", "info", 2200);
    });
  }

  const btnSignals = document.getElementById("btn-toggle-signals");
  btnSignals.addEventListener("click", () => {
    const enabled = trafficSignalsEngine.toggle();
    btnSignals.classList.toggle("signals-active", enabled);
  });

  // Toggle EV Chargers Layer
  const btnChargers = document.getElementById("btn-toggle-chargers");
  if (btnChargers) {
    btnChargers.addEventListener("click", () => {
      const enabled = chargersEngine.toggle();
      btnChargers.classList.toggle("signals-active", enabled);
    });
  }

  // EV charger list drawer (nearest first, fast-DC filter)
  const btnChargersList = document.getElementById("btn-chargers-list");
  if (btnChargersList && window.ChargerList && chargersEngine) {
    const drawer = new window.ChargerList.ChargerDrawer(chargersEngine, () => currentPos, {
      onFocus: (st) => {
        // in Google mode the list sits over the Google map: open the station there (our data on the Google map is fine)
        if (window.GMapMode && window.GMapMode.isOpen() && window.GMapMode.focusPlace({ name: st.name || "EV დამტენი", address: [st.operator, st.power, st.price].filter(Boolean).join(" · "), lat: st.lat, lng: st.lon })) return;
        try { setFollowCarMode(false); map.easeTo({ center: [st.lon, st.lat], duration: 400 }); scheduleFollowResume(); } catch (_) {} }
    });
    btnChargersList.addEventListener("click", () => btnChargersList.classList.toggle("active", drawer.toggle()));
    drawer.el && drawer.el.querySelector(".cd-close").addEventListener("click", () => btnChargersList.classList.remove("active"));
  }

  // Map Style Menu Toggle
  const btnMapStyle = document.getElementById("btn-map-style");
  const mapStyleMenu = document.getElementById("map-style-menu");
  const mapStyleCloseBtn = document.getElementById("map-style-close-btn");
  if (btnMapStyle && mapStyleMenu) {
    // v3.10.80: the map menu offers the three maps (Google 3D = main, Google classic, ours); it also opens from the Google
    // side panel (window.openMapPicker). The ticked one is the map on the screen now.
    const openMapPicker = () => {
      const shown = window.GMapMode ? window.GMapMode.shownMap() : "ours", gOk = !!(window.GMapMode && window.GMapMode.isEnabled());
      document.querySelectorAll(".map-style-opt").forEach((o) => {
        o.classList.toggle("active", o.dataset.map === shown);
        o.classList.toggle("disabled", o.dataset.map !== "ours" && !gOk);
      });
      mapStyleMenu.classList.add("open");
    };
    window.openMapPicker = openMapPicker;
    btnMapStyle.addEventListener("click", (e) => {
      e.stopPropagation();
      if (mapStyleMenu.classList.contains("open")) mapStyleMenu.classList.remove("open"); else openMapPicker();
    });

    if (mapStyleCloseBtn) {
      mapStyleCloseBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        mapStyleMenu.classList.remove("open");
      });
    }

    const MAP_NAMES = { google3d: "🧭 Google 3D", gsat: "🛰️ Google თანამგზავრი", gdark: "🌑 Google მუქი", ours: "🗺️ ჩვენი რუკა" };
    document.querySelectorAll(".map-style-opt").forEach(opt => {
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        mapStyleMenu.classList.remove("open");
        const kind = opt.dataset.map;
        if (kind !== "ours" && !(window.GMapMode && window.GMapMode.isEnabled())) { showToast("Google რუკა მიუწვდომელია (გასაღები არ არის)", "error", 3000); return; }
        if (window.GMapMode) window.GMapMode.selectMap(kind);
        else try { localStorage.setItem("tesla_nav_main_map", kind); } catch (_) {}
        showToast(MAP_NAMES[kind] + " ✅ (გახსნისასაც ეს გაიხსნება)", "success", 2500);
      });
    });

    document.addEventListener("click", (e) => {
      if (!mapStyleMenu.contains(e.target) && e.target !== btnMapStyle) {
        mapStyleMenu.classList.remove("open");
      }
    });
  }

  // Night / Day Mode Toggle Listener
  const btnNight = document.getElementById("btn-toggle-night");
  if (btnNight) {
    btnNight.addEventListener("click", () => {
      toggleNightMode();
    });
  }

  const btnVoice = document.getElementById("btn-toggle-voice");
  // v3.10.156: three states, one tap each: 🔊 everything -> ⚠️ only safety warnings -> 🔇 silent (kept on this device)
  const VOICE_TIP = { all: "ხმა: ყველაფერი", alerts: "ხმა: მხოლოდ გაფრთხილებები", mute: "ხმა: გამორთულია" };
  const paintVoice = (m) => {
    btnVoice.classList.toggle("active", m !== "mute");
    btnVoice.classList.toggle("voice-alerts", m === "alerts");
    btnVoice.title = VOICE_TIP[m];
  };
  try { const m0 = localStorage.getItem("tesla_nav_voice"); if (m0 === "alerts" || m0 === "mute") paintVoice(speechAssistant.setVoiceMode(m0)); } catch (_) {}
  btnVoice.addEventListener("click", () => {
    const m = speechAssistant.setVoiceMode({ all: "alerts", alerts: "mute", mute: "all" }[speechAssistant.voiceMode()]);
    paintVoice(m);
    try { localStorage.setItem("tesla_nav_voice", m); } catch (_) {}
    showToast(m === "all" ? "🔊 ხმა: ყველაფერი" : m === "alerts" ? "⚠️ ხმა: მხოლოდ გაფრთხილებები" : "🔇 ხმა გამორთულია", "info", 1800);
  });

  // v3.10.157 (65): ✕ ends the navigation, and for 6 s a "↩ გაგრძელება" button brings it back (an accidental tap while driving)
  document.getElementById("btn-cancel-route").addEventListener("click", (e) => {
    if (e) e.stopPropagation();
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem("tesla_nav_active_route") || "null"); } catch (_) {}
    cancelNavigation();
    if (saved && saved.dest && isFinite(saved.dest.lat)) showResumeButton(saved);
  });

  // Route Preview Buttons (Tesla GO and Cancel)
  const btnStartGo = document.getElementById("btn-start-go");
  if (btnStartGo) {
    btnStartGo.addEventListener("click", confirmStartNavigation);
  }

  // Same destination, traffic-aware route in Google mode (our OSM destination goes to Google, never the other way)
  const btnPreviewGoogle = document.getElementById("btn-preview-google");
  if (btnPreviewGoogle) {
    btnPreviewGoogle.addEventListener("click", () => {
      const d = pendingDestination;
      if (!d || !window.GMapMode) return;
      window.GMapMode.openWithDestination({ lat: d.latlng.lat, lng: d.latlng.lng, name: d.title, address: d.address });
    });
  }

  const btnPreviewCancel = document.getElementById("btn-preview-cancel");
  if (btnPreviewCancel) {
    btnPreviewCancel.addEventListener("click", dismissRoutePreview);
  }

  const btnPreviewClose = document.getElementById("btn-preview-close");
  if (btnPreviewClose) {
    btnPreviewClose.addEventListener("click", dismissRoutePreview);
  }

  // Settings Modal
  const modal = document.getElementById("settings-modal");
  const selectTeslaModel = document.getElementById("select-tesla-model");

  function updateModelSpecsCard(modelKey) {
    if (!window.TESLA_MODELS) return;
    const config = window.TESLA_MODELS[modelKey];
    if (!config) return;

    const batteryEl = document.getElementById("spec-battery-val");
    const consumptionEl = document.getElementById("spec-consumption-val");
    const rangeEl = document.getElementById("spec-range-val");
    const driveEl = document.getElementById("spec-drive-val");
    const tipEl = document.getElementById("spec-charge-tip");

    if (batteryEl) batteryEl.textContent = `${config.usableKwh} kWh Usable (${config.batteryKwh} kWh Gross)`;
    if (consumptionEl) consumptionEl.textContent = `${config.consumptionPer100Km} kWh/100კმ`;
    if (rangeEl) rangeEl.textContent = `${config.officialRangeKm} კმ (WLTP)`;
    if (driveEl) driveEl.textContent = `${config.drive} • ${config.chemistry}`;
    if (tipEl) tipEl.textContent = config.chargeTip;
  }

  if (selectTeslaModel) {
    selectTeslaModel.value = batteryEngine.modelKey;
    updateModelSpecsCard(batteryEngine.modelKey);
    selectTeslaModel.addEventListener("change", () => {
      updateModelSpecsCard(selectTeslaModel.value);
    });
  }

  document.getElementById("btn-settings").addEventListener("click", () => {
    if (selectTeslaModel) {
      selectTeslaModel.value = batteryEngine.modelKey;
      updateModelSpecsCard(batteryEngine.modelKey);
    }
    document.getElementById("input-initial-soc").value = batteryEngine.currentSoC;
    modal.classList.add("open");
  });
  document.getElementById("modal-close-btn").addEventListener("click", () => {
    modal.classList.remove("open");
  });
  document.getElementById("modal-cancel-btn").addEventListener("click", () => {
    modal.classList.remove("open");
  });
  document.getElementById("modal-save-btn").addEventListener("click", () => {
    // v3.10.62: the TomTom key and "avoid unpaved roads" fields were removed (TomTom has no traffic data for Georgia; the
    // public OSRM servers cannot avoid unpaved roads, so the switch never changed a route)
    const modelType = document.getElementById("select-tesla-model").value;
    batteryEngine.setModel(modelType);

    const socVal = parseInt(document.getElementById("input-initial-soc").value, 10);
    if (!isNaN(socVal)) batteryEngine.setSoC(socVal);
    // v3.10.156 (37): home electricity price for the trip cost (₾/kWh, empty = not shown)
    const hp = parseFloat(String((document.getElementById("input-home-price") || {}).value || "").replace(",", "."));
    try { if (hp > 0 && hp < 2) localStorage.setItem("tesla_nav_home_price", String(hp)); else localStorage.removeItem("tesla_nav_home_price"); } catch (_) {}

    // v3.10.77: which map opens with the app (gmap.js reads it on the next start)
    const mm = document.getElementById("input-main-map");
    if (mm) { try { localStorage.setItem("tesla_nav_main_map", ["google3d", "gsat", "gdark", "ours"].includes(mm.value) ? mm.value : "google3d"); } catch (_) {} }
    // v3.10.138 (perf audit): Lite mode is read by gmap.js before the Google script loads, so a change reloads the page
    const li = document.getElementById("input-lite");
    if (li) {
      let was = "0"; try { was = localStorage.getItem("teslaLite") === "1" ? "1" : "0"; localStorage.setItem("teslaLite", li.value === "1" ? "1" : "0"); localStorage.removeItem("teslaLiteAuto"); } catch (_) {}   // v3.10.154: the owner's choice from now on
      if ((li.value === "1" ? "1" : "0") !== was) setTimeout(() => location.reload(), 300);
    }
    const lc = document.getElementById("input-limit-chime");   // v3.10.107: read by speed-limit.js limitChangeChime
    if (lc) { try { localStorage.setItem("limit_chime", lc.value === "0" ? "0" : "1"); } catch (_) {} }
    localStorage.setItem("saved_home", document.getElementById("input-home-addr").value.trim());
    localStorage.setItem("saved_work", document.getElementById("input-work-addr").value.trim());
    modal.classList.remove("open");
    const activeModel = batteryEngine.getModelConfig();
    showToast(`პარამეტრები შენახულია! (${activeModel.name}) ✅`, "success");
  });

  // Populate settings inputs
  { const li = document.getElementById("input-lite"); if (li) { let v = "0"; try { if (localStorage.getItem("teslaLite") === "1") v = "1"; } catch (_) {} li.value = v; } }
  { const lc = document.getElementById("input-limit-chime"); if (lc) { let v = "1"; try { if (localStorage.getItem("limit_chime") === "0") v = "0"; } catch (_) {} lc.value = v; } }
  { const mm = document.getElementById("input-main-map"); if (mm) { let v = "google3d"; try { const s = localStorage.getItem("tesla_nav_main_map"); if (["google3d", "gsat", "gdark", "ours"].includes(s)) v = s; } catch (_) {} mm.value = v; } }
  document.getElementById("input-home-addr").value = localStorage.getItem("saved_home") || "";
  document.getElementById("input-work-addr").value = localStorage.getItem("saved_work") || "";
  if (selectTeslaModel) selectTeslaModel.value = batteryEngine.modelKey;
  document.getElementById("input-initial-soc").value = batteryEngine.currentSoC;
  { const hpEl = document.getElementById("input-home-price"); if (hpEl) hpEl.value = localStorage.getItem("tesla_nav_home_price") || ""; }

  // Remote Phone Companion Modal & Pairing Setup
  const remoteModal = document.getElementById("remote-modal");
  const btnRemote = document.getElementById("btn-remote-phone");
  const remoteCloseBtn = document.getElementById("remote-modal-close-btn");

  if (btnRemote && remoteModal) {
    btnRemote.addEventListener("click", () => {
      remoteModal.classList.add("open");
      initRemoteSession();
      showPairShortCode();
    });
  }

  if (remoteCloseBtn && remoteModal) {
    remoteCloseBtn.addEventListener("click", () => {
      remoteModal.classList.remove("open");
    });
  }
}

/** v3.10.154: the 6-digit code for pairing without the QR (the server keeps it 15 min; the phone types it at <host>/p). */
function showPairShortCode() {
  const box = document.getElementById("remote-short");
  if (!box) return;
  fetch("/api/pair-code", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: getOrGenerateSessionCode() }) })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      if (!j || !/^\d{6}$/.test(j.short)) { box.hidden = true; return; }
      document.getElementById("remote-short-code").textContent = j.short.slice(0, 3) + " " + j.short.slice(3);
      document.getElementById("remote-short-host").textContent = location.host + "/p";
      box.hidden = false;
    })
    .catch(() => { box.hidden = true; });
}

// Phone Remote Session Management
let remoteEventSource = null;
let currentSessionCode = null;
const REMOTE_CODE_KEY = "tesla_remote_code_v2";
const REMOTE_CODE_DAYS = 30;

function getOrGenerateSessionCode() {
  if (!currentSessionCode) {
    // v3.10.86: the code is kept in localStorage for 30 days, so the phone's QR link survives the car going to sleep
    // (the old per-tab copy was wiped with every browser restart and the phone then showed "offline")
    let saved = null;
    try { const s = JSON.parse(localStorage.getItem(REMOTE_CODE_KEY) || "null"); if (s && /^[0-9A-F]{16}$/.test(s.code) && Date.now() - s.t < REMOTE_CODE_DAYS * 864e5) saved = s.code; } catch (_) {}
    if (!saved) {
      const rnd = new Uint8Array(8);
      (window.crypto || window.msCrypto).getRandomValues(rnd);
      saved = Array.from(rnd, b => b.toString(16).padStart(2, "0")).join("").toUpperCase(); // 64-bit crypto random
      try { localStorage.setItem(REMOTE_CODE_KEY, JSON.stringify({ code: saved, t: Date.now() })); } catch (_) {}
    }
    currentSessionCode = saved;
  }
  window.__remoteCode = currentSessionCode;   // v3.10.117: gmap.js asks the server for a trip planned on the phone
  return currentSessionCode;
}

/** v3.10.153: accel-timer.js on demand (?accel=1 only). */
function loadAccelTimer() {
  if (window.AccelTimer) { window.AccelTimer.mount(); return; }
  const s = document.createElement("script");
  s.src = "accel-timer.js?v=" + APP_VERSION;
  s.onload = () => { try { window.AccelTimer.mount(); } catch (e) { console.warn("accel timer:", e); } };
  document.head.appendChild(s);
}

// v3.10.153: "📷 კამერა აქ" - one tap stores this GPS point, heading and speed as a camera report (POST /api/camera-report).
// The owner confirms or deletes it in the devices panel; only then does it warn. Without a connection the report waits in
// localStorage (at most 20) and goes with the next start or the next tap.
const CAMREP_QUEUE = "tesla_nav_camrep_queue";
let camRepLastAt = 0;
function camRepQueue() {
  try { const q = JSON.parse(localStorage.getItem(CAMREP_QUEUE) || "[]"); return Array.isArray(q) ? q : []; } catch (_) { return []; }
}
function camRepSaveQueue(q) {
  try { if (q.length) localStorage.setItem(CAMREP_QUEUE, JSON.stringify(q.slice(-20))); else localStorage.removeItem(CAMREP_QUEUE); } catch (_) {}
}
/** { ok, j } when stored, { drop, j } when the server refused it for good (bad point, daily limit), throws on a network error / 5xx. */
async function camRepSend(r) {
  const res = await fetch("/api/camera-report", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(r) });
  const j = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, j };
  if (res.status >= 500) throw new Error("HTTP " + res.status);
  return { drop: true, j };
}
async function camRepFlush() {
  const q = camRepQueue();
  if (!q.length) return;
  const left = [];
  for (const r of q) { try { await camRepSend(r); } catch (_) { left.push(r); } }
  camRepSaveQueue(left);
}
function initCamReport() {
  const btn = document.getElementById("btn-cam-report");
  if (!btn) return;
  if (/[?&]camreport=0(&|$)/.test(location.search)) { btn.hidden = true; return; }
  afterFirstPicture(() => setTimeout(camRepFlush, 20000));
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const now = Date.now();
    if (now - camRepLastAt < 8000) { showToast("📷 უკვე მოინიშნა", "info", 1500); return; }
    if (!(window.__lastGpsAt && now - window.__lastGpsAt < 5000)) { showToast("📷 GPS არ არის: კამერა ვერ მოინიშნა", "error", 2500); return; }
    camRepLastAt = now;
    const fixes = window.__dbg && window.__dbg.fixes, f = fixes && fixes[fixes.length - 1];
    const r = { lat: currentPos.lat, lon: currentPos.lng, dir: currentSpeedKmh >= 5 ? Math.round(lastKnownValidHeading || 0) : null, spd: currentSpeedKmh, acc: f && f.acc != null ? Math.round(f.acc) : null };
    btn.classList.add("sent");
    setTimeout(() => btn.classList.remove("sent"), 2500);
    try {
      const out = await camRepSend(r);
      if (out.ok) showToast(out.j.merged ? "📷 კამერა მოინიშნა (×" + out.j.n + ")" : "📷 კამერა მოინიშნა: დაადასტურე პარამეტრებში", "success", 2500);
      else showToast(out.j.error === "too-many" || out.j.error === "daily-cap" ? "📷 დღის ლიმიტი ამოიწურა" : "📷 ვერ მოინიშნა", "error", 2500);
      camRepFlush();
    } catch (_) {
      const q = camRepQueue(); q.push(r); camRepSaveQueue(q);
      showToast("📷 კავშირი არ არის: შევინახე, მოგვიანებით გაიგზავნება", "info", 2500);
    }
  });
}

/** v3.10.137 (perf audit Q6): qrcode.min.js on demand (still precached by the service worker for offline use). */
let qrLibLoading = null;
window.loadQrLib = () => loadQrLib();   // v3.10.156: drive-extras.js (walking QR)
function loadQrLib() {
  if (window.QRCode) return Promise.resolve();
  return qrLibLoading || (qrLibLoading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "qrcode.min.js";
    s.onload = resolve;
    s.onerror = () => { qrLibLoading = null; reject(new Error("qr")); };
    document.head.appendChild(s);
  }));
}

function initRemoteSession() {
  const code = getOrGenerateSessionCode();
  const codeEl = document.getElementById("remote-code-text");
  if (codeEl) codeEl.textContent = code;

  // Fetch local IP address from server
  fetch("/api/info")
    .then(res => res.json())
    .then(info => {
      const isPublicOrHttps = window.location.protocol === "https:" || (window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1");
      const bestIp = (info.localIps && info.localIps[0]) || window.location.hostname;
      const port = info.port || window.location.port || 3000;
      const remoteUrl = isPublicOrHttps
        ? `${window.location.origin}/remote.html?code=${code}`
        : `http://${bestIp}:${port}/remote.html?code=${code}`;

      const linkEl = document.getElementById("remote-url-link");
      if (linkEl) {
        linkEl.href = remoteUrl;
        linkEl.textContent = remoteUrl;
      }

      // v3.10.137 (perf audit Q6): the QR library loads only when the pairing window is open (it was parsed at every start)
      const qrContainer = document.getElementById("qrcode");
      const pairOpen = document.getElementById("remote-modal");
      if (qrContainer && pairOpen && pairOpen.classList.contains("open")) {
        loadQrLib().then(() => {
          qrContainer.innerHTML = "";
          if (window.QRCode) {
            new QRCode(qrContainer, {
              text: remoteUrl,
              width: 170,   // v3.10.109: the pairing window fits the 601 px car screen without scrolling
              height: 170,
              colorDark: "#0a0d14",
              colorLight: "#ffffff",
              correctLevel: QRCode.CorrectLevel.M
            });
          }
        }).catch(() => {});
      }
    })
    .catch(err => console.warn("Failed to fetch server info for QR:", err));

  // Connect SSE for Realtime updates from Phone
  if (window.EventSource) {
    if (remoteEventSource) {
      remoteEventSource.close();
    }
    remoteEventSource = new EventSource(`/api/session/listen?code=${code}`);

    remoteEventSource.addEventListener("init", () => {
      console.log("Remote SSE stream connected on code:", code);
    });

    remoteEventSource.addEventListener("destination", (e) => {
      try {
        const payload = JSON.parse(e.data);
        const modal = document.getElementById("remote-modal");
        if (modal) modal.classList.remove("open");

        // v3.10.155: the phone's 🏠 / 🏢 buttons send only { fav } (the phone never gets the address): this car's own saved place
        if (payload.fav === "home" || payload.fav === "work") {
          const addr = localStorage.getItem(payload.fav === "home" ? "saved_home" : "saved_work") || "";
          const label = payload.fav === "home" ? "🏠 სახლი" : "🏢 სამსახური";
          if (!addr) { showToast(`📍 ${label}: ამ მანქანაში მისამართი არ არის მითითებული`, "warning", 4000); return; }
          showToast(`📍 ტელეფონიდან: ${label}`, "success", 3000);
          const known = favCoords()[addr];
          if (known && isFinite(known.lat) && window.GMapMode && window.GMapMode.isOpen() && window.GMapMode.isEnabled()) {
            window.GMapMode.openWithDestination({ lat: known.lat, lng: known.lng, name: label, address: known.name || addr })
              .then((ok) => { if (!ok) handleAddressSearchAndNavigate(addr, label); })
              .catch(() => handleAddressSearchAndNavigate(addr, label));
            return;
          }
          handleAddressSearchAndNavigate(addr, label);
          return;
        }
        showToast(`📍 დანიშნულება მიღებულია ტელეფონიდან: ${payload.name}`, "success", 4000);
        const latlng = { lat: parseFloat(payload.lat), lng: parseFloat(payload.lng) };
        if (!isFinite(latlng.lat) || !isFinite(latlng.lng) || Math.abs(latlng.lat) > 90 || Math.abs(latlng.lng) > 180) return;
        // a shared Google Maps link opens in Google mode (Google places stay on the Google map); our map when it is off
        if ((payload.source === "gmaps" || (window.GMapMode && window.GMapMode.isOpen())) && window.GMapMode && window.GMapMode.isEnabled()) {
          const name = String(payload.name || "").slice(0, 120);
          window.GMapMode.openWithDestination({ lat: latlng.lat, lng: latlng.lng, name, address: String(payload.fullName || "").slice(0, 200) })
            .then((ok) => { if (!ok) prepareRoutePreview(latlng, name, name); })
            .catch(() => prepareRoutePreview(latlng, name, name));
          return;
        }
        prepareRoutePreview(latlng, String(payload.name || "").slice(0, 120), String(payload.name || "").slice(0, 120));
      } catch (err) {
        console.error("Malformed remote destination:", err);
      }
    });

    remoteEventSource.addEventListener("gps", (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (!isFinite(payload.lat) || !isFinite(payload.lng) || Math.abs(payload.lat) > 90 || Math.abs(payload.lng) > 180) return;
        const statusDot = document.getElementById("gps-status-dot");
        if (statusDot) statusDot.classList.add("active");

        const statusPill = document.getElementById("remote-status-pill");
        if (statusPill) {
          statusPill.textContent = `🟢 ტელეფონი დაკავშირებულია (±${Math.round(payload.accuracy || 0)} მ)`;
          statusPill.style.color = "#10b981";
        }

        const currentSpeed = payload.speedKmh != null ? payload.speedKmh : (payload.speed != null ? Math.round(payload.speed * 3.6) : currentSpeedKmh);
        const currentHead = (typeof payload.heading === 'number' && isFinite(payload.heading) && payload.heading !== null) ? payload.heading : null;

        updateVehicleMarker(
          payload.lat,
          payload.lng,
          currentHead,
          currentSpeed,
          payload.accuracy
        );
        checkSpeedCameras({ lat: payload.lat, lng: payload.lng }, currentSpeed);

        if (routingEngine && routingEngine.isNavigating) {
          const signalAhead = routingEngine.updateVehiclePosition(
            { lat: payload.lat, lng: payload.lng },
            currentSpeed,
            currentHead
          );
          const alertBanner = document.getElementById("traffic-signal-alert");
          if (signalAhead) {
            alertBanner.classList.add("active");
            document.getElementById("signal-alert-text").textContent = `🚦 შუქნიშანი ${signalAhead.distanceMeters} მეტრში`;
          } else {
            alertBanner.classList.remove("active");
          }
        }
      } catch (err) {
        console.error("Malformed remote GPS packet:", err);
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Diagnostics HUD: ?debug=1 in the address, or tap the speed number 5 times. Shows what the GPS really delivers
// and where the camera/arrow are, so a drive can be analysed from a photo of the screen.
// ---------------------------------------------------------------------------------------------------------
(function setupDebugHud() {
  let el = null, timer = null, taps = [];
  const f = (v, n = 1) => (typeof v === "number" && isFinite(v) ? v.toFixed(n) : "-");
  // House-number diagnosis: is the layer there, is it switched on, is the zoom high enough, does the tile data hold any numbers here?
  function hnLine() {
    try {
      if (!map.getLayer("housenumber")) return "housenumbers: layer MISSING (style has no housenumber source)";
      const vis = map.getLayoutProperty("housenumber", "visibility") !== "none";
      const now = Date.now();
      if (!window.__benchActive && (!hnLine.t || now - hnLine.t > 5000)) {   // queryRenderedFeatures is heavy on the car: rarely
        hnLine.t = now;
        hnLine.n = map.getZoom() >= 15 && vis ? map.queryRenderedFeatures({ layers: ["housenumber"] }).length : null;
      }
      return "housenumbers: " + (vis ? "ON" : "off(speed>75)") + "  zoom>=15 " + (map.getZoom() >= 15 ? "yes" : "NO") + "  in view " + (hnLine.n == null ? "-" : hnLine.n) + "  lite " + (PERF.lite ? "yes" : "no");
    } catch (_) { return "housenumbers: n/a"; }
  }
  // Voice diagnosis: speech.js only speaks when the browser has a Georgian voice (no English fallback); otherwise only the chime plays.
  function voiceLine() {
    try {
      const v = (window.speechSynthesis && window.speechSynthesis.getVoices()) || [];
      const ka = v.filter((x) => /^ka/i.test(x.lang || "") || /georgian|ქართ/i.test(x.name || ""));
      const langs = [...new Set(v.map((x) => String(x.lang || "?").slice(0, 2)))].slice(0, 12).join(",");
      return "voices " + v.length + "  georgian " + (ka.length ? "YES (" + ka[0].name + ")" : "NO") + "  langs " + (langs || "-");
    } catch (_) { return "voices: n/a"; }
  }
  // v3.10.151 (Samvel: "I tap 5 times and it shows there"): today's Google counters against our caps, and why (start / reroute /
  // check / reload / plan). Read from /api/google-usage only while the HUD is open: on open and every 30 s (one small request).
  let gUsage = null, gUsageAt = 0, gUsageBusy = false;
  function fetchGoogleUsage() {
    if (gUsageBusy || (gUsageAt && Date.now() - gUsageAt < 30000)) return;
    gUsageBusy = true;
    fetch("/api/google-usage", { cache: "no-store", credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((j) => { gUsage = j; }, (e) => { gUsage = { error: (e && e.message) || "error" }; })
      .then(() => { gUsageAt = Date.now(); gUsageBusy = false; });
  }
  function googleLines(u) {
    if (!u) return ["google: reading..."];
    if (u.error || !u.usage) return ["google: n/a (" + (u.error || "no data") + ")"];
    const g = u.usage, names = [["routes_traffic", "traffic"], ["routes", "routes"], ["mapload", "map"], ["autocomplete", "search"], ["details", "det"], ["nearby", "near"]];
    const day = names.filter(([k]) => g[k]).map(([k, n]) => n + " " + g[k].day + "/" + g[k].dayCap).join("  ");
    const why = {};
    ["routes_traffic", "routes"].forEach((k) => { const r = (g[k] && g[k].dayReasons) || {}; Object.keys(r).forEach((x) => { why[x] = (why[x] || 0) + r[x]; }); });
    const whyTxt = Object.keys(why).map((x) => x + " " + why[x]).join("  ") || "-";
    const mon = (k) => (g[k] ? g[k].month + "/" + g[k].monthCap : "-");
    return ["google day: " + day, "routes why: " + whyTxt + "   month: traffic " + mon("routes_traffic") + "  routes " + mon("routes")];
  }
  function render() {
    if (!el || window.__benchActive) return;   // the HUD itself must not load the test
    fetchGoogleUsage();
    el.textContent = hudLines(el).join("\n");
  }
  /** The HUD's lines. st keeps the frame counters between two calls (the HUD element, or the diagnostics' own object).
   *  coarse (v3.10.154 diagnostics): the GPS positions rounded to ~1 km. */
  function hudLines(st, coarse) {
    const el = st;
    const ours = !!(window.map && window.carMarker);   // v3.10.144: under the Google map our map may not exist at all
    const d = window.__dbg || { fixes: [] }, fx = d.fixes, now = Date.now();
    const last = fx[fx.length - 1], prev = fx[fx.length - 2];
    let dt = null, dist = null;
    if (last && prev) {
      dt = (last.t - prev.t) / 1000;
      dist = routingEngine ? routingEngine.haversineMeters(prev.lat, prev.lng, last.lat, last.lng) : null;
    }
    let padTop = 0, dx = null, dy = null;
    if (ours) {
      const c = map.getContainer().getBoundingClientRect(), r = carMarker.getElement().getBoundingClientRect();
      padTop = map.getPadding().top;
      dx = r.x + r.width / 2 - c.x - c.width / 2;
      dy = r.y + r.height / 2 - c.y - (c.height / 2 + padTop / 2);
    }
    const cam = window.mapCamera;
    const fps = cam ? (cam.frameCount - (el._fc || 0)) / ((now - (el._ft || now)) / 1000 || 1) : 0;
    const rfps = ((window.__renderCount || 0) - (el._rc || 0)) / ((now - (el._ft0 || now)) / 1000 || 1);
    el._rc = window.__renderCount || 0; el._ft0 = now;
    if (cam) { el._fc = cam.frameCount; el._ft = now; }
    const lines = [
      "v" + APP_VERSION + " DEBUG" + (PERF.lite ? " LITE" : "") + "  fixes:" + fx.length + "  age:" + (last ? f((now - last.t) / 1000) : "-") + "s",
      ...googleLines(gUsage),
      "last fix: acc " + f(last && last.acc, 0) + "m  spd " + f(last && last.spd) + "  hdg " + f(last && last.hdg, 0),
      "gap " + f(dt) + "s  jump " + f(dist) + "m  => " + (dt && dist != null ? f(dist / dt * 3.6, 0) : "-") + " km/h",
      "follow " + isFollowCar + "  mode " + currentMapOrientation + "  fps " + f(fps, 0) + "  render " + f(rfps, 0) + "/s",
      "cost: jumpTo " + f(cam && cam.jumpMs, 1) + "ms  onFrame " + f(cam && cam.cbMs, 1) + "ms" + (CAM_GPU ? "  GPU cam: draws " + ((cam && cam.gpuRenders) || 0) : ""),
      !ours ? "our map: not loaded (Google map on top, v3.10.144)" : "flags: dpr " + f(map.getPixelRatio && map.getPixelRatio(), 2) + "  pitch " + (PERF.pitch != null ? PERF.pitch : "45*") + "  labels " + (!PERF.labels ? "OFF" : PERF.labelMode || "on") + "  markers " + (PERF.markers ? "on" : "OFF") + "  look " + (window.__teslaLook ? (window.__lookMode === "mono" ? "MONO" : "TESLA") : "classic") + "  map " + (MAP_RASTER ? "RASTER" : MAP_LIGHT ? "LIGHT" : "full") + " " + (map.getLayersOrder ? map.getLayersOrder().length : 0) + "L" + (CAM_FPS ? "  camfps " + CAM_FPS : ""),
      ours ? "bearing " + f(map.getBearing(), 0) + "  pitch " + f(map.getPitch(), 0) + "  zoom " + f(map.getZoom(), 1) + "  pad " + padTop : "-",
      "arrow offset from expected: dx " + f(dx, 0) + "  dy " + f(dy, 0) + " px",
      // v3.10.72 (audit L9): service worker state, the real screen size of the car browser (settings window sizing) and its name
      "sw " + (!("serviceWorker" in navigator) ? "unsupported" : navigator.serviceWorker.controller ? "active" : (window.__swError ? "FAILED " + window.__swError : "not yet")) +
        "  screen " + window.innerWidth + "x" + window.innerHeight + " @" + f(window.devicePixelRatio, 2) + "  ua " + (/Tesla\//.test(navigator.userAgent) ? "Tesla" : /X11; Linux x86_64/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent) ? "Tesla? " + ((navigator.userAgent.match(/Chrome\/\d+/) || [""])[0]) : (navigator.userAgent.match(/(Chrome|Firefox|Safari)\/[\d.]+/) || ["?"])[0]),
      "heading used " + f(lastKnownValidHeading, 0) + "  speed " + currentSpeedKmh + " km/h",
      hnLine(),
      voiceLine()
    ];
    const dp = coarse ? 2 : 5;
    fx.slice(-5).forEach(q => lines.push(((now - q.t) / 1000).toFixed(1).padStart(5) + "s  " + q.lat.toFixed(dp) + "," + q.lng.toFixed(dp) + "  a" + f(q.acc, 0) + " s" + f(q.spd) + " h" + f(q.hdg, 0)));
    return lines;
  }

  // ---- v3.10.154 one-tap diagnostics: the HUD text (measured over 2 s, so fps is real), the last JS errors, the last rotation
  // test and the full test table go to /api/diag; the owner reads them in the devices panel (no more HUD photos). ----
  if (!window.__keyLog) { window.__keyLog = []; window.addEventListener("keydown", (e) => { if (e.key && e.key.length === 1) return; /* typed text never */ const k = e.code || e.key || String(e.keyCode); if (!window.__keyLog.includes(k)) { window.__keyLog.push(k); if (window.__keyLog.length > 12) window.__keyLog.shift(); } }, { passive: true }); }
  async function collectDiagnostics() {
    gUsageAt = 0; fetchGoogleUsage();
    const st = {};
    try { hudLines(st, true); } catch (_) {}
    await new Promise((r) => setTimeout(r, 2000));
    let lines = [];
    try { lines = hudLines(st, true); } catch (e) { lines = ["HUD: " + (e && e.message)]; }
    const errs = (window.__errLog || []).map((x) => new Date(x.t).toLocaleTimeString() + "  " + x.msg + (x.where ? "  @ " + x.where : ""));
    const b = window.__benchLast;
    const suite = readSuite();
    const out = [
      "🩺 v" + APP_VERSION + "  " + new Date().toLocaleString() + "  uptime " + Math.round(performance.now() / 1000) + "s",
      "map: " + (window.GMapMode && window.GMapMode.isOpen() ? "Google " + (window.GMapMode.isVector() ? "3D/vector" : "classic") : "ours") + "  lite " + (PERF.lite ? "yes" : "no") + "  hw " + (localStorage.getItem("tesla_nav_hw") || "?") + "  liteAuto " + (localStorage.getItem("teslaLiteAuto") === "1" ? "yes" : "no"),
      "WebGL: " + gpuName(),
      // v3.10.156 (44): does the car's steering-wheel scroll wheel reach the page? (gamepads / keys seen since the start)
      "input: gamepads " + (navigator.getGamepads ? Array.from(navigator.getGamepads() || []).filter(Boolean).map((g) => g.id.slice(0, 40)).join(", ") || "0" : "n/a") + "  keys " + ((window.__keyLog || []).join(" ") || "-"),
      "ua: " + navigator.userAgent.slice(0, 160),
      "", ...lines, "",
      "errors (" + errs.length + "):", ...(errs.length ? errs : ["-"]),
      "", "last rotation test: " + (b ? b.map + " map " + b.mapFps.toFixed(1) + "/s ui " + Math.round(b.uiFps) + " fps max pause " + Math.round(b.maxPauseMs) + " ms cpu " + Math.round(b.cpuMs || 0) + " ms" : "-")
    ];
    if (suite && suite.results && suite.results.length) {
      out.push("full test (" + new Date(suite.started).toLocaleString() + "):");
      suite.results.forEach((r, i) => out.push((i + 1) + ". " + (r ? r.name + "  " + Math.round(r.uiFps) + " fps  " + r.mapFps.toFixed(1) + "/s  " + Math.round(r.maxPauseMs) + " ms" + (r.rt && r.rt !== "VECTOR" ? "  " + r.rt : "") : "—")));
    }
    return out.join("\n");
  }
  let diagBusy = false;
  async function sendDiagnostics() {
    if (diagBusy) return false;
    diagBusy = true;
    showToast("🩺 დიაგნოსტიკა გროვდება (2 წმ)…", "info", 2000);
    try {
      const text = await collectDiagnostics();
      const r = await fetch("/api/diag", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: APP_VERSION, text }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { showToast("🩺 გაიგზავნა (#" + j.id + "): პარამეტრები → მოწყობილობები → 🩺", "success", 4000); return true; }
      showToast(r.status === 429 ? (j.error === "daily-cap" ? "🩺 დღის ლიმიტი ამოიწურა" : "🩺 საათში 10-ზე მეტი არ იგზავნება") : "🩺 ვერ გაიგზავნა (" + (j.error || r.status) + ")", "error", 3500);
    } catch (_) {
      showToast("🩺 კავშირის შეცდომა", "error", 3000);
    } finally { diagBusy = false; }
    return false;
  }
  window.sendDiagnostics = sendDiagnostics;
  window.collectDiagnostics = collectDiagnostics;
  // ---- v3.10.78 rotation benchmark (Samvel's goal: the map must rotate as smoothly as Tesla's own map) ----
  // 10 s of a synthetic drive around a circle (29 km/h, 36 deg/s = one full turn, like a roundabout) through the SAME follow
  // camera the real GPS uses; real fixes are held back meanwhile. Measures: map renders per second, screen frames per second
  // (requestAnimationFrame) and the longest pause between frames. Works standing still, no driving needed.
  let benchBtn = null;
  // v3.10.83: a fixed piece of plain JS (no map, no DOM). Its time says how fast the car's processor is RIGHT NOW: if it is
  // much slower than usual, something outside the app (Sentry, dashcam, other tabs, charging) is eating the CPU.
  function cpuMs() {
    const runs = [];
    for (let k = 0; k < 3; k++) { const t = performance.now(); let x = 0; for (let i = 1; i < 2e6; i++) x += Math.sqrt(i) % 7; window.__cpuSink = x; runs.push(performance.now() - t); }
    return runs.sort((p, q) => p - q)[1];
  }
  window.__cpuMs = cpuMs;
  async function runBench(target, opts) {
    if (window.__benchActive) return;
    const idle = !!(opts && opts.idle);   // v3.10.83: the map just standing (real GPS, no turning): what does it cost at rest?
    // target "google" (v3.10.79): measure the Google map that is open (its 3D / GPU camera); otherwise OUR map
    const google = !!(target === "google" && window.GMapMode && window.GMapMode.isOpen());
    if (!google) {
      if (window.GMapMode && window.GMapMode.isOpen()) window.GMapMode.close();
      await ensureOurMap();   // v3.10.144: our map may not exist yet
    }
    if (!google && (!window.map || !mapCamera)) return;
    const cpu = cpuMs();
    window.__benchActive = true;
    const cam = mapCamera;   // null under Google mode (v3.10.144): the test then only feeds window.__carFix
    const realSetFix = cam ? cam.setFix.bind(cam) : () => {};
    if (!idle && cam) cam.setFix = () => {};   // real GPS fixes wait until the test ends
    const wasFollowing = isFollowCar;
    try { if (!idle) { setFollowCarMode(true); if (cam) cam.setMode("heading-up"); } } catch (_) {}
    const start = Object.assign({}, currentPos || { lat: 41.7151, lng: 44.8271 });
    const speedMs = 8, turnDegS = 36, R = speedMs / (turnDegS * Math.PI / 180);   // ~12.7 m radius
    const r0 = window.__renderCount || 0, t0 = performance.now(), cam0 = google ? window.GMapMode.camMoves() : 0;
    const P = window.__prof; P.gpsMs = 0; P.gpsN = 0; P.longN = 0; P.longMs = 0; P.longMax = 0;
    let frames = 0, maxGap = 0, lastTs = t0, fixTimer = null;
    const feed = () => {
      const t = (performance.now() - t0) / 1000, hdg = (t * turnDegS) % 360;
      const a = (hdg - 90) * Math.PI / 180;   // centre of the circle is to the right of the car
      const dLat = (R * Math.sin(a)) / 111320, dLng = (R * Math.cos(a)) / (111320 * Math.cos(start.lat * Math.PI / 180));
      realSetFix({ lng: start.lng + dLng, lat: start.lat + dLat, headingDeg: hdg, speedMs });
      window.__carFix = { lng: start.lng + dLng, lat: start.lat + dLat, headingDeg: hdg, speedMs, t: performance.now() };   // Google mode follows this
      if (typeof window.__onCarFix === "function") { try { window.__onCarFix(); } catch (_) {} }   // v3.10.160 (85)
    };
    if (!idle) { feed(); fixTimer = setInterval(feed, 1000); }   // GPS rate: 1 fix per second, the camera smooths in between
    if (benchBtn) benchBtn.textContent = "⏳ იზომება 10 წმ…";
    await new Promise((resolve) => {
      const loop = (ts) => {
        frames++; maxGap = Math.max(maxGap, ts - lastTs); lastTs = ts;
        if (ts - t0 < 10000) requestAnimationFrame(loop); else resolve();
      };
      requestAnimationFrame(loop);
      setTimeout(resolve, 10500);   // a hidden tab gets no frames at all: still end the test (it then reports ~0 fps)
    });
    clearInterval(fixTimer);
    const secs = (performance.now() - t0) / 1000;
    const res = { mapFps: google ? (window.GMapMode.camMoves() - cam0) / secs : ((window.__renderCount || 0) - r0) / secs, uiFps: frames / secs, maxPauseMs: maxGap, map: google ? "google " + (window.GMapMode.isVector() ? "3D" : "classic") + (window.GMapMode.gpuOn() ? " gpu" : "") : "ours",
      look: (MAP_RASTER ? "raster" : window.__mapLight ? "lite" : "full") + " " + (map && map.getLayersOrder ? map.getLayersOrder().length : 0) + "L" + (window.__camMode ? " cam " + window.__camMode : "") };
    res.cpuMs = cpu; res.idle = idle;
    if (google && window.GMapMode.tilt) res.tilt = window.GMapMode.tilt();   // v3.10.96: the tilt Google really shows
    if (google && window.GMapMode.firstTilesMs) res.tilesMs = window.GMapMode.firstTilesMs();   // v3.10.125: time to the first picture
    if (google && window.GMapMode.renderType) res.rt = window.GMapMode.renderType();   // v3.10.98: VECTOR, or RASTER when Google fell back (no turn, no tilt)
    res.longN = P.longN; res.longMs = P.longMs; res.longPct = P.longMs / (secs * 10); res.longMax = P.longMax; res.gpsMsPerS = P.gpsMs / secs; res.gpsPerS = P.gpsN / secs;
    window.__benchLast = res;
    if (cam && !idle) cam.setFix = realSetFix;
    try { if (!wasFollowing && !idle) setFollowCarMode(false); } catch (_) {}
    window.__benchActive = false;
    const prof = " · გრძელი დავალება " + P.longN + " (" + Math.round(P.longMs / secs / 10) + "% დრო, max " + Math.round(P.longMax) + " ms) · GPS " + (P.gpsMs / secs).toFixed(0) + " ms/წმ";
    const txt = (google ? "Google " + (window.GMapMode.isVector() ? "3D" : "classic") + ": კამერა " : "ჩვენი: map ") + res.mapFps.toFixed(1) + "/s · ეკრანი " + res.uiFps.toFixed(0) + " fps · max გაჭედვა " + Math.round(res.maxPauseMs) + " ms";
    if (benchBtn) benchBtn.textContent = "▶ ბრუნვის ტესტი (10 წმ) · ბოლო: " + txt;
    showToast("🔄 ბრუნვის ტესტი: " + txt + prof, "info", 10000);
    return res;
  }
  window.runRotationBench = runBench;

  function toggle(force) {
    const on = force != null ? force : !el;
    if (on && !el) {
      el = document.createElement("pre");
      el.style.cssText = "position:fixed;left:8px;top:80px;z-index:99999;margin:0;padding:8px 10px;background:rgba(0,0,0,.78);color:#7CFC7C;font:13px/1.35 monospace;border-radius:8px;pointer-events:none;white-space:pre";
      document.body.appendChild(el);
      benchBtn = document.createElement("button");
      benchBtn.type = "button";
      benchBtn.textContent = "▶ ბრუნვის ტესტი (10 წმ)" + (window.__benchLast ? " · ბოლო: map " + window.__benchLast.mapFps.toFixed(1) + "/s" : "");
      benchBtn.style.cssText = "position:fixed;left:8px;bottom:120px;z-index:99999;min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid #7CFC7C;background:rgba(0,0,0,.85);color:#7CFC7C;font:600 14px sans-serif;";
      benchBtn.addEventListener("click", (e) => { e.stopPropagation(); runBench(window.GMapMode && window.GMapMode.isOpen() ? "google" : "ours"); });   // measures the map that is open
      document.body.appendChild(benchBtn);
      const suiteBtn = document.createElement("button");
      suiteBtn.id = "bench-suite-btn";
      suiteBtn.type = "button";
      suiteBtn.textContent = "🧪 Google 3D ტესტი: " + SUITE.length + " ვარიანტი (~" + Math.ceil(SUITE.length * 0.5) + " წთ)";
      suiteBtn.style.cssText = "position:fixed;left:8px;bottom:172px;z-index:99999;min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid #7CFC7C;background:rgba(0,0,0,.85);color:#7CFC7C;font:600 14px sans-serif;";
      suiteBtn.addEventListener("click", (e) => { e.stopPropagation(); startSuite(); });
      document.body.appendChild(suiteBtn);
      const diagBtn = document.createElement("button");   // v3.10.154
      diagBtn.id = "diag-send-btn";
      diagBtn.type = "button";
      diagBtn.textContent = "🩺 დიაგნოსტიკის გაგზავნა";
      diagBtn.style.cssText = "position:fixed;left:8px;bottom:224px;z-index:99999;min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid #7CFC7C;background:rgba(0,0,0,.85);color:#7CFC7C;font:600 14px sans-serif;";
      diagBtn.addEventListener("click", (e) => { e.stopPropagation(); sendDiagnostics(); });
      document.body.appendChild(diagBtn);
      timer = setInterval(render, 250);
    } else if (!on && el) {
      clearInterval(timer); el.remove(); el = null;
      gUsageAt = 0;   // the next open reads fresh counters
      if (benchBtn) { benchBtn.remove(); benchBtn = null; }
      const sb = document.getElementById("bench-suite-btn"); if (sb) sb.remove();
      const db = document.getElementById("diag-send-btn"); if (db) db.remove();
    }
  }
  window.toggleDebugHud = toggle;

  // ---- v3.10.81 full test: one tap runs the rotation test on 10 variants (each one needs a page load because pixel ratio,
  // style and labels are fixed at start), keeps the results in localStorage and shows one table at the end. ~3 minutes,
  // standing still. Finds what makes our map slow and whether a faster Google camera turns smoothly. ----
  const SUITE_KEY = "tesla_nav_bench_suite";
  // v3.10.93: Google 3D only (Samvel: "only the Google 3D map"). What makes it lighter on the MCU2: the traffic layer,
  // the picture resolution (?gscale), the camera rate (?gfps) and the 3D tilt (?gtilt). v3.10.98: the default is tilt 20 + 20/s with traffic
  // (traffic off never helped in the car); the rows compare the tilt; the last row is the v3.10.93 default (flat, 10/s).
  const SUITE = [
    { name: "Google 3D, უძრავი (ბრუნვის გარეშე)", q: "gmap3d=1&gzoom=17", google: true, idle: true },
    // v3.10.124/125/127: the default is the minimum (no traffic, camera 20/s, no markers, tilt 20, Google at pixel density 1); the rows add one thing back each
    { name: "ახალი მინიმუმი (ზუმი 17)", q: "gmap3d=1&gzoom=17", google: true },
    { name: "მინიმუმი + საცობები", q: "gmap3d=1&gzoom=17&gtraffic=1&gtrafficauto=0", google: true },
    { name: "მინიმუმი, ბრტყელი 0°", q: "gmap3d=1&gzoom=17&gtilt=0", google: true },
    // v3.10.128 (Samvel's photos of the Tesla's own map): the two Tesla-like looks, flat, alone and with traffic
    { name: "ტესლასავით: თანამგზავრი", q: "gmap3d=1&gzoom=17&glook=sat", google: true },
    { name: "ტესლასავით: მუქი", q: "gmap3d=1&gzoom=17&glook=dark", google: true },
    { name: "თანამგზავრი + საცობები", q: "gmap3d=1&gzoom=17&glook=sat&gtraffic=1&gtrafficauto=0", google: true },
    { name: "მუქი + საცობები", q: "gmap3d=1&gzoom=17&glook=dark&gtraffic=1&gtrafficauto=0", google: true },
    // v3.10.131: 📍 off (the second Map ID without places and buildings, GOOGLE_MAP_ID_CLEAN); without it these rows equal the ones above
    { name: "3D სუფთა (📍 გამორთ.)", q: "gmap3d=1&gzoom=17&gclean=1", google: true },
    { name: "მუქი სუფთა (📍 გამორთ.)", q: "gmap3d=1&gzoom=17&glook=dark&gclean=1", google: true },
    { name: "თანამგზავრი სუფთა (📍 გამორთ.)", q: "gmap3d=1&gzoom=17&glook=sat&gclean=1", google: true },
    { name: "⚡ Lite (3D)", q: "gmap3d=1&gzoom=17&tlite=1", google: true },   // v3.10.138: the Lite switch, to compare with row 1
    { name: "⚡ Lite მუქი", q: "gmap3d=1&gzoom=17&glook=dark&tlite=1", google: true }
  ];
  const suiteUrl = (i) => "/?suite=" + i + "&debug=1&" + SUITE[i].q;
  function readSuite() { try { return JSON.parse(localStorage.getItem(SUITE_KEY) || "null"); } catch (_) { return null; } }
  function startSuite() {
    try { localStorage.setItem(SUITE_KEY, JSON.stringify({ started: Date.now(), results: [] })); } catch (_) {}
    location.href = suiteUrl(0);
  }
  window.startBenchSuite = startSuite;
  async function suiteStep(i) {
    const step = SUITE[i];
    if (!step) return;
    showToast("🧪 სრული ტესტი " + (i + 1) + "/" + SUITE.length + ": " + step.name, "info", 4000);
    // let the map (and, for Google, Google mode) settle first
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      await new Promise((r) => setTimeout(r, 1000));
      let ready = step.google ? (window.GMapMode && window.GMapMode.isOpen() && window.GMapMode.isVector()) : (window.map && window.map.isStyleLoaded && window.map.isStyleLoaded() && window.map.areTilesLoaded());
      if (ready && !step.google && !MAP_RASTER && Date.now() - t0 > 6000) { try { ready = window.map.queryRenderedFeatures().length > 20; } catch (_) {} }   // streets really drawn (v3.10.82)
      if (ready && Date.now() - t0 > 6000) break;
    }
    let feats = null;
    if (!step.google && !MAP_RASTER) { try { feats = window.map.queryRenderedFeatures().length; } catch (_) {} }   // a picture map has no features
    const res = await runBench(step.google ? "google" : "ours", { idle: step.idle });
    if (res) res.empty = feats != null && feats <= 20;   // the streets never loaded: this row does not count
    const s = readSuite() || { started: Date.now(), results: [] };
    s.results[i] = Object.assign({ name: step.name }, res || { mapFps: 0, uiFps: 0, maxPauseMs: 0 });
    try { localStorage.setItem(SUITE_KEY, JSON.stringify(s)); } catch (_) {}
    location.href = i + 1 < SUITE.length ? suiteUrl(i + 1) : "/?suite=done&map=ours&debug=1";
  }
  function gpuName() {
    try {
      const gl = document.createElement("canvas").getContext("webgl");
      const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
      const name = gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : "არ არის";
      const lose = gl && gl.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext();   // free the test context at once
      return name.slice(0, 90);
    } catch (_) { return "?"; }
  }
  function showSuite() {
    const s = readSuite();
    if (!s || !s.results) return;
    const box = document.createElement("div");
    box.id = "bench-suite";
    box.style.cssText = "position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:100000;background:rgba(0,0,0,.92);color:#7CFC7C;font:12px/1.4 monospace;padding:12px 14px;border-radius:12px;border:1px solid #7CFC7C;white-space:pre;max-width:96vw;max-height:92vh;overflow:auto";
    const pad = (v, n) => String(v).padStart(n);
    const rows = s.results.map((r, i) => r
      ? pad(i + 1, 2) + ". " + r.name.padEnd(28) + pad(Math.round(r.uiFps), 3) + " fps " + pad(r.mapFps.toFixed(1), 4) + "/წმ " + pad(Math.round(r.maxPauseMs), 5) + " ms " +
        pad(r.longPct != null ? Math.round(r.longPct) + "%" : "-", 4) + " " + pad(r.gpsMsPerS != null ? Math.round(r.gpsMsPerS) : "-", 4) + pad(r.cpuMs != null ? Math.round(r.cpuMs) : "-", 5) + (r.tilt != null ? "  " + r.tilt + "°" : "") + (r.tilesMs ? "  ჩატ. " + (r.tilesMs / 1000).toFixed(1) + "წ" : "") + (r.rt && r.rt !== "VECTOR" ? "  ⚠ " + r.rt : "") + (r.empty ? "  ⚠ ცარიელი რუკა" : "")
      : pad(i + 1, 2) + ". —");
    box.textContent = "🧪 სრული ტესტი v" + APP_VERSION + "  (" + new Date(s.started).toLocaleString() + ")\n" +
      "სვეტები: ეკრანი fps · ხატვა/წმ · max გაჭედვა · პროცესორი დაკავებულია (%) · GPS (ms/წმ) · CPU-ს სიჩქარე (ms, ნაკლები = უკეთესი)\n" +
      "WebGL: " + gpuName() + "\n\n" + rows.join("\n") + "\n\nგადაუღე ფოტო და გაუგზავნე Claude-ს. დახურვა: შეეხე.";
    box.addEventListener("click", (e) => { e.stopPropagation(); box.remove(); });
    document.body.appendChild(box);
  }

  document.addEventListener("DOMContentLoaded", () => {
    const sm = /[?&]suite=(\d+|done)/.exec(location.search);
    if (sm) {
      setTimeout(() => { if (sm[1] === "done") showSuite(); else suiteStep(parseInt(sm[1], 10)); }, 500);
    }
    if (/[?&]debug=1/.test(location.search)) toggle(true);
    const sv = document.getElementById("speed-val");
    if (sv) sv.addEventListener("click", () => {
      const t = Date.now();
      taps = taps.filter(x => t - x < 3000); taps.push(t);
      if (taps.length >= 5) { taps = []; toggle(); }
    });
  });
})();
