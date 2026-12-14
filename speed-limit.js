/**
 * Speed Limit Engine (Automotive Road Speed Limit Detection & Warnings)
 * High-Precision Verified Speed Limit System for Georgia:
 * 1. Active Navigation Route Step (OSRM maxspeed & verified highway classifications)
 * 2. High-Precision Georgia Highway & Express Corridor Geofences (80, 70 km/h)
 * 3. Verified Georgian Municipal Urban Zones (60 km/h)
 * 4. Honest Fallback: Shows "—" when speed limit is unverified (NEVER guesses or triggers false alarms)
 * 5. Dynamic Visual Overspeed Warning: Pulses red ONLY when a verified numeric limit is exceeded by > 5 km/h
 *
 * OSM LAYER (v3.9): the posted limit is read from OpenStreetMap `maxspeed` tags (Overpass API, ~0.5 km tiles,
 * cached 24 h, LRU 40 tiles, back-off on failure). Confidence levels:
 *   confirmed = numeric OSM/OSRM maxspeed  -> shown as "60", red alarm allowed
 *   estimate  = hand-made corridors / city boxes / road-name rules -> shown as "~60", NO alarm (by default)
 *   unknown   -> "—"
 * A motorway/trunk without a maxspeed tag is never labelled with the city default.
 */

class SpeedLimitEngine {
  constructor(routingEngine = null) {
    this.routingEngine = routingEngine;
    this.currentLimit = null; // unknown until a real fix: never show a guessed number
    this.currentRoadName = "—";
    this.currentConfidence = "unknown"; // 'confirmed' | 'estimate' | 'unknown'
    this.OVERSPEED_ON_ESTIMATE = false; // red alarm only for CONFIRMED limits (set true to also alarm on estimates)
    this.lastSpeed = 0;

    // ---- OpenStreetMap (Overpass) layer ----
    this.osmEnabled = true;
    // v3.10.69 (audit H2): our server first (it caches every tile for 7 days and waits for Overpass as long as needed),
    // then the public servers directly (v3.10.68 mirrors)
    this.osmEndpoints = ["/api/overpass", "https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"];
    this.osmTileLat = 0.005;   // ~555 m
    this.osmTileLng = 0.007;   // ~520 m at Georgia's latitudes
    this.osmMaxTiles = 40;
    this.osmTtlMs = 24 * 3600 * 1000;
    this.osmMatchMeters = 22;  // nearest road must be within this distance of the GPS point
    this.osmTiles = new Map();   // "i,j" -> { t, ways }
    this.osmPending = new Map(); // "i,j" -> Promise
    this.osmFailCount = 0;
    this.osmFailUntil = 0;
    this.osmHeading = null;
    this.osmLastPos = null;
    this.fetchFn = (...a) => fetch(...a); // injectable for tests
    this.lastCheckPos = null;
    this.lastCheckTime = 0;

    // DOM Elements Cache
    this.badgeEl = null;
    this.valEl = null;

    // High-Precision Geometric Corridors for Georgia's High-Speed Express Roads
    this.corridors = [
      // 1. დავით აღმაშენებლის ხეივანი (80 კმ/სთ)
      {
        name: "დავით აღმაშენებლის ხეივანი",
        limit: 80,
        tolerance: 110,
        points: [
          [41.765, 44.775],
          [41.774, 44.774],
          [41.785, 44.773],
          [41.800, 44.770],
          [41.815, 44.763],
          [41.838, 44.755]
        ]
      },
      // 2. კახეთის გზატკეცილი (80 კმ/სთ)
      {
        name: "კახეთის გზატკეცილი",
        limit: 80,
        tolerance: 130,
        points: [
          [41.688, 44.858],
          [41.684, 44.882],
          [41.678, 44.912],
          [41.673, 44.945],
          [41.666, 44.975],
          [41.660, 45.010]
        ]
      },
      // 3. თბილისი - რუსთავის ავტობანი (80 კმ/სთ)
      {
        name: "თბილისი-რუსთავის ავტობანი",
        limit: 80,
        tolerance: 120,
        points: [
          [41.650, 44.885],
          [41.625, 44.910],
          [41.600, 44.935],
          [41.575, 44.960],
          [41.555, 44.985]
        ]
      },
      // 4. მტკვრის მარჯვენა სანაპირო (70 კმ/სთ)
      {
        name: "მტკვრის მარჯვენა სანაპირო",
        limit: 70,
        tolerance: 65,
        points: [
          [41.678, 44.832],
          [41.692, 44.810],
          [41.705, 44.798],
          [41.725, 44.788],
          [41.745, 44.780],
          [41.770, 44.778]
        ]
      },
      // 5. მტკვრის მარცხენა სანაპირო (70 კმ/სთ)
      {
        name: "მტკვრის მარცხენა სანაპირო",
        limit: 70,
        tolerance: 65,
        points: [
          [41.682, 44.836],
          [41.696, 44.814],
          [41.710, 44.802],
          [41.730, 44.792],
          [41.750, 44.784],
          [41.768, 44.782]
        ]
      },
      // 6. მარშალ გელოვანის გამზირი (70 კმ/სთ)
      {
        name: "მარშალ გელოვანის გამზირი",
        limit: 70,
        tolerance: 60,
        points: [
          [41.745, 44.778],
          [41.756, 44.776],
          [41.768, 44.774]
        ]
      },
      // 7. ჩაბუა ამირეჯიბის გზატკეცილი / ვერეს ხეობა (70 კმ/სთ)
      {
        name: "ჩაბუა ამირეჯიბის გზატკეცილი",
        limit: 70,
        tolerance: 60,
        points: [
          [41.714, 44.780],
          [41.715, 44.765],
          [41.718, 44.748]
        ]
      }
    ];

    // Verified Urban Bounding Boxes (Standard statutory 60 km/h in Georgian municipalities)
    this.urbanZones = [
      { name: "თბილისი", minLat: 41.640, maxLat: 41.820, minLng: 44.680, maxLng: 44.920 },
      { name: "ბათუმი", minLat: 41.580, maxLat: 41.680, minLng: 41.580, maxLng: 41.680 },
      { name: "ქუთაისი", minLat: 42.200, maxLat: 42.300, minLng: 42.620, maxLng: 42.750 },
      { name: "რუსთავი", minLat: 41.520, maxLat: 41.570, minLng: 44.950, maxLng: 45.040 },
      { name: "გორი", minLat: 41.960, maxLat: 42.000, minLng: 44.090, maxLng: 44.140 },
      { name: "ზუგდიდი", minLat: 42.490, maxLat: 42.530, minLng: 41.850, maxLng: 41.900 },
      { name: "ფოთი", minLat: 42.130, maxLat: 42.170, minLng: 41.650, maxLng: 41.720 },
      { name: "თელავი", minLat: 41.900, maxLat: 41.940, minLng: 45.450, maxLng: 45.510 },
      { name: "ხაშური", minLat: 41.980, maxLat: 42.010, minLng: 43.580, maxLng: 43.620 },
      { name: "სამტრედია", minLat: 42.140, maxLat: 42.170, minLng: 42.320, maxLng: 42.360 }
    ];
  }

  /**
   * Main periodic update called from updateVehicleMarker()
   */
  update(lat, lng, currentSpeedKmh = 0, headingDeg = null) {
    const now = performance.now();
    this.lastSpeedKmh = currentSpeedKmh;   // v3.10.155: read by checkUnpaved

    // Throttle checks: if vehicle moved < 25m and < 3s passed, check overspeed alert only
    if (this.lastCheckPos && (now - this.lastCheckTime < 3000)) {
      const d = this.haversineMeters(this.lastCheckPos.lat, this.lastCheckPos.lng, lat, lng);
      if (d < 25) {
        this.updateOverspeedUI(currentSpeedKmh);
        return;
      }
    }

    // Heading: explicit value, else derived from movement (>= 10 m since the last reference point)
    if (typeof headingDeg === "number" && isFinite(headingDeg)) {
      this.osmHeading = headingDeg;
    } else if (this.osmLastPos && this.haversineMeters(this.osmLastPos.lat, this.osmLastPos.lng, lat, lng) >= 10) {
      this.osmHeading = this.bearingDeg(this.osmLastPos.lat, this.osmLastPos.lng, lat, lng);
      this.osmLastPos = { lat, lng };
    }
    if (!this.osmLastPos) this.osmLastPos = { lat, lng };

    this.lastCheckPos = { lat, lng };
    this.lastCheckTime = now;
    this.lastSpeed = currentSpeedKmh;

    // Ask OSM for the tile under us and the one ahead (async, never blocks the UI)
    this.prefetchOsm(lat, lng);

    this.applyDetection(lat, lng, currentSpeedKmh);
  }

  applyDetection(lat, lng, currentSpeedKmh = 0) {
    const detected = this.detectSpeedLimit(lat, lng);
    this.limitChangeChime(detected.limit, currentSpeedKmh, Date.now(), detected.confidence);
    this.currentLimit = detected.limit;
    this.currentRoadName = detected.name;
    this.currentConfidence = detected.confidence || (detected.limit == null ? "unknown" : "estimate");
    this.renderUI(currentSpeedKmh);
  }

  /**
   * Deterministic verified multi-tier detection algorithm
   */
  detectSpeedLimit(lat, lng) {
    // Tier 0: OpenStreetMap maxspeed of the road we are actually on (cached tile lookup, synchronous)
    const osm = this.osmLookup(lat, lng);
    try { this.checkUnpaved(lat, lng, this.lastSpeedKmh || 0); } catch (_) {}   // v3.10.155
    try { this.checkLimitAhead(lat, lng); } catch (_) {}   // v3.10.156
    try { this.checkWayNotes(lat, lng, this.lastSpeedKmh || 0); } catch (_) {}   // v3.10.156
    if (osm && osm.limit != null) {
      return { limit: osm.limit, name: osm.name, source: "osm", confidence: osm.confidence };
    }
    // A motorway/trunk without a maxspeed tag must NOT inherit the city default
    const fastRoad = !!(osm && /^(motorway|trunk)(_link)?$/.test(osm.highway || ""));

    // Tier 1: Active Navigation Route Step Matching (highest priority when navigating)
    if (this.routingEngine && this.routingEngine.isNavigating && this.routingEngine.activeRoute) {
      const routeLimit = this.checkRouteStepLimit(lat, lng);
      if (routeLimit) return routeLimit;
    }

    // Tier 2: High-Precision Georgia Highway & Express Corridor Geofences (80 & 70 km/h)
    for (const c of this.corridors) {
      for (let i = 0; i < c.points.length - 1; i++) {
        const d = this.pointToSegmentDistanceMeters(
          lat, lng,
          c.points[i][0], c.points[i][1],
          c.points[i + 1][0], c.points[i + 1][1]
        );
        if (d <= c.tolerance) {
          return { limit: c.limit, name: c.name, source: "corridor", confidence: "estimate" };
        }
      }
    }

    // Tier 3: Verified Municipal Urban Zones (Standard 60 km/h in inhabited areas)
    for (const zone of this.urbanZones) {
      if (!fastRoad && lat >= zone.minLat && lat <= zone.maxLat && lng >= zone.minLng && lng <= zone.maxLng) {
        return { limit: 60, name: `${zone.name}-ს საქალაქო გზა`, source: "urban_zone", confidence: "estimate" };
      }
    }

    // Tier 4: Unverified Road — Display neutral "—" (No blind guessing, no false red alerts)
    return { limit: null, name: "შეზღუდვა დაუდასტურებელია", source: "unverified", confidence: "unknown" };
  }

  /**
   * Checks active route steps for verified road names or OSRM maxspeed metadata
   */
  checkRouteStepLimit(lat, lng) {
    const steps = this.routingEngine.steps;
    const curIdx = this.routingEngine.currentStepIndex || 0;
    const step = steps[curIdx] || steps[0];
    if (!step) return null;

    // Direct OSRM maxspeed tag if provided by routing server
    if (typeof step.maxspeed === "number" && step.maxspeed > 0) {
      return { limit: step.maxspeed, name: step.name || "მარშრუტი", source: "osrm_maxspeed", confidence: "confirmed" };
    }

    const name = (step.name || "").trim();

    // 110 km/h Motorway patterns (Strict matching: E60, ს-1, ს-2, ავტობანი)
    if (/(E[ -]?60|ს[ -]?1|ს[ -]?2|ავტობანი|Autobahn|Motorway)/i.test(name) && !/კახეთის/i.test(name)) {
      return { limit: 110, name: name || "ავტომაგისტრალი", source: "route_motorway", confidence: "estimate" };
    }

    // 80 km/h expressways
    if (/(აღმაშენებლის ხეივანი|Aghmashenebeli|კახეთის გზატკეცილი|Kakheti Highway|თბილისი-რუსთავი|რუსთავის ავტობანი)/i.test(name)) {
      return { limit: 80, name, source: "route_expressway_80", confidence: "estimate" };
    }

    // 70 km/h express roads
    if (/(სანაპირო|Sanapiro|გელოვანი|ამირეჯიბი|გმირთა მოედანი|ვარაზისხევი|თამარაშვილი|მაჭავარიანი|სალოსის გამზირი)/i.test(name)) {
      return { limit: 70, name, source: "route_expressway_70", confidence: "estimate" };
    }

    return null;
  }

  /**
   * Updates DOM Elements
   */
  renderUI(currentSpeedKmh = 0) {
    if (!this.valEl) this.valEl = document.getElementById("speed-limit-val");
    if (!this.badgeEl) this.badgeEl = document.getElementById("speed-limit-badge");

    const hasNum = typeof this.currentLimit === "number" && this.currentLimit > 0;
    const displayStr = hasNum
      ? (this.currentConfidence === "confirmed" ? String(this.currentLimit) : this.currentLimit + "?")   // v3.10.107: EU ISA marks an assumed limit with "?"
      : "—";
    if (this.badgeEl) this.badgeEl.classList.toggle("estimated", hasNum && this.currentConfidence !== "confirmed");

    if (this.valEl && this.valEl.textContent !== displayStr) {
      this.valEl.textContent = displayStr;
    }

    if (this.badgeEl) {
      this.badgeEl.title = (typeof this.currentLimit === "number")
        ? `სიჩქარის შეზღუდვა: ${this.currentLimit} კმ/სთ (${this.currentRoadName})${this.currentConfidence === "confirmed" ? "" : " — დაახლოებითი"}`
        : `სიჩქარის შეზღუდვა: უცნობია (${this.currentRoadName})`;
    }

    this.updateOverspeedUI(currentSpeedKmh);
  }

  /**
   * Visual Red Pulsing Warning when exceeding speed limit by > 5 km/h
   * Strict Safety Rule: Pulses ONLY when limit is verified numeric. NEVER on "—"!
   */
  updateOverspeedUI(currentSpeedKmh = 0) {
    if (!this.badgeEl) this.badgeEl = document.getElementById("speed-limit-badge");
    if (!this.badgeEl) return;

    const alarmAllowed = this.currentConfidence === "confirmed" ||
      (this.OVERSPEED_ON_ESTIMATE && this.currentConfidence === "estimate");
    const hasLimit = alarmAllowed && (typeof this.currentLimit === "number" && this.currentLimit > 0);
    // v3.10.160 (103) hysteresis: red at limit +6 and above, back to normal only after 2 s at limit +2 or below. At 64-66 km/h
    // in a 60 zone the badge no longer flips every second, and the chime's ISA delay does not restart at each dip.
    const now = Date.now();
    let isOverspeeding;
    if (!hasLimit) { isOverspeeding = false; this._calmSince = null; }
    else if (currentSpeedKmh > this.currentLimit + 5) { isOverspeeding = true; this._calmSince = null; }
    else if (this._speedingShown && currentSpeedKmh > this.currentLimit + 2) { isOverspeeding = true; this._calmSince = null; }
    else if (this._speedingShown) {
      if (this._calmSince == null) this._calmSince = now;
      isOverspeeding = now - this._calmSince < 2000;
    } else isOverspeeding = false;

    this.badgeEl.classList.toggle("speeding", isOverspeeding);
    if (this._speedingShown !== isOverspeeding) {
      this._speedingShown = isOverspeeding;
      // v3.10.157 (56): the speed number turns red too (Lite has no animation, so the static colour must carry the warning)
      const hud = this.badgeEl.closest ? this.badgeEl.closest(".car-hud-stats") : null;
      if (hud) hud.classList.toggle("overspeed", isOverspeeding);
    }
    this.overspeedChime(isOverspeeding, now, currentSpeedKmh, this.currentLimit);
  }

  /**
   * v3.10.107 (EU ISA 2021/1958, Annex I 3.5.2.1.4): how long an overspeed has to last before the sound, by how far over:
   * 130 % of the limit 3 s, 120 % 4 s, 110 % 5 s, just over 6 s. The red badge still comes at once (3.5.2.1.1: within 1.5 s).
   */
  static isaDelayMs(speedKmh, limitKmh) {
    const r = limitKmh > 0 ? speedKmh / limitKmh : 1;
    return r >= 1.3 ? 3000 : r >= 1.2 ? 4000 : r >= 1.1 ? 5000 : 6000;
  }

  /**
   * v3.10.107 (EU ISA 3.4.1.4): a soft ping when the shown limit changes (60 -> 40), only while driving (> 5 km/h), at most
   * once in 10 s (two roads side by side must not ping back and forth). The driver can switch it off in the settings
   * (localStorage limit_chime = "0"); the voice mute button silences it too.
   * v3.10.141 (Samvel): only CONFIRMED limits count. An estimate ("60?") neither pings nor becomes the "previous" limit, so
   * 60 -> 60? -> 60 stays silent and 60 -> 60? -> 40 pings once.
   */
  limitChangeChime(nextLimit, speedKmh = 0, now = Date.now(), confidence = "confirmed") {
    if (typeof nextLimit !== "number" || !(nextLimit > 0) || confidence !== "confirmed") return false;
    const prev = this._pingLimit;
    this._pingLimit = nextLimit;
    if (prev == null || prev === nextLimit || speedKmh <= 5) return false;
    let off = false;
    try { off = typeof localStorage !== "undefined" && localStorage.getItem("limit_chime") === "0"; } catch (_) {}
    if (off || (this._pingAt != null && now - this._pingAt < 10000)) return false;
    this._pingAt = now;
    const sa = typeof window !== "undefined" ? window.speechAssistant : null;
    if (sa && typeof sa.playChime === "function") { try { sa.playChime("default"); } catch (_) {} }
    return true;
  }

  /**
   * v3.10.72 (audit M5): one short alert chime when the driver goes over a CONFIRMED limit (+5 km/h), not a continuous alarm.
   * It sounds again only after the car was back under the limit for 10 s. Follows the voice mute button (speech.js).
   * v3.10.107: only when the overspeed lasts (isaDelayMs), so a short overtake stays silent.
   */
  overspeedChime(isOverspeeding, now = Date.now(), speedKmh = 0, limitKmh = 0) {
    if (!isOverspeeding) {
      this._overStart = null;
      if (this._overSince != null) { this._underSince = this._underSince || now; if (now - this._underSince >= 10000) { this._overSince = null; this._underSince = null; } }
      return false;
    }
    this._underSince = null;
    if (this._overSince != null) return false;
    if (this._overStart == null) this._overStart = now;
    if (now - this._overStart < SpeedLimitEngine.isaDelayMs(speedKmh, limitKmh)) return false;
    this._overSince = now;
    const sa = typeof window !== "undefined" ? window.speechAssistant : null;
    if (sa && typeof sa.playChime === "function") { try { sa.playChime("alert"); } catch (_) {} }
    return true;
  }

  // ===================== OpenStreetMap (Overpass) layer =====================
  bearingDeg(lat1, lon1, lat2, lon2) {
    const t = Math.PI / 180;
    const y = Math.sin((lon2 - lon1) * t) * Math.cos(lat2 * t);
    const x = Math.cos(lat1 * t) * Math.sin(lat2 * t) - Math.sin(lat1 * t) * Math.cos(lat2 * t) * Math.cos((lon2 - lon1) * t);
    return (Math.atan2(y, x) / t + 360) % 360;
  }

  tileIndex(lat, lng) { return [Math.floor(lat / this.osmTileLat), Math.floor(lng / this.osmTileLng)]; }
  tileKey(i, j) { return i + "," + j; }
  tileBounds(i, j) {
    return { s: i * this.osmTileLat, n: (i + 1) * this.osmTileLat, w: j * this.osmTileLng, e: (j + 1) * this.osmTileLng };
  }

  /** Request the tile under the car and the one ~400 m ahead. Returns a Promise (useful in tests). */
  prefetchOsm(lat, lng) {
    if (!this.osmEnabled) return Promise.resolve([]);
    const [i, j] = this.tileIndex(lat, lng);
    const jobs = [this.requestTile(i, j)];
    if (this.osmHeading != null) {
      const rad = this.osmHeading * Math.PI / 180;
      const aLat = lat + (400 * Math.cos(rad)) / 111320;
      const aLng = lng + (400 * Math.sin(rad)) / (111320 * Math.cos(lat * Math.PI / 180));
      const [ai, aj] = this.tileIndex(aLat, aLng);
      if (ai !== i || aj !== j) jobs.push(this.requestTile(ai, aj));
    }
    return Promise.all(jobs);
  }

  /**
   * v3.10.156 (43) "mountain pack": while parked before a long trip, the limit tiles along the first `maxKm` of the route are asked
   * one by one (1.2 s apart). Each answer is kept by the browser's HTTP cache (the server sends max-age 1 day), so the tiles are
   * there when the mobile signal is not. Returns how many tiles were fetched. Base map tiles are not included.
   */
  async prefetchRoute(coords, maxKm = 30, maxTiles = 60, gapMs = 1200) {
    if (!this.osmEnabled || !coords || coords.length < 2 || this._packBusy) return 0;
    this._packBusy = true;
    const keys = new Map();
    let acc = 0, since = 1e9;
    for (let k = 0; k < coords.length && keys.size < maxTiles; k++) {
      if (k > 0) { const d = this.haversineMeters(coords[k - 1][0], coords[k - 1][1], coords[k][0], coords[k][1]); acc += d; since += d; }
      if (acc > maxKm * 1000) break;
      if (since >= 300 || k === 0) { since = 0; const [i, j] = this.tileIndex(coords[k][0], coords[k][1]); keys.set(this.tileKey(i, j), [i, j]); }
    }
    let n = 0;
    try {
      for (const [i, j] of keys.values()) {
        if (this.osmTiles.has(this.tileKey(i, j))) continue;
        try { await this.fetchTile(i, j); n++; } catch (_) { break; }   // Overpass trouble: stop, the normal path still works
        await new Promise((r) => setTimeout(r, gapMs));
      }
    } finally { this._packBusy = false; }
    return n;
  }

  requestTile(i, j) {
    const key = this.tileKey(i, j);
    const hit = this.osmTiles.get(key);
    if (hit && Date.now() - hit.t < this.osmTtlMs) return Promise.resolve(hit);
    if (this.osmPending.has(key)) return this.osmPending.get(key);
    if (Date.now() < this.osmFailUntil) return Promise.resolve(null); // back-off after failures
    if (this.osmPending.size >= 2) return Promise.resolve(null);      // be polite to the public API

    const p = this.fetchTile(i, j)
      .then(tile => {
        this.osmFailCount = 0;
        this.osmFailUntil = 0;
        this.osmTiles.delete(key);
        this.osmTiles.set(key, tile);
        while (this.osmTiles.size > this.osmMaxTiles) this.osmTiles.delete(this.osmTiles.keys().next().value);
        if (this.lastCheckPos) this.applyDetection(this.lastCheckPos.lat, this.lastCheckPos.lng, this.lastSpeed || 0);
        return tile;
      })
      .catch(() => {
        this.osmFailCount++;
        this.osmFailUntil = Date.now() + Math.min(300000, 15000 * Math.pow(2, this.osmFailCount));
        return null;
      })
      .finally(() => { this.osmPending.delete(key); });
    this.osmPending.set(key, p);
    return p;
  }

  async fetchTile(i, j) {
    const b = this.tileBounds(i, j);
    const q = '[out:json][timeout:20];way[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street)(_link)?$"](' +
      b.s.toFixed(5) + "," + b.w.toFixed(5) + "," + b.n.toFixed(5) + "," + b.e.toFixed(5) + ");out tags geom;";
    let lastErr = null;
    for (const ep of this.osmEndpoints) {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 20000) : null;
      try {
        const res = await this.fetchFn(ep + "?data=" + encodeURIComponent(q), ctrl ? { signal: ctrl.signal } : undefined);
        if (!res.ok) throw new Error("Overpass HTTP " + res.status);
        return this.buildTile(await res.json());
      } catch (e) {
        lastErr = e;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastErr || new Error("Overpass failed");
  }

  buildTile(data) {
    const ways = [];
    for (const el of (data && data.elements) || []) {
      if (el.type !== "way" || !el.geometry || el.geometry.length < 2 || !el.tags) continue;
      const t = el.tags;
      ways.push({
        id: el.id,
        highway: t.highway,
        name: t.name || t["name:ka"] || t.ref || "",
        maxspeed: t.maxspeed,
        mType: t["maxspeed:type"] || "",
        mFwd: t["maxspeed:forward"],
        mBwd: t["maxspeed:backward"],
        unpaved: SpeedLimitEngine.isUnpaved(t.surface, t.highway, t.tracktype) || undefined,   // v3.10.155 (OSM surface)
        bus: SpeedLimitEngine.hasBusLane(t) || undefined,                                      // v3.10.156 (45)
        haz: SpeedLimitEngine.roadHazard(t.hazard) || undefined,                               // v3.10.156 (46)
        cond: t["maxspeed:conditional"] ? String(t["maxspeed:conditional"]).slice(0, 60) : undefined,
        ow: SpeedLimitEngine.oneway(t) || undefined,                                             // v3.10.157 (69)
        pts: el.geometry.map(g => [g.lat, g.lon])
      });
    }
    for (const w of ways) SpeedLimitEngine.wayBox(w);
    return { t: Date.now(), ways };
  }

  /** v3.10.159 (audit #6): the way's bounding box [minLat, minLng, maxLat, maxLng], made once (also for a tile built elsewhere). */
  static wayBox(w) {
    if (w.bb) return w.bb;
    let a = 90, b = 180, c = -90, d = -180;
    for (const p of w.pts) { if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1]; }
    return (w.bb = [a, b, c, d]);
  }

  /** v3.10.159 (audit #6): is (lat, lng) within padM metres of the way's box? The lookups below ran over every segment of every
   *  way in the tile (2-6 times a second while navigating); most ways are far away and are skipped by this test. */
  static nearBox(w, lat, lng, padM, kx) {
    const bb = w.bb || SpeedLimitEngine.wayBox(w), pl = padM / 110540, pg = padM / kx;
    return lat >= bb[0] - pl && lat <= bb[2] + pl && lng >= bb[1] - pg && lng <= bb[3] + pg;
  }

  /** "60", "60 km/h", "30 mph", "GE:urban" -> { limit, confidence } | null ("none", "signals", "60;80" ... -> null) */
  parseMaxspeed(v) {
    if (v == null) return null;
    const s = String(v).trim().toLowerCase();
    let m = s.match(/^(\d{1,3})(\s*km\/h)?$/);
    if (m) { const n = parseInt(m[1], 10); return n >= 5 && n <= 140 ? { limit: n, confidence: "confirmed" } : null; }
    m = s.match(/^(\d{1,3})\s*mph$/);
    if (m) { const n = Math.round(parseInt(m[1], 10) * 1.609); return n >= 5 && n <= 140 ? { limit: n, confidence: "confirmed" } : null; }
    if (/(^|:)urban$/.test(s)) return { limit: 60, confidence: "estimate" };
    return null;
  }

  /** Nearest drivable OSM way (within osmMatchMeters, heading-aware) from the cached tile; null if nothing known. */
  osmLookup(lat, lng) {
    if (!this.osmEnabled) return null;
    const [i, j] = this.tileIndex(lat, lng);
    const tile = this.osmTiles.get(this.tileKey(i, j));
    if (!tile) return null;
    const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540;
    let best = null;
    for (const w of tile.ways) {
      if (!SpeedLimitEngine.nearBox(w, lat, lng, this.osmMatchMeters, kx)) continue;
      const pts = w.pts;
      for (let k = 0; k < pts.length - 1; k++) {
        const ax = (pts[k][1] - lng) * kx, ay = (pts[k][0] - lat) * ky;
        const bx = (pts[k + 1][1] - lng) * kx, by = (pts[k + 1][0] - lat) * ky;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
        const d = Math.hypot(ax + t * dx, ay + t * dy);
        if (d > this.osmMatchMeters) continue;
        let score = d;
        if (this.osmHeading != null && l2 > 4) { // prefer the road we are travelling along (not a crossing one)
          const seg = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
          let diff = Math.abs(seg - this.osmHeading) % 180;
          if (diff > 90) diff = 180 - diff;
          score += diff > 45 ? 30 : diff * 0.25;
        }
        if (!best || score < best.score) best = { score, w, segBrg: l2 > 0 ? (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360 : null };
      }
    }
    if (!best) return null;
    const w = best.w;
    const parsed = this.parseMaxspeed(w.maxspeed) ||
      this.parseMaxspeed(w.mFwd != null && w.mFwd === w.mBwd ? w.mFwd : null) ||
      this.parseMaxspeed(w.mType);
    return {
      limit: parsed ? parsed.limit : null,
      confidence: parsed ? parsed.confidence : "unknown",
      highway: w.highway,
      name: w.name || w.highway,
      unpaved: !!w.unpaved,
      bus: !!w.bus,
      haz: w.haz || null,
      cond: w.cond || null,
      ow: w.ow || 0,
      segBrg: best.segBrg,
      id: w.id
    };
  }

  /** v3.10.156: points on the active OSRM route `aheads` metres ahead of the car: [{ lat, lng, ahead }] ([] when not navigating). */
  routeAhead(lat, lng, aheads) {
    const out = [], re = this.routingEngine;
    if (!(re && re.isNavigating && re.activeRoute && re.cumDist && re.cumDist.length && typeof re.progressMeters === "function")) return out;
    const coords = re.activeRoute.coordinates, cum = re.cumDist, prog = re.progressMeters({ lat, lng });
    // v3.10.159 (audit #7): the exact point `ahead` m on (interpolated, not the next polyline vertex, which may be far past it or
    // sit on a junction node shared with a crossing street) plus the route's heading there, so the lookup keeps to our road.
    let k = 0;
    for (const ahead of aheads) {   // aheads ascending: one pass
      const target = prog + ahead;
      while (k < cum.length - 2 && cum[k + 1] < target) k++;
      if (!(cum[k + 1] >= target) || !coords[k] || !coords[k + 1]) continue;
      const a = coords[k], b = coords[k + 1], seg = cum[k + 1] - cum[k], f = seg > 0 ? Math.max(0, Math.min(1, (target - cum[k]) / seg)) : 0;
      const kx = Math.cos(a[0] * Math.PI / 180);
      const heading = (Math.atan2((b[1] - a[1]) * kx, b[0] - a[0]) * 180 / Math.PI + 360) % 360;
      out.push({ lat: a[0] + f * (b[0] - a[0]), lng: a[1] + f * (b[1] - a[1]), ahead, heading });
    }
    return out;
  }

  /**
   * v3.10.156: a lower CONFIRMED limit on the route ahead ("→40 · 300 მ" over the badge), 100-600 m, at most every 3 s, cached
   * OSM tiles only. Never from an estimate ("60?"), never when today's limit is unknown. Returns { limit, ahead } or null.
   */
  checkLimitAhead(lat, lng, now = Date.now()) {
    if (now - (this._aheadAt || 0) < 3000) return this._ahead || null;
    this._aheadAt = now;
    let found = null;
    const cur = this.currentLimit;
    if (typeof cur === "number" && cur > 0) {
      const heading = this.osmHeading;
      try {
        for (const sp of this.routeAhead(lat, lng, [100, 200, 300, 400, 500, 600])) {
          this.osmHeading = isFinite(sp.heading) ? sp.heading : null;   // v3.10.159: the route's own direction there (not a crossing street)
          const w = this.osmLookup(sp.lat, sp.lng);
          if (w && w.confidence === "confirmed" && w.limit != null && w.limit <= cur - 10) { found = { limit: w.limit, ahead: sp.ahead }; break; }
          if (w && w.limit != null && w.limit !== cur) break;   // a different (higher or estimated) limit comes first: nothing to say
        }
      } finally { this.osmHeading = heading; }
    }
    this._ahead = found;
    if (typeof document !== "undefined") {
      const el = this._aheadEl || (this._aheadEl = document.getElementById("speed-limit-ahead"));
      if (el) {
        const txt = found ? "→" + found.limit + " · " + found.ahead + " მ" : "";
        if (el.textContent !== txt) el.textContent = txt;
        el.hidden = !found;
      }
    }
    return found;
  }

  /** v3.10.157 (69): is there a way within maxM that may be driven in direction hdg (a two-way road along it, or a one-way
   *  one pointing this way)? Used before a wrong-way warning: on a divided road the GPS may sit on the opposite carriageway. */
  legalWayNear(lat, lng, hdg, maxM = 35) {
    const [i, j] = this.tileIndex(lat, lng);
    const tile = this.osmTiles && this.osmTiles.get(this.tileKey(i, j));
    if (!tile) return false;
    const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540;
    const diff = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);
    for (const w of tile.ways) {
      if (!SpeedLimitEngine.nearBox(w, lat, lng, maxM, kx)) continue;
      const pts = w.pts;
      for (let k = 0; k < pts.length - 1; k++) {
        const ax = (pts[k][1] - lng) * kx, ay = (pts[k][0] - lat) * ky, bx = (pts[k + 1][1] - lng) * kx, by = (pts[k + 1][0] - lat) * ky;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        if (!(l2 > 0)) continue;
        const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2));
        if (Math.hypot(ax + t * dx, ay + t * dy) > maxM) continue;
        const brg = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
        const ow = w.ow || 0;
        if (ow === 0 ? Math.min(diff(brg, hdg), diff(brg + 180, hdg)) <= 40 : diff(ow === -1 ? brg + 180 : brg, hdg) <= 40) return true;
      }
    }
    return false;
  }

  /** v3.10.157 (69): OSM one-way direction: 1 = along the way's drawing, -1 = against it, 0 = both ways. Roundabouts and
   *  motorways are one-way by definition; "reversible" / alternating roads and bicycle-only exceptions count as two-way. */
  static oneway(t) {
    const v = String((t && t.oneway) || "").toLowerCase();
    if (v === "yes" || v === "true" || v === "1") return 1;
    if (v === "-1" || v === "reverse") return -1;
    if (v === "no" || v === "reversible" || v === "alternating") return 0;
    if (t && (t.junction === "roundabout" || t.junction === "circular" || /^motorway$/.test(t.highway || ""))) return 1;
    return 0;
  }

  /** v3.10.156 (45): a bus (or PSV) lane on this road: busway=*, lanes:bus / lanes:psv > 0, bus:lanes / psv:lanes with "designated". */
  static hasBusLane(t) {
    if (!t) return false;
    if (/^(lane|opposite_lane)$/.test(String(t.busway || t["busway:right"] || t["busway:both"] || t["busway:left"] || ""))) return true;
    if (parseInt(t["lanes:bus"] || t["lanes:psv"] || "0", 10) > 0) return true;
    return /designated/.test(String(t["bus:lanes"] || t["psv:lanes"] || t["bus:lanes:forward"] || t["psv:lanes:forward"] || ""));
  }

  /** v3.10.156 (46): OSM hazard=* values worth a warning -> Georgian text, else null. */
  static roadHazard(v) {
    const H = { falling_rocks: "ქვაცვენა", landslide: "მეწყერი", avalanche: "ზვავსაშიში", rockfall: "ქვაცვენა", ice: "ყინული", flooding: "დატბორვა", curves: "მოსახვევები", animal_crossing: "ცხოველები გზაზე", cattle: "საქონელი გზაზე" };
    return H[String(v || "").toLowerCase()] || null;
  }

  /**
   * v3.10.156 (45, 46): road notes from the same cached tiles: a bus lane on the car's road, a hazard sign (falling rocks …) on it or
   * on the route up to 500 m ahead, a conditional limit ("60 @ wet"). Each kind once per road per 15 min, at most every 5 s.
   */
  checkWayNotes(lat, lng, speedKmh, now = Date.now()) {
    if (!this.onWayNote || now - (this._noteAt || 0) < 5000 || !(speedKmh > 5)) return null;
    this._noteAt = now;
    this._noteSeen = this._noteSeen || new Map();
    const spots = [{ lat, lng, ahead: 0 }].concat(this.routeAhead(lat, lng, [250, 500]));
    const heading = this.osmHeading;
    for (const sp of spots) {
      if (sp.ahead) this.osmHeading = isFinite(sp.heading) ? sp.heading : null;   // v3.10.159: the route's direction there
      const w = this.osmLookup(sp.lat, sp.lng);
      this.osmHeading = heading;
      if (!w) continue;
      const kinds = [];
      if (w.haz) kinds.push({ kind: "hazard", value: w.haz });
      if (!sp.ahead && w.bus) kinds.push({ kind: "bus" });
      if (!sp.ahead && w.cond) kinds.push({ kind: "cond", value: w.cond });
      for (const k of kinds) {
        // OSM splits one avenue / mountain road into many short ways: the road's NAME is the key (+ 3 min per kind at least)
        const key = k.kind + ":" + (w.name || w.id) + ":" + (k.value || "");
        // v3.10.160 (102): a bus lane is told once per street per trip (2 h), not every 15 min
        if (now - (this._noteSeen.get(key) || 0) < (k.kind === "bus" ? 120 : 15) * 60000 || now - (this._noteSeen.get("kind:" + k.kind) || 0) < 3 * 60000) continue;
        this._noteSeen.set(key, now);
        this._noteSeen.set("kind:" + k.kind, now);
        if (this._noteSeen.size > 300) this._noteSeen.delete(this._noteSeen.keys().next().value);
        const note = Object.assign({ ahead: sp.ahead, name: w.name }, k);
        this.onWayNote(note);
        return note;
      }
    }
    return null;
  }

  /** v3.10.155: OSM surface values that mean a dirt / gravel road (a Tesla's low floor and tyres care). */
  static isUnpaved(surface, highway, tracktype) {
    const s = String(surface || "").toLowerCase();
    if (/^(unpaved|dirt|earth|ground|gravel|fine_gravel|compacted|mud|sand|grass|rock|pebblestone|woodchips)$/.test(s)) return true;
    return highway === "track" && /^grade[2-5]$/.test(String(tracktype || ""));
  }

  /**
   * v3.10.155: warns once per road when the car is on, or (navigating) about to reach, an unpaved road: the car's own spot and the
   * route 150 / 300 / 500 m ahead, from the cached OSM tiles only (no request). At most every 5 s; the same road again after 10 min.
   */
  checkUnpaved(lat, lng, speedKmh, now = Date.now()) {
    if (!this.onUnpaved || now - (this._unpavedAt || 0) < 5000) return null;
    this._unpavedAt = now;
    this._unpavedSeen = this._unpavedSeen || new Map();
    const spots = [{ lat, lng, ahead: 0 }].concat(this.routeAhead(lat, lng, [150, 300, 500]));
    const heading = this.osmHeading;
    for (const sp of spots) {
      if (sp.ahead) this.osmHeading = isFinite(sp.heading) ? sp.heading : null;   // v3.10.159: the route's direction there
      const w = this.osmLookup(sp.lat, sp.lng);
      this.osmHeading = heading;
      if (!w || !w.unpaved) continue;
      if (!sp.ahead && !(speedKmh > 5)) continue;   // parked on it: nothing to warn about yet
      const uk = w.name || w.id;   // v3.10.156: by road name (one road = many short OSM ways)
      const last = this._unpavedSeen.get(uk) || 0;
      if (now - last < 10 * 60000) continue;
      this._unpavedSeen.set(uk, now);
      if (this._unpavedSeen.size > 200) this._unpavedSeen.delete(this._unpavedSeen.keys().next().value);
      this.onUnpaved({ ahead: sp.ahead, name: w.name });
      return sp;
    }
    return null;
  }

  /**
   * Free-Driving Road Snapping (v3.9.2):
   * When driving without an active route, snaps vehicle heading to the nearest OSM road or corridor centerline
   * if the vehicle is within 18m and traveling along the road within ±28 deg.
   * Returns snapped bearing in degrees [0, 360), or null if not aligned with a road.
   */
  getRoadBearing(lat, lng, candidateHeading) {
    if (candidateHeading === null || candidateHeading === undefined) return null;
    const maxDistanceMeters = 18;
    const maxAngleTolerance = 28;

    // 1. Check cached OSM ways first
    const [i, j] = this.tileIndex(lat, lng);
    const tile = this.osmTiles.get(this.tileKey(i, j));
    let bestMatch = null;

    if (tile && tile.ways && tile.ways.length > 0) {
      const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540;
      for (const w of tile.ways) {
        if (!SpeedLimitEngine.nearBox(w, lat, lng, maxDistanceMeters, kx)) continue;
        const pts = w.pts;
        for (let k = 0; k < pts.length - 1; k++) {
          const ax = (pts[k][1] - lng) * kx, ay = (pts[k][0] - lat) * ky;
          const bx = (pts[k + 1][1] - lng) * kx, by = (pts[k + 1][0] - lat) * ky;
          const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
          if (l2 < 9) continue;
          const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2));
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d > maxDistanceMeters) continue;

          const segBearing = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
          const diffFwd = Math.abs(((segBearing - candidateHeading + 540) % 360) - 180);
          const oppBearing = (segBearing + 180) % 360;
          const diffBwd = Math.abs(((oppBearing - candidateHeading + 540) % 360) - 180);

          let chosenBearing = null;
          let minDiff = 999;
          if (diffFwd <= maxAngleTolerance) {
            chosenBearing = segBearing;
            minDiff = diffFwd;
          } else if (diffBwd <= maxAngleTolerance) {
            chosenBearing = oppBearing;
            minDiff = diffBwd;
          }

          if (chosenBearing !== null) {
            const score = d + minDiff * 0.25;
            if (!bestMatch || score < bestMatch.score) {
              bestMatch = { score, bearing: Math.round(chosenBearing) };
            }
          }
        }
      }
    }

    if (bestMatch) return bestMatch.bearing;

    // 2. Check Georgian high-speed corridors if OSM tile not loaded
    if (this.corridors && this.corridors.length > 0) {
      for (const corridor of this.corridors) {
        const pts = corridor.points;
        for (let k = 0; k < pts.length - 1; k++) {
          const d = this.pointToSegmentDistanceMeters(lat, lng, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]);
          if (d <= (corridor.tolerance || 60)) {
            const segBearing = this.bearingDeg(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]);
            const diffFwd = Math.abs(((segBearing - candidateHeading + 540) % 360) - 180);
            const oppBearing = (segBearing + 180) % 360;
            const diffBwd = Math.abs(((oppBearing - candidateHeading + 540) % 360) - 180);

            if (diffFwd <= maxAngleTolerance) {
              return Math.round(segBearing);
            }
            if (diffBwd <= maxAngleTolerance) {
              return Math.round(oppBearing);
            }
          }
        }
      }
    }

    return null;
  }

  // Trigonometry helpers
  haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  pointToSegmentDistanceMeters(pLat, pLng, aLat, aLng, bLat, bLng) {
    const dX = bLng - aLng;
    const dY = bLat - aLat;
    const lenSq = dX * dX + dY * dY;
    if (lenSq === 0) return this.haversineMeters(pLat, pLng, aLat, aLng);
    let t = ((pLng - aLng) * dX + (pLat - aLat) * dY) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const projLat = aLat + t * dY;
    const projLng = aLng + t * dX;
    return this.haversineMeters(pLat, pLng, projLat, projLng);
  }

  bearingDeg(lat1, lon1, lat2, lon2) {
    const toRad = deg => (deg * Math.PI) / 180;
    const toDeg = rad => (rad * 180) / Math.PI;
    const dLon = toRad(lon2 - lon1);
    const y = Math.sin(dLon) * Math.cos(toRad(lat2));
    const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
              Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
    let brng = toDeg(Math.atan2(y, x));
    return (brng + 360) % 360;
  }
}

window.SpeedLimitEngine = SpeedLimitEngine;
