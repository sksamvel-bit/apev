/**
 * trip-log.js - the car's own trip log (v3.10.154): distance, time, moving time, average and top speed of every drive.
 *
 * Local only: kept in this browser's localStorage (tesla_nav_trips, the last 50 trips), never sent to the server. A trip starts
 * when the car moves (5+ km/h) and ends after 5 minutes standing still (or at the next start of the app if it was closed
 * meanwhile); trips under 300 m are not kept. Fixes worse than 50 m accuracy and GPS jumps are skipped. Cost per GPS fix: one
 * distance calculation; the running trip is written to localStorage at most every 30 s.
 *
 * UMD: the pure TripLog class runs under Node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TripLog = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const KEY = "tesla_nav_trips", CUR_KEY = "tesla_nav_trip_cur";
  const START_KMH = 5, MOVING_KMH = 3, STOP_MS = 5 * 60 * 1000, MIN_TRIP_M = 300, MAX_ACC_M = 50, MAX_TRIPS = 50, SAVE_MS = 30000;

  function distanceM(a, b) {
    const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lng - a.lng) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }

  class TripLog {
    constructor(opts = {}) {
      this.storage = opts.storage !== undefined ? opts.storage : (typeof localStorage !== "undefined" ? localStorage : null);
      this.onEnd = opts.onEnd || null;
      this.trips = this._read(KEY, []);
      this.cur = this._read(CUR_KEY, null);
      this.prev = null;
      this.savedAt = 0;
      if (!Array.isArray(this.trips)) this.trips = [];
      if (this.cur && !(this.cur.start > 0)) this.cur = null;
    }
    _read(k, d) { try { const v = JSON.parse((this.storage && this.storage.getItem(k)) || "null"); return v == null ? d : v; } catch (_) { return d; } }
    _write(k, v) { try { if (!this.storage) return; if (v == null) this.storage.removeItem(k); else this.storage.setItem(k, JSON.stringify(v)); } catch (_) {} }

    /** A trip left open by a closed app ends at its last movement (called at start and with every fix). */
    checkStale(now) {
      if (this.cur && now - this.cur.lastMove > STOP_MS) this._finish();
    }

    /** One GPS fix: { t (ms), lat, lng, kmh, acc }. */
    update(fix) {
      if (!fix || !isFinite(fix.t) || !isFinite(fix.lat) || !isFinite(fix.lng) || !isFinite(fix.kmh)) return;
      if (fix.acc != null && fix.acc > MAX_ACC_M) return;
      this.checkStale(fix.t);
      const p = this.prev;
      this.prev = fix;
      if (!this.cur) {
        if (fix.kmh >= START_KMH) {
          this.cur = { start: fix.t, end: fix.t, lastMove: fix.t, distM: 0, movingMs: 0, maxKmh: Math.round(fix.kmh), from: [+fix.lat.toFixed(3), +fix.lng.toFixed(3)], to: null };
        }
        return;
      }
      const c = this.cur;
      if (p && fix.t > p.t) {
        const dt = fix.t - p.t, seg = distanceM(p, fix);
        // a GPS jump (faster than 250 km/h between two fixes) or a long gap is not driving
        if (dt <= 10000 && seg / (dt / 1000) < 70 && (fix.kmh >= MOVING_KMH || p.kmh >= MOVING_KMH)) {
          c.distM += seg;
          c.movingMs += dt;
        }
      }
      if (fix.kmh >= MOVING_KMH) { c.lastMove = fix.t; c.end = fix.t; c.to = [+fix.lat.toFixed(3), +fix.lng.toFixed(3)]; }
      c.maxKmh = Math.max(c.maxKmh, Math.round(fix.kmh));
      if (fix.t - this.savedAt > SAVE_MS) { this.savedAt = fix.t; this._write(CUR_KEY, c); }
    }

    _finish() {
      const c = this.cur;
      this.cur = null;
      this._write(CUR_KEY, null);
      if (!c || c.distM < MIN_TRIP_M) return null;
      const trip = { start: c.start, end: c.end, km: Math.round(c.distM / 100) / 10, min: Math.round((c.end - c.start) / 60000), movingMin: Math.round(c.movingMs / 60000),
        avgKmh: c.movingMs > 0 ? Math.round(c.distM / 1000 / (c.movingMs / 3600000)) : 0, maxKmh: c.maxKmh, from: c.from, to: c.to };
      this.trips.push(trip);
      while (this.trips.length > MAX_TRIPS) this.trips.shift();
      this._write(KEY, this.trips);
      if (this.onEnd) { try { this.onEnd(trip); } catch (_) {} }
      return trip;
    }

    /** Saves the running trip now (page hidden / closed). */
    flush() { if (this.cur) this._write(CUR_KEY, this.cur); }
    clear() { this.trips = []; this._write(KEY, []); }
    list() { return this.trips.slice().reverse(); }
  }

  /** "12.4 კმ · 23 წთ · საშ. 32 · მაქს. 71 კმ/სთ" */
  function summary(t) {
    return t.km.toFixed(1) + " კმ · " + t.min + " წთ · საშ. " + t.avgKmh + " · მაქს. " + t.maxKmh + " კმ/სთ";
  }

  /** Browser part: one TripLog fed by app.js (window.__tripHook), the summary as a toast when a trip ends. */
  function mount() {
    if (typeof window === "undefined" || window.tripLog) return window && window.tripLog;
    const log = new TripLog({ onEnd: (t) => { if (window.showToast) window.showToast("🧾 მგზავრობა: " + summary(t), "info", 6000); } });
    log.checkStale(Date.now());
    window.tripLog = log;
    window.__tripHook = (fix) => log.update(fix);
    window.addEventListener("pagehide", () => log.flush());
    return log;
  }

  return { TripLog, summary, mount, distanceM, KEY, CUR_KEY };
});

if (typeof window !== "undefined" && window.TripLog && typeof document !== "undefined") window.TripLog.mount();
