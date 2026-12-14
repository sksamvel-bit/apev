/**
 * Routing Engine
 * Integrates OSRM driving routes, Turn-by-Turn maneuver translations,
 * active path tracking, Demo Drive Simulation, and Battery consumption estimates.
 */

class RoutingEngine {
  constructor(map, trafficEngine, trafficSignalsEngine, speechAssistant, batteryEngine) {
    this.map = map;
    this._routeGen = 0;   // v3.10.158: bumped by every route request, GO and cancel (stale answers are dropped)
    this.trafficEngine = trafficEngine;
    this.trafficSignalsEngine = trafficSignalsEngine;
    this.speech = speechAssistant;
    this.batteryEngine = batteryEngine;

    this.activeRoute = null;
    // Route geometry lives here (not only inside the map) so that it survives a map style switch
    this.routeGeo = { upcoming: RoutingEngine.emptyGeo(), passed: RoutingEngine.emptyGeo() };
    this.steps = [];
    this.currentStepIndex = 0;
    this.isNavigating = false;
    this.offRouteStrikes = 0;
    this.isRerouting = false;
    this.lastClosestIndex = 0;

    // Callbacks for UI updates
    this.onManeuverUpdate = null;
    this.onSummaryUpdate = null;
    this.onArrival = null;
    this.onPositionUpdate = null;

    // Alternatives (preview only): other OSRM routes drawn in grey, tap one (or its time label) to switch
    this.altRoutes = [];
    this.altCtx = null;
    this.altGeo = RoutingEngine.emptyGeo();
    this.altMarkers = [];
    this.onRouteSelected = null;

    this.registerMapLayers();
    if (map && typeof map.on === "function") {
      map.on("click", "route-alt-line", (e) => {
        const f = e && e.features && e.features[0];
        if (f && f.properties && f.properties.k != null) this.selectAlternative(Number(f.properties.k));
      });
    }
  }

  /** Keeps up to 2 genuinely different alternatives (not near-copies of the best route, not absurdly slow). */
  static pickAlternatives(routes) {
    const best = routes[0];
    const out = [];
    for (let k = 1; k < routes.length && out.length < 2; k++) {
      const r = routes[k];
      if (!r || !r.geometry || !r.geometry.coordinates || r.geometry.coordinates.length < 2) continue;
      if (r.duration > best.duration * 1.6 + 120) continue;
      const same = (o) => Math.abs(r.duration - o.duration) < o.duration * 0.03 && Math.abs(r.distance - o.distance) < o.distance * 0.03;
      if (same(best) || out.some((j) => same(routes[j]))) continue; // near-copy of the active route or of one already kept
      out.push(k);
    }
    return out;
  }

  static emptyGeo() {
    return { type: "FeatureCollection", features: [] };
  }

  static lineGeo(latlngs) {
    if (!latlngs || latlngs.length < 2) return RoutingEngine.emptyGeo();
    return {
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates: latlngs.map(p => [p[1], p[0]]) }
    };
  }

  /** Route line layers (MapLibre). Registered once; re-injected by the layer registry after every style switch. */
  registerMapLayers() {
    const reg = typeof window !== "undefined" ? window.layerRegistry : null;
    if (!reg) return;
    const round = { "line-cap": "round", "line-join": "round" };
    reg.register("route", {
      where: "labels",
      sources: () => ({
        "route-alt-source": { type: "geojson", data: this.altGeo },
        "route-passed-source": { type: "geojson", data: this.routeGeo.passed },
        "route-source": { type: "geojson", data: this.routeGeo.upcoming }
      }),
      layers: () => {
        const tl = typeof window !== "undefined" && window.__teslaLook && window.TeslaStyle ? window.TeslaStyle.routeColors(!!window.__night, window.__lookMode) : null;
        return [
        { id: "route-alt-casing", type: "line", source: "route-alt-source", layout: round,
          paint: { "line-color": "#ffffff", "line-width": 9, "line-opacity": 0.7 } },
        { id: "route-alt-line", type: "line", source: "route-alt-source", layout: round,
          paint: { "line-color": "#8a93a0", "line-width": 6, "line-opacity": 0.95 } },
        { id: "route-passed-line", type: "line", source: "route-passed-source", layout: round,
          paint: { "line-color": "#64748b", "line-width": 5, "line-opacity": 0.6 } },
        { id: "route-casing", type: "line", source: "route-source", layout: round,
          paint: { "line-color": tl ? tl.casing : "#003b66", "line-width": 10, "line-opacity": 0.75 } },
        { id: "route-line", type: "line", source: "route-source", layout: round,
          paint: { "line-color": tl ? tl.line : "#00d2ff", "line-width": 6, "line-opacity": 0.95 } }
        ];
      }
    });
  }

  setStepIndex(idx) {
    if (idx >= 0 && idx < this.steps.length) {
      this.currentStepIndex = idx;
      this.updateManeuverHUD(this.steps[idx], this.steps[idx].distanceMeters);
    }
  }

  parseCoord(pt) {
    if (!pt) return null;
    if (Array.isArray(pt) && pt.length >= 2) {
      const lat = Number(pt[0]);
      const lng = Number(pt[1]);
      if (!isNaN(lat) && !isNaN(lng) && isFinite(lat) && isFinite(lng)) return { lat, lng };
    }
    const lat = Number(pt.lat ?? pt.latitude);
    const lng = Number(pt.lng ?? pt.longitude ?? pt.lon);
    if (!isNaN(lat) && !isNaN(lng) && isFinite(lat) && isFinite(lng)) {
      return { lat, lng };
    }
    return null;
  }

  async calculateRoute(startLatLng, endLatLng, autoStart = false, opts = {}) {
    // Clear previous route only AFTER a new one was fetched successfully,
    // so network failure preserves active navigation.

    const start = this.parseCoord(startLatLng);
    const end = this.parseCoord(endLatLng);
    if (!start || !end) {
      throw new Error("არასწორი კოორდინატები");
    }
    // v3.10.158 (audit #3): a newer request, GO, or a cancel makes this answer stale: it must not replace that state
    // (a late reroute brought a cancelled trip back; a late "add a stop" answer stopped the trip GO had just started).
    const gen = ++this._routeGen;

    // Alternatives only for a preview (not while driving / rerouting: those must be fast and unambiguous)
    // v3.10.156: stops on the way (a charger): [{ lat, lng, name }]; OSRM gives no alternatives for more than two points
    const via = Array.isArray(opts.via) ? opts.via.map((v) => Object.assign(this.parseCoord(v) || {}, { name: v.name || "" })).filter((v) => isFinite(v.lat)).slice(0, 3) : [];
    opts.via = via;
    const wantAlt = !autoStart && opts.alternatives !== false && !via.length;
    const query = RoutingEngine.osrmQuery(start, end, wantAlt, opts.heading, via);

    const routingServers = [
      "https://router.project-osrm.org/route/v1/driving/",
      "https://routing.openstreetmap.de/routed-car/route/v1/driving/"
    ];

    let data = null;
    let lastError = null;

    for (const server of routingServers) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 9000); // 9 s timeout
      try {
        let response = await fetch(server + query, { signal: ctrl.signal });
        // v3.10.156: OSRM answers 400 (NoSegment / NoRoute) when no road leaves in the car's heading: once more without it
        if (!response.ok && opts.heading != null) response = await fetch(server + RoutingEngine.osrmQuery(start, end, wantAlt, null, via), { signal: ctrl.signal });
        if (!response.ok) {
          throw new Error(`Routing server (${new URL(server).hostname}) returned HTTP ${response.status}`);
        }
        let resJson = await response.json();
        // v3.10.156: a heading-bound reroute that finds no road in that direction (GPS heading off) -> once more without it
        if ((!resJson || !resJson.routes || !resJson.routes.length) && opts.heading != null) {
          const r2 = await fetch(server + RoutingEngine.osrmQuery(start, end, wantAlt, null, via), { signal: ctrl.signal });
          resJson = r2.ok ? await r2.json() : null;
        }
        if (resJson && resJson.routes && resJson.routes.length > 0) {
          data = resJson;
          break; // Succeeded!
        }
      } catch (err) {
        lastError = err;
        console.warn(`[Routing] Server ${server} failed, trying fallback:`, err.message);
      } finally {
        clearTimeout(timer);
      }
    }

    if (gen !== this._routeGen) return null;   // stale: callers treat null as "nothing to do"
    if (!data || !data.routes || data.routes.length === 0) {
      throw lastError || new Error("მარშრუტი ვერ მოიძებნა");
    }

    return this.applyRoute(data.routes, 0, start, end, endLatLng, autoStart, opts, wantAlt);
  }

  /** v3.10.160 (104): the arrival % after a reroute: the old arrival minus the energy of the extra km (old route's factor:
   *  climb, cold, calibration). null when there is nothing to carry over. */
  static carryBattery(oldBi, oldLeftKm, newKm, be) {
    if (!oldBi || !isFinite(oldBi.arrivalSoC) || !isFinite(oldLeftKm) || !isFinite(newKm) || !be || typeof be.getModelConfig !== "function") return null;
    const cfg = be.getModelConfig(), usable = cfg.usableKwh || cfg.batteryKwh;
    const dKwh = (newKm - oldLeftKm) * cfg.consumptionPer100Km / 100 * (oldBi.factor || 1);
    const arrival = Math.round(oldBi.arrivalSoC - dKwh / usable * 100);
    const BE = typeof BatteryEngine !== "undefined" ? BatteryEngine : (typeof window !== "undefined" ? window.BatteryEngine : null);
    return Object.assign({}, oldBi, { arrivalSoC: arrival, energyKwh: (parseFloat(oldBi.energyKwh) + dKwh).toFixed(1), status: BE && BE.statusOf ? BE.statusOf(arrival) : oldBi.status });
  }

  /** Makes routes[idx] the active route (used for the first calculation and when the user taps an alternative). */
  applyRoute(routes, idx, start, end, endLatLng, autoStart, opts, wantAlt) {
    this.clearRoute(); // success -> now replace the old route

    const route = routes[idx];
    const geojsonCoords = route.geometry.coordinates; // [lon, lat]
    const latlngs = geojsonCoords.map(c => [c[1], c[0]]);

    // Render realistic traffic colored segments
    const trafficDelayMin = this.trafficEngine
      ? this.trafficEngine.renderRouteCongestion(latlngs, route.duration)
      : 0;

    const distKm = route.distance / 1000;
    const batteryImpact = this.batteryEngine
      ? this.batteryEngine.calculateTripEnergy(distKm)
      : null;

    this.activeRoute = {
      distanceMeters: route.distance,
      durationSeconds: route.duration,
      coordinates: latlngs,
      rawSteps: RoutingEngine.joinLegs(route.legs),
      via: (opts && opts.via) || [],
      trafficDelayMin: trafficDelayMin,
      batteryImpact: batteryImpact,
      destination: end,
      destName: endLatLng.name || end.name || "დანიშნულების ადგილი"
    };

    this.lastClosestIndex = 0;
    this.offRouteStrikes = 0;
    this.arrivalFired = false;

    // Render route on map
    this.setRouteData(latlngs, []);
    if (wantAlt) this.setAlternatives(routes, idx, { start, end, endLatLng });

    // Fit bounds nicely with padding for the preview card. Not when navigation starts right away
    // (the camera follows the car) and not for a reroute (opts.fit === false keeps the driving zoom).
    if (opts.fit !== false && !autoStart && this.map && typeof this.map.fitBounds === "function") {
      if (typeof window !== "undefined" && typeof window.onBeforeRouteFit === "function") window.onBeforeRouteFit();
      const bounds = this.getLngLatBounds(geojsonCoords);
      if (bounds) {
        this.map.fitBounds(bounds, {
          padding: { top: 40, bottom: 40, left: 420, right: 40 },
          duration: 800,
          maxZoom: 17
        });
      }
    }

    // Parse Turn-by-Turn Steps
    if (route.legs && route.legs.length) {
      this.parseSteps(RoutingEngine.joinLegs(route.legs), latlngs);
    }

    // Initial Summary update
    this.updateRouteSummary({ lat: start.lat, lng: start.lng });

    // Fetch additional traffic signals along route bounds
    if (this.trafficSignalsEngine && typeof this.trafficSignalsEngine.fetchSignalsAlongRoute === "function") {
      this.trafficSignalsEngine.fetchSignalsAlongRoute(latlngs);
    }

    if (autoStart) {
      this.startNavigation(!!opts.silent);
    }

    return this.activeRoute;
  }

  /** Draw the other routes in grey with a "N წთ (+M)" label each. */
  setAlternatives(routes, activeIdx, ctx) {
    this.altCtx = { routes, ctx };
    const best = routes[activeIdx];
    const alts = routes.map((r, k) => k).filter((k) => k !== activeIdx);
    // keep only distinct, reasonable ones (relative to the ACTIVE route; routes[0] is OSRM's fastest)
    const base = [best].concat(alts.map((k) => routes[k]));
    const mainPts = best.geometry.coordinates;
    const margin = Math.min(1000, best.distance * 0.15);
    const keep = [];
    const labelPos = {};
    RoutingEngine.pickAlternatives(base).map((j) => alts[j - 1]).forEach((k) => {
      // A real alternative leaves the main route by at least 400 m somewhere away from start/end
      // (OSRM also returns tiny U-turn loops at the ends: those are noise, not choices)
      const dv = RoutingEngine.divergence(routes[k].geometry.coordinates, mainPts, margin);
      if (dv.pos && dv.maxDist >= 400) { keep.push(k); labelPos[k] = dv.pos; }
    });
    this.altRoutes = keep;
    const feats = keep.map((k) => ({
      type: "Feature", properties: { k },
      geometry: { type: "LineString", coordinates: routes[k].geometry.coordinates }
    }));
    this.altGeo = { type: "FeatureCollection", features: feats };
    this.pushAltData();
    this.clearAltMarkers();
    if (typeof document === "undefined" || !this.map || typeof maplibregl === "undefined") return;
    keep.forEach((k) => {
      const r = routes[k];
      const mins = Math.max(1, Math.round(r.duration / 60));
      const diff = Math.round((r.duration - best.duration) / 60);
      const el = document.createElement("div");
      el.className = "route-alt-label";
      el.textContent = mins + " წთ" + (diff !== 0 ? " (" + (diff > 0 ? "+" : "") + diff + ")" : "");
      // v3.10.157 (74): "+3 წთ · −6 კმ · 2 ნაკლები 📷" against the chosen route (cameras within 30 m of each line)
      const NE = typeof window !== "undefined" && window.NavExtras;
      if (NE && NE.altLabel) {
        try {
          const cams = (window.camerasEngine && window.camerasEngine.cameras) || [];
          const ll = (g) => g.coordinates.map((c) => [c[1], c[0]]);
          if (best._cams == null) best._cams = NE.countNear(ll(best.geometry), cams, 30);
          el.textContent = NE.altLabel({ durSec: r.duration, distM: r.distance, cams: NE.countNear(ll(r.geometry), cams, 30) }, { durSec: best.duration, distM: best.distance, cams: best._cams });
        } catch (_) {}
      }
      el.addEventListener("click", (ev) => { ev.stopPropagation(); this.selectAlternative(k); });
      try { this.altMarkers.push(new maplibregl.Marker({ element: el }).setLngLat(labelPos[k]).addTo(this.map)); } catch (_) {}
    });
  }

  /**
   * How far (m) the alternative really leaves the main route, and where: the vertex of the alternative that is
   * farthest from the main route, ignoring the first/last `margin` metres. Returns { maxDist, pos } (pos = [lng, lat],
   * also the best place for the label).
   */
  static divergence(altCoords, mainCoords, margin) {
    const kx = 111139 * Math.cos(mainCoords[0][1] * Math.PI / 180), ky = 111139;
    const first = mainCoords[0], last = mainCoords[mainCoords.length - 1];
    const stepM = Math.max(1, Math.floor(mainCoords.length / 1500));
    const stepA = Math.max(1, Math.floor(altCoords.length / 80));
    const dist = (a, p) => Math.hypot((a[0] - p[0]) * kx, (a[1] - p[1]) * ky);
    let best = null, bd = -1;
    for (let i = 0; i < altCoords.length; i += stepA) {
      const a = altCoords[i];
      if (dist(a, first) < margin || dist(a, last) < margin) continue;
      let md = Infinity;
      for (let j = 0; j < mainCoords.length; j += stepM) {
        const d = dist(a, mainCoords[j]);
        if (d < md) md = d;
      }
      if (md > bd) { bd = md; best = a; }
    }
    return { maxDist: bd, pos: best };
  }

  pushAltData() {
    if (!this.map || typeof this.map.getSource !== "function") return;
    const src = this.map.getSource("route-alt-source");
    if (src && typeof src.setData === "function") src.setData(this.altGeo);
  }

  clearAltMarkers() {
    this.altMarkers.forEach((m) => { try { m.remove(); } catch (_) {} });
    this.altMarkers = [];
  }

  /** Switch the preview to alternative k (index in the OSRM answer). No refit: the user keeps the view. */
  selectAlternative(k) {
    if (!this.altCtx || this.isNavigating || !this.altCtx.routes[k]) return null;
    const { routes, ctx } = this.altCtx;
    const route = this.applyRoute(routes, k, ctx.start, ctx.end, ctx.endLatLng, false, { fit: false }, true);
    if (typeof this.onRouteSelected === "function") this.onRouteSelected(route);
    return route;
  }

  parseSteps(rawSteps, allLatlngs) {
    this.steps = [];
    if (!rawSteps || rawSteps.length === 0) return;

    rawSteps.forEach((step, idx) => {
      const maneuver = step.maneuver || {};
      const type = maneuver.type || "continue";
      const modifier = maneuver.modifier || "";
      const streetName = step.name ? step.name.trim() : "გზა";

      let instruction = "იარეთ პირდაპირ";
      let icon = "straight";

      if (type === "depart") {
        instruction = "დაიწყეთ მოძრაობა";
        icon = "straight";
      } else if (type === "arrive" && step._stop) {
        instruction = "გაჩერება";   // v3.10.156: a stop on the way (no recorded clip: shown, the chime plays)
        icon = "arrive";
      } else if (type === "arrive") {
        instruction = "მიხვედით დანიშნულების ადგილზე";
        icon = "arrive";
      } else if (type === "roundabout" || type === "rotary") {
        instruction = "შედით წრიულ მოძრაობაზე";
        icon = "roundabout";
      } else if (modifier.includes("left")) {
        instruction = modifier.includes("slight") ? "ოდნავ მარცხნივ" : "მოუხვიეთ მარცხნივ";
        icon = "turn-left";
      } else if (modifier.includes("right")) {
        instruction = modifier.includes("slight") ? "ოდნავ მარჯვნივ" : "მოუხვიეთ მარჯვნივ";
        icon = "turn-right";
      } else if (modifier.includes("uturn")) {
        instruction = "მობრუნდით უკან";
        icon = "u-turn";
      }

      const loc = maneuver.location ? [maneuver.location[1], maneuver.location[0]] : [0, 0];

      this.steps.push({
        index: idx,
        instruction: instruction,
        streetName: streetName,
        distanceMeters: Math.round(step.distance || 0),
        durationSec: Math.round(step.duration || 0),
        location: loc,
        icon: icon,
        // v3.10.160 (98): the same maneuver names (and so the same arrows) as the Google map: slight, sharp, fork, ramp, merge
        maneuver: typeof window !== "undefined" && window.GMapMode && typeof window.GMapMode.osrmManeuver === "function" ? window.GMapMode.osrmManeuver(type, modifier) : null,
        exit: (type === "roundabout" || type === "rotary") && maneuver.exit > 0 ? maneuver.exit : null,   // v3.10.156
        side: type === "arrive" ? RoutingEngine.destSide(modifier) : null,
        stop: !!step._stop,   // v3.10.156: which side of the street the destination is
        lanes: RoutingEngine.laneArrows(step.intersections && step.intersections[0] && step.intersections[0].lanes)   // v3.10.155
      });
    });
    // v3.10.156: two maneuvers close together: "then left" on the first one (shown, not spoken: there is no recorded clip)
    for (let k = 0; k < this.steps.length - 1; k++) {
      const nx = this.steps[k + 1];
      if (this.steps[k].distanceMeters < 150 && /turn-left|turn-right|slight/.test(nx.icon || "")) this.steps[k].then = /left/.test(nx.icon) ? "მარცხნივ" : "მარჯვნივ";
    }

    // Cumulative distance along the route polyline + position of every maneuver ON the route
    const cum = [0];
    for (let k = 1; k < allLatlngs.length; k++) {
      cum.push(cum[k - 1] + this.haversineMeters(allLatlngs[k - 1][0], allLatlngs[k - 1][1], allLatlngs[k][0], allLatlngs[k][1]));
    }
    this.cumDist = cum;
    this.stepRouteDist = [];
    let from = 0;
    this.steps.forEach((s, k) => {
      if (k === 0) { this.stepRouteDist.push(0); return; }
      if (k === this.steps.length - 1) { this.stepRouteDist.push(cum[cum.length - 1]); return; }
      let best = from, bd = Infinity;
      for (let j = from; j < allLatlngs.length; j++) {
        const d = this.haversineMeters(s.location[0], s.location[1], allLatlngs[j][0], allLatlngs[j][1]);
        if (d < bd) { bd = d; best = j; }
      }
      from = best;
      this.stepRouteDist.push(cum[best]);
    });

    this.currentStepIndex = 0;
    this.isNavigating = false;
    this.announced = new Set();
    // v3.10.156 (30): sharp curves of the route, once per route (not at the junctions: those are the turns)
    try { this.curves = RoutingEngine.sharpCurves(allLatlngs, cum, this.stepRouteDist); } catch (_) { this.curves = []; }
    this.curveWarned = new Set();
  }

  /**
   * v3.10.156: sharp bends along the polyline: the route sampled every 20 m, the direction change over 40 m on each side gives the
   * radius (r = 40 m / angle). Bends tighter than ~120 m whose safe speed √(3 m/s² · r) is 60 km/h or less, 50 m+ away from a
   * maneuver: [{ atM, r, vKmh }] (atM = distance along the route of the tightest point).
   */
  static sharpCurves(latlngs, cum, avoidAt) {
    if (!latlngs || latlngs.length < 3) return [];
    const total = cum[cum.length - 1], STEP = 20, pts = [];
    let k = 0;
    for (let d = 0; d <= total && pts.length < 20000; d += STEP) {
      while (k < cum.length - 2 && cum[k + 1] < d) k++;
      const seg = cum[k + 1] - cum[k], f = seg > 0 ? Math.min(1, (d - cum[k]) / seg) : 0;
      pts.push([latlngs[k][0] + f * (latlngs[k + 1][0] - latlngs[k][0]), latlngs[k][1] + f * (latlngs[k + 1][1] - latlngs[k][1])]);
    }
    const brg = (a, b) => { const r = Math.PI / 180, y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r), x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r); return Math.atan2(y, x); };
    const out = [];
    let cur = null;
    for (let i = 2; i < pts.length - 2; i++) {
      let dth = Math.abs(brg(pts[i], pts[i + 2]) - brg(pts[i - 2], pts[i]));
      if (dth > Math.PI) dth = 2 * Math.PI - dth;
      const r = dth > 0.01 ? 40 / dth : Infinity, atM = i * STEP;
      if (r < 120 && !(avoidAt || []).some((m) => Math.abs(m - atM) < 50)) {
        if (cur && atM - cur.end <= 40) { cur.end = atM; if (r < cur.r) { cur.r = r; cur.atM = atM; } }
        else { if (cur) out.push(cur); cur = { atM, end: atM, r }; }
      }
    }
    if (cur) out.push(cur);
    return out.map((c) => ({ atM: c.atM, r: Math.round(c.r), vKmh: Math.round(Math.sqrt(3 * c.r) * 3.6) })).filter((c) => c.vKmh <= 60);
  }

  /** v3.10.156 (32): the point `m` metres along the active route, with the route's direction there: { lat, lng, heading } or null. */
  pointAtDistance(m) {
    const coords = this.activeRoute && this.activeRoute.coordinates, cum = this.cumDist;
    if (!coords || !cum || cum.length < 2) return null;
    m = Math.max(0, Math.min(cum[cum.length - 1], m));
    let k = 0;
    while (k < cum.length - 2 && cum[k + 1] < m) k++;
    const seg = cum[k + 1] - cum[k], f = seg > 0 ? (m - cum[k]) / seg : 0, a = coords[k], b = coords[k + 1];
    const r = Math.PI / 180, y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r), x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r);
    return { lat: a[0] + f * (b[0] - a[0]), lng: a[1] + f * (b[1] - a[1]), heading: (Math.atan2(y, x) / r + 360) % 360 };
  }

  /** v3.10.156: a sharp curve 80-350 m ahead and the car 15+ km/h too fast for it: one warning per curve. */
  checkCurve(progress, speedKmh) {
    for (const c of this.curves || []) {
      const ahead = c.atM - progress;
      if (ahead < 80) continue;
      if (ahead > 350) break;
      if (speedKmh > c.vKmh + 15 && !this.curveWarned.has(c.atM)) {
        this.curveWarned.add(c.atM);
        if (typeof window !== "undefined" && window.showToast) window.showToast("↩️ მკვეთრი მოსახვევი " + Math.round(ahead / 10) * 10 + " მ-ში: ~" + c.vKmh + " კმ/სთ", "warning", 4000);
        this.say("ყურადღება, მკვეთრი მოსახვევი");
        return c;
      }
    }
    return null;
  }

  // Distance travelled along the route (projection onto the current segment)
  progressMeters(pos) {
    const coords = this.activeRoute.coordinates;
    const cum = this.cumDist;
    const i = Math.max(0, Math.min(this.lastClosestIndex, coords.length - 2));
    const a = coords[i], b = coords[i + 1];
    const cos = Math.cos(pos.lat * Math.PI / 180);
    const abx = (b[1] - a[1]) * cos, aby = b[0] - a[0];
    const apx = (pos.lng - a[1]) * cos, apy = pos.lat - a[0];
    const l2 = abx * abx + aby * aby;
    let t = l2 ? (apx * abx + apy * aby) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return cum[i] + t * (cum[i + 1] - cum[i]);
  }

  /** One voice at a time: while Google mode (gmap.js) navigates, its own prompts speak and this route stays quiet. */
  say(text) {
    if (this.speech && !(typeof window !== "undefined" && window.__gmapNavigating)) this.speech.speak(text);
  }

  // Voice prompts BEFORE the maneuver (500 / 200 m / now; 800 / 300 / 80 m above 70 km/h)
  announceApproach(step, idx, dist, speedKmh) {
    if (!this.speech || idx === 0 || !step) return;
    if (step.icon === "straight" && step.instruction === "იარეთ პირდაპირ") return;   // v3.10.160 (94): nothing to do there
    // v3.10.160 (94): distances by speed (the same as gmap.js voiceTiers): the last prompt 4-7 s before the turn
    const tiers = speedKmh > 100 ? [800, 500, 200] : (speedKmh > 70 ? [800, 300, 100] : (speedKmh >= 30 ? [500, 200, 50] : [300, 100, 50]));
    let crossed = -1;
    tiers.forEach((t, k) => {
      if (dist <= t && !this.announced.has(k)) { this.announced.add(k); crossed = k; }
    });
    if (crossed < 0) return; // if several tiers crossed at once, only the closest is spoken
    const street = step.streetName && step.streetName !== "გზა" ? ` ${step.streetName}-ზე` : "";
    let text;
    if (crossed === tiers.length - 1) {
      text = `${step.instruction}${street}`;
    } else {
      const rounded = Math.max(10, Math.round(dist / 10) * 10);
      text = `${rounded} მეტრში, ${step.instruction}${street}`;
    }
    this.say(text);
  }

  /** Remove the grey alternatives (lines + labels) without touching the active route. */
  clearAlternatives() {
    this.altRoutes = [];
    this.altCtx = null;
    this.altGeo = RoutingEngine.emptyGeo();
    this.pushAltData();
    this.clearAltMarkers();
  }

  /** v3.10.155: navigation events for drive-extras.js (learned roads, the ETA link). */
  emitNav(type, detail) {
    try { if (typeof window !== "undefined" && window.dispatchEvent && typeof CustomEvent === "function") window.dispatchEvent(new CustomEvent("nav:" + type, { detail: Object.assign({ src: "osrm" }, detail || {}) })); } catch (_) {}
  }

  startNavigation(silent = false) {
    this._routeGen = (this._routeGen || 0) + 1;   // v3.10.158: GO wins over a route answer still on its way
    this.clearAlternatives(); // driving: only the chosen route stays on the map (fewer layers/markers on the MCU2)
    const wasNav = this.isNavigating;
    this.isNavigating = true;
    const ar = this.activeRoute;
    if (!wasNav && !this.isRerouting && !this._navQuiet && ar) this.emitNav("start", { dest: ar.destination ? { lat: ar.destination.lat, lng: ar.destination.lng, name: ar.destName } : null, durSec: ar.durationSeconds || null, distM: ar.distanceMeters || null });
    this.announced = new Set();
    if (this.steps.length > 0) {
      this.updateManeuverHUD(this.steps[this.currentStepIndex], this.steps[this.currentStepIndex].distanceMeters);
      if (this.speech && !silent) {
        let voiceText = "მარშრუტი დაწყებულია. ";
        const firstStep = this.steps[this.currentStepIndex];
        if (firstStep) {
          voiceText += `${firstStep.instruction}`;
          if (firstStep.streetName && firstStep.streetName !== "გზა") {
            voiceText += ` ${firstStep.streetName}-ზე`;
          }
        }
        this.say(voiceText);
      }
    }
  }

  updateVehiclePosition(currentLatLng, speedKmh = 0, headingDeg = 0) {
    if (!this.isNavigating || !this.activeRoute || this.steps.length === 0) return null;

    // 1. Dynamic Polyline Trimming & Off-Route Detection
    const coords = this.activeRoute.coordinates;
    if (coords && coords.length > 1) {
      let minDeviation = Infinity;
      let bestSegIndex = this.lastClosestIndex;

      // Local search window around last known position for high performance
      const searchStart = Math.max(0, this.lastClosestIndex - 2);
      const searchEnd = Math.min(coords.length - 1, this.lastClosestIndex + 30);

      for (let i = searchStart; i < searchEnd; i++) {
        const d = this.distanceToSegmentMeters(currentLatLng, coords[i], coords[i + 1]);
        if (d < minDeviation) {
          minDeviation = d;
          bestSegIndex = i;
        }
      }

      // If deviation is high in local window, do a global scan in case vehicle jumped
      if (minDeviation > 45) {
        for (let i = 0; i < coords.length - 1; i++) {
          const d = this.distanceToSegmentMeters(currentLatLng, coords[i], coords[i + 1]);
          if (d < minDeviation) {
            minDeviation = d;
            bestSegIndex = i;
          }
        }
      }

      this.lastClosestIndex = bestSegIndex;

      // Dynamically trim polylines: passed part is gray, upcoming part is cyan
      // OPTIMIZATION: only rebuild and redraw if segment advanced or vehicle moved > 15m
      // Prevents 10,000 throwaway array objects/sec and continuous canvas repaints on Intel Atom
      const segChanged = bestSegIndex !== this.lastTrimSegIndex;
      let movedEnough = true;
      if (!segChanged && this.lastTrimPos) {
        const dLat = Math.abs(currentLatLng.lat - this.lastTrimPos.lat);
        const dLng = Math.abs(currentLatLng.lng - this.lastTrimPos.lng);
        if (dLat < 0.00012 && dLng < 0.00015) movedEnough = false; // ~15m
      }

      // v3.10.159 (audit #8): above ~45 km/h "moved 15 m" was true on every fix, so both route lines were rebuilt and sent to
      // MapLibre's worker once a second (and built for nothing while Google mode hides this map). Now at most every 1.5 s, and
      // while hidden only the position is kept; the lines are built once when the map shows again.
      if (segChanged || movedEnough) {
        this.lastTrimSegIndex = bestSegIndex;
        this.lastTrimPos = { lat: currentLatLng.lat, lng: currentLatLng.lng };
        this._trimPending = { idx: bestSegIndex, pos: { lat: currentLatLng.lat, lng: currentLatLng.lng } };
      }
      const trimNow = Date.now();
      if (this._trimPending && !this.mapHidden && trimNow - (this.lastTrimAt || 0) >= 1500) {
        this.lastTrimAt = trimNow;
        this.drawTrim();
      }

      // Off-route check: > 38 meters deviation for 3 consecutive GPS updates
      // v3.10.160 (95): only while moving (8+ km/h): standing GPS drift is not a missed turn
      if (minDeviation > 38 && !(typeof speedKmh === "number" && speedKmh < 8)) {
        this.offRouteStrikes++;
        if (this.offRouteStrikes >= 3 && !this.isRerouting) {
          this.triggerAutoReroute(currentLatLng);
        }
      } else {
        this.offRouteStrikes = 0;
      }
    }

    // Step logic driven by progress ALONG the route (immune to skipped GPS fixes)
    const progress = this.progressMeters(currentLatLng);
    let idx = this.currentStepIndex;
    while (idx < this.steps.length - 1 && this.stepRouteDist[idx] < progress - 20) idx++;
    if (idx !== this.currentStepIndex) {
      this.currentStepIndex = idx;
      this.announced = new Set();
    }
    const step = this.steps[idx];
    if (!step) return null;
    const distToManeuver = Math.max(0, Math.round(this.stepRouteDist[idx] - progress));

    // v3.10.156: a stop on the way counts as reached within 120 m (a later reroute no longer goes back to it)
    const via = this.activeRoute.via;
    if (via && via.length && !this.deadReckoning) for (const v of via) if (!v.done && this.haversineMeters(currentLatLng.lat, currentLatLng.lng, v.lat, v.lng) < 120) {
      v.done = true;
      if (typeof window !== "undefined" && window.showToast) window.showToast("⚡ გაჩერება: " + (v.name || "მიხვედით"), "success", 5000);
      if (typeof this.onViaDone === "function") this.onViaDone();
    }

    // Arrival (fires once)
    const totalLen = this.cumDist[this.cumDist.length - 1];
    if (!this.arrivalFired && !this.deadReckoning && idx >= this.steps.length - 1 && totalLen - progress < 40) {
      this.arrivalFired = true;
      const last = this.steps[this.steps.length - 1];
      this.emitNav("arrive", { pos: currentLatLng, side: last && last.side });
      if (this.onArrival) this.onArrival();
    }

    this._hudKmh = speedKmh;   // v3.10.157 (61): the "turn now" distance depends on the speed
    this.updateManeuverHUD(step, distToManeuver);
    this.announceApproach(step, idx, distToManeuver, speedKmh);
    try { this.checkCurve(progress, speedKmh); } catch (_) {}   // v3.10.156

    // Check upcoming traffic signal
    let upcomingSignal = null;
    if (this.trafficSignalsEngine && this.activeRoute.coordinates) {
      upcomingSignal = this.trafficSignalsEngine.findUpcomingSignal(
        currentLatLng, headingDeg, this.activeRoute.coordinates
      );
    }

    // Update summary ETA & remaining distance
    this.updateRouteSummary(currentLatLng);
    if (Date.now() - (this.navEvtAt || 0) > 15000) {   // v3.10.155: every 15 s, for the ETA link
      this.navEvtAt = Date.now();
      const rem = this.remainingRouteMeters(currentLatLng), tot = this.activeRoute.distanceMeters || 1;
      this.emitNav("eta", { pos: currentLatLng, remainM: Math.round(rem), remainSec: Math.round((this.activeRoute.durationSeconds || 0) * Math.min(1, rem / tot)), name: this.activeRoute.destName });
    }

    return upcomingSignal;
  }

  async triggerAutoReroute(currentLatLng) {
    if (this.isRerouting || !this.activeRoute || !this.activeRoute.destination) return;
    if (Date.now() - (this.lastRerouteAt || 0) < 10000) return; // 10 s back-off
    this.lastRerouteAt = Date.now();
    this.isRerouting = true;
    this.offRouteStrikes = 0;

    const dest = this.activeRoute.destination;
    const destName = this.activeRoute.destName;

    if (window.showToast) {
      window.showToast("🔄 მარშრუტს აცდით — ახლდება...", "info", 3000);
    }
    if (this.speech) {
      this.say("მარშრუტს აცდით. ახალი მარშრუტი ითვლება.");
    }

    try {
      dest.name = destName;
      this._navQuiet = true;   // clearRoute() inside resets isRerouting; this keeps the trip events quiet until the new route runs
      const cf = typeof window !== "undefined" ? window.__carFix : null;   // heading only when moving (a parked GPS heading is noise)
      const heading = cf && typeof cf.headingDeg === "number" && isFinite(cf.headingDeg) && cf.speedMs > 3 ? cf.headingDeg : null;
      const via = ((this.activeRoute && this.activeRoute.via) || []).filter((v) => !v.done);   // stops not reached yet stay
      // v3.10.160 (104): the trip's arrival % goes on from the old estimate: the new route only adds (or saves) its extra km.
      // It used to restart from the start % on the remaining km, so the arrival % jumped UP after each reroute.
      const oldBi = this.activeRoute && this.activeRoute.batteryImpact ? Object.assign({}, this.activeRoute.batteryImpact) : null;
      const oldLeftKm = this.remainingRouteMeters(currentLatLng) / 1000;
      let fresh = null;
      try { fresh = await this.calculateRoute(currentLatLng, dest, true, { fit: false, silent: true, heading, via }); } finally { this._navQuiet = false; }
      if (!fresh) return;   // v3.10.158: cancelled or replaced while the reroute was on its way
      if (this.activeRoute) this.activeRoute.batteryImpact = RoutingEngine.carryBattery(oldBi, oldLeftKm, (this.activeRoute.distanceMeters || 0) / 1000, this.batteryEngine) || this.activeRoute.batteryImpact;
      this.emitNav("reroute", { from: currentLatLng, durSec: this.activeRoute && this.activeRoute.durationSeconds });
    } catch (err) {
      console.warn("Auto-reroute failed (old route kept):", err);
      if (window.showToast) window.showToast("გადათვლა ვერ მოხერხდა — ძველი მარშრუტი რჩება", "error", 3000);
    } finally {
      this.isRerouting = false;
    }
  }

  distanceToSegmentMeters(p, a, b) {
    const latMid = (p.lat * Math.PI) / 180;
    const cosLat = Math.cos(latMid);
    const mPerDegLat = 111139;
    const mPerDegLng = 111139 * cosLat;

    const px = p.lng * mPerDegLng;
    const py = p.lat * mPerDegLat;
    const ax = a[1] * mPerDegLng;
    const ay = a[0] * mPerDegLat;
    const bx = b[1] * mPerDegLng;
    const by = b[0] * mPerDegLat;

    const abx = bx - ax;
    const aby = by - ay;
    const segLenSq = abx * abx + aby * aby;
    if (segLenSq === 0) {
      return Math.hypot(px - ax, py - ay);
    }
    const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / segLenSq));
    const projX = ax + t * abx;
    const projY = ay + t * aby;
    return Math.hypot(px - projX, py - projY);
  }

  // v3.10.155: real lanes from OSM turn:lanes via OSRM (step.lanes); none when OSM has no lane data there
  getLaneGuidance(icon, step) {
    return (step && step.lanes) || [];
  }

  /**
   * v3.10.155: OSRM lanes ([{ indications: ["left","straight"], valid }]) -> [{ arrow, recommended }] for the HUD, or [] when there is
   * nothing to choose (fewer than 2 lanes, or every lane is fine / none is). valid = a lane that takes the route's turn.
   */
  /**
   * v3.10.156: the OSRM query. heading (deg, while driving): the route must leave in the car's direction (bearings ±45°) and not
   * start with a U-turn (continue_straight), so a reroute no longer says "turn around" on a road where the car can just go on.
   */
  static osrmQuery(start, end, wantAlt, heading, via) {
    const pts = [start].concat(via || [], [end]);
    let q = pts.map((p) => `${p.lng},${p.lat}`).join(";") + `?overview=full&geometries=geojson&steps=true&alternatives=${wantAlt ? "true" : "false"}`;
    if (heading != null && isFinite(heading)) q += `&bearings=${Math.round(((heading % 360) + 360) % 360)},45${";".repeat(pts.length - 1)}&continue_straight=true`;
    return q;
  }

  /** v3.10.156: the steps of every leg as one list: a stop's "arrive" says "stop", the next leg's "depart" is dropped. */
  static joinLegs(legs) {
    const out = [];
    (legs || []).forEach((leg, li) => {
      const last = li === legs.length - 1;
      for (const st of (leg && leg.steps) || []) {
        const t = st.maneuver && st.maneuver.type;
        if (li > 0 && t === "depart") continue;
        out.push(!last && t === "arrive" ? Object.assign({}, st, { _stop: true }) : st);
      }
    });
    return out;
  }

  /** v3.10.156: the HUD's second line: destination side, roundabout exit number, "then left", else the street name. */
  static hudStreet(step) {
    if (step.stop) return "⚡ გაჩერება" + (step.side ? (step.side === "left" ? " მარცხნივ" : " მარჯვნივ") : "") + " · " + step.streetName;
    if (step.side) return step.side === "left" ? "📍 დანიშნულება მარცხენა მხარესაა" : "📍 დანიშნულება მარჯვენა მხარესაა";
    const bits = [];
    if (step.atSignal) bits.push("🚦 შუქნიშანზე");
    if (step.exit) bits.push((step.exit === 1 ? "1-ლი" : "მე-" + step.exit) + " გასასვლელი");
    bits.push(step.streetName);
    if (step.then) bits.push("↳ შემდეგ " + step.then);
    return bits.join(" · ");
  }

  /** v3.10.156: OSRM arrive modifier -> "left" | "right" | null (straight / unknown: nothing said). */
  static destSide(modifier) {
    const m = String(modifier || "");
    return /left/.test(m) ? "left" : /right/.test(m) ? "right" : null;
  }

  static laneArrows(lanes) {
    if (!Array.isArray(lanes) || lanes.length < 2 || lanes.length > 8) return [];
    const valid = lanes.filter((l) => l && l.valid).length;
    if (!valid || valid === lanes.length) return [];
    const A = { "sharp left": "↙", left: "←", "slight left": "↖", straight: "↑", none: "↑", "slight right": "↗", right: "→", "sharp right": "↘", uturn: "↶" };
    return lanes.map((l) => {
      const ind = (l && Array.isArray(l.indications) ? l.indications : []).filter((x) => A[x]);
      return { arrow: (ind.length ? ind.slice(0, 2).map((x) => A[x]).join("") : "↑"), recommended: !!(l && l.valid) };
    });
  }

  updateManeuverHUD(step, distMeters) {
    // v3.10.156 (31): a turn at a traffic light says so ("🚦 შუქნიშანზე"), from the light tiles already loaded
    if (step && step.atSignal !== true && distMeters < 400 && /turn|slight/.test(step.icon || "") && this.trafficSignalsEngine &&
        typeof this.trafficSignalsEngine.signalNear === "function" && Date.now() - (step._sigAt || 0) > 3000) {
      step._sigAt = Date.now();
      try { step.atSignal = this.trafficSignalsEngine.signalNear(step.location[0], step.location[1], 30); } catch (_) {}
    }
    if (this.onManeuverUpdate && step) {
      // v3.10.157 (60): stepped (0.1 km / 50 m / 10 m), so the digits change less often while the driver glances at them
      const NE = typeof window !== "undefined" && window.NavExtras;
      let formattedDist = NE && NE.stepDist ? NE.stepDist(distMeters) : (distMeters > 950
        ? `${(distMeters / 1000).toFixed(1)} კმ`
        : `${distMeters} მ`);

      this.onManeuverUpdate({
        instruction: step.instruction,
        streetName: RoutingEngine.hudStreet(step),
        distanceStr: formattedDist,
        icon: step.icon,
        maneuver: step.maneuver || null,
        distM: distMeters,
        kmh: this._hudKmh || 0,
        lanes: distMeters < 1000 ? this.getLaneGuidance(step.icon, step) : []   // v3.10.155: only on the approach
      });
    }
  }

  // Remaining distance ALONG the route (O(1) instant lookup from precomputed cumDist)
  remainingRouteMeters(currentLatLng) {
    if (!this.activeRoute) return 0;
    if (!this.cumDist || this.cumDist.length === 0) return this.activeRoute.distanceMeters || 0;
    const totalLen = this.cumDist[this.cumDist.length - 1];
    const progress = this.progressMeters(currentLatLng);
    return Math.max(0, totalLen - progress);
  }

  updateRouteSummary(currentLatLng) {
    if (!this.activeRoute || !this.activeRoute.coordinates || !this.onSummaryUpdate) return;

    const total = this.activeRoute.distanceMeters || 1;
    const remainingMeters = Math.min(total, this.remainingRouteMeters(currentLatLng));
    const remainingKm = remainingMeters / 1000;
    // Time: OSRM duration scaled by remaining fraction (same basis as the preview card)
    const remainingMinutes = Math.max(1, Math.round((this.activeRoute.durationSeconds * (remainingMeters / total)) / 60));

    const now = new Date();
    now.setMinutes(now.getMinutes() + remainingMinutes);
    const etaStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    // Arrival SoC = start SoC - energy for WHOLE trip: constant, does not creep up while driving
    this.onSummaryUpdate({
      distanceKm: remainingKm.toFixed(1),
      durationMin: remainingMinutes,
      etaStr: etaStr,
      batteryImpact: this.activeRoute.batteryImpact
    });
  }

  clearRoute() {
    this._trimPending = null; this.lastTrimAt = 0;
    this._routeGen = (this._routeGen || 0) + 1;   // v3.10.158: a cancel wins over a route answer still on its way
    if (this.isNavigating && !this._navQuiet) this.emitNav("stop");   // a reroute replaces the route: same trip, no stop/start
    this.isNavigating = false;
    this.offRouteStrikes = 0;
    this.isRerouting = false;
    this.lastClosestIndex = 0;
    this.setRouteData([], []);
    this.clearAlternatives();
    if (this.trafficEngine) {
      this.trafficEngine.clearRouteTraffic();
    }
    this.activeRoute = null;
    this.steps = [];
  }

  /** Store the route geometry and push it to the map when the sources exist (they do not during a style switch). */
  setRouteData(upcomingLatLngs, passedLatLngs) {
    this.routeGeo.upcoming = RoutingEngine.lineGeo(upcomingLatLngs);
    this.routeGeo.passed = RoutingEngine.lineGeo(passedLatLngs);
    this.pushRouteData();
  }

  /** v3.10.94: while Google mode covers this map, the 1 Hz progress updates are kept and not drawn (each one re-parsed
   *  the line and re-rendered the hidden map on the MCU2); the latest geometry is drawn once when the map shows again. */
  setMapHidden(on) {
    this.mapHidden = !!on;
    if (!this.mapHidden) { if (this._trimPending) this.drawTrim(); else this.pushRouteData(); }
  }

  /** v3.10.159: builds the passed / upcoming lines for the last kept progress point and draws them. */
  drawTrim() {
    const t = this._trimPending, coords = this.activeRoute && this.activeRoute.coordinates;
    this._trimPending = null;
    if (!t || !coords) return;
    const passedPart = coords.slice(0, t.idx + 1);
    passedPart.push([t.pos.lat, t.pos.lng]);
    const upcomingPart = [[t.pos.lat, t.pos.lng], ...coords.slice(t.idx + 1)];
    this.setRouteData(upcomingPart, passedPart);
  }

  pushRouteData() {
    if (this.mapHidden) return;
    if (!this.map || typeof this.map.getSource !== "function") return;
    const up = this.map.getSource("route-source");
    const pa = this.map.getSource("route-passed-source");
    if (up && typeof up.setData === "function") up.setData(this.routeGeo.upcoming);
    if (pa && typeof pa.setData === "function") pa.setData(this.routeGeo.passed);
  }

  getLngLatBounds(coords) {
    if (!coords || coords.length === 0) return null;
    let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
    for (const c of coords) {
      const lng = c[0], lat = c[1];
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    return [[minLng, minLat], [maxLng, maxLat]];
  }

  getCurrentSegmentBearing() {
    if (!this.isNavigating || !this.activeRoute || !this.activeRoute.coordinates) return null;
    const coords = this.activeRoute.coordinates;
    const idx = Math.max(0, this.lastClosestIndex || 0);
    for (let i = idx; i < Math.min(coords.length - 1, idx + 10); i++) {
      const p1 = coords[i];
      const p2 = coords[i + 1];
      const d = this.haversineMeters(p1[0], p1[1], p2[0], p2[1]);
      if (d >= 2) {
        return Math.round(this.calculateBearing(p1[0], p1[1], p2[0], p2[1]));
      }
    }
    return null;
  }

  calculateBearing(lat1, lon1, lat2, lon2) {
    const toRad = deg => deg * Math.PI / 180;
    const toDeg = rad => rad * 180 / Math.PI;

    const dLon = toRad(lon2 - lon1);
    const y = Math.sin(dLon) * Math.cos(toRad(lat2));
    const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
              Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);

    let brng = toDeg(Math.atan2(y, x));
    return (brng + 360) % 360;
  }

  haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }
}

window.RoutingEngine = RoutingEngine;
