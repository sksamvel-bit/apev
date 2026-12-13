/**
 * accel-timer.js - GPS acceleration timer: 0–100 km/h and 400 m from a standstill (v3.10.153, URL flag ?accel=1 only).
 *
 * Off by default and costs nothing then: app.js loads this file only when the URL has ?accel=1, and the GPS handler only checks
 * window.__accelHook. No taps while driving: the timer arms itself when the car has stood still for 1 s, starts when it moves,
 * and stops by itself at 100 km/h + 400 m (or when the driver lifts off). Results stay on this device (localStorage).
 *
 * Accuracy: the car's browser gives about one GPS fix a second, so the moments of 0, 100 km/h and 400 m are interpolated
 * between fixes (constant acceleration between two fixes). Expect a few tenths of a second, not a drag strip's timing gear.
 * For a closed track only: the card says so.
 *
 * UMD: the pure AccelTimer class runs under Node tests; mount() is the browser part.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.AccelTimer = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const STORAGE_KEY = "tesla_nav_accel";
  const STILL_KMH = 1.5;      // standing still at or below this
  const START_KMH = 3;        // moving at or above this
  const TARGET_KMH = 100;
  const DIST_M = 400;
  const STILL_MS = 1000;      // stand still this long to arm
  const MAX_RUN_MS = 45000;   // a run longer than this is not a sprint
  const LIFT_KMH = 15;        // this far below the run's top speed = the driver lifted off: the run ends
  const MAX_GAP_MS = 4000;    // a longer hole in the GPS spoils the timing

  function distanceM(a, b) {
    const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lng - a.lng) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }

  class AccelTimer {
    constructor(opts = {}) {
      this.storage = opts.storage !== undefined ? opts.storage : (typeof localStorage !== "undefined" ? localStorage : null);
      this.state = "idle";          // idle | armed | running | done
      this.prev = null;
      this.stillSince = null;
      this.run = null;
      this.last = null;             // the last finished run
      this.results = this._load();
    }

    _load() {
      try { const a = JSON.parse((this.storage && this.storage.getItem(STORAGE_KEY)) || "[]"); return Array.isArray(a) ? a : []; } catch (_) { return []; }
    }
    _save() {
      try { if (this.storage) this.storage.setItem(STORAGE_KEY, JSON.stringify(this.results.slice(-10))); } catch (_) {}
    }
    best() {
      let b = null;
      for (const r of this.results) if (r.t100 && (!b || r.t100 < b)) b = r.t100;
      return b;
    }

    /** One GPS fix: { t (ms, the fix's own timestamp), kmh, lat, lng }. Returns this.view(). */
    update(fix) {
      if (!fix || !isFinite(fix.t) || !isFinite(fix.kmh) || !isFinite(fix.lat) || !isFinite(fix.lng)) return this.view();
      const p = this.prev;
      if (p && fix.t <= p.t) return this.view();   // the same fix again
      this.prev = fix;
      if (!p || fix.t - p.t > MAX_GAP_MS) {
        if (this.state === "running") this.state = "idle", this.run = null;
        this.stillSince = fix.kmh <= STILL_KMH ? fix.t : null;
        return this.view();
      }
      if (this.state === "running") return this._running(p, fix);

      if (fix.kmh <= STILL_KMH) {
        if (this.stillSince == null) this.stillSince = fix.t;
        if (fix.t - this.stillSince >= STILL_MS) this.state = "armed";
      } else {
        this.stillSince = null;
        if (this.state === "armed" && fix.kmh >= START_KMH && p.kmh <= STILL_KMH) {
          // started between p and fix; the exact moment is worked out at the next fix (needs the acceleration)
          this.state = "running";
          this.run = { tStill: p.t, first: fix, t0: null, dist: distanceM(p, fix), maxKmh: fix.kmh, t100: null, t400: null, v400: null };
        } else if (this.state === "armed") this.state = "idle";   // rolled off slowly: not a launch
      }
      return this.view();
    }

    _running(p, fix) {
      const run = this.run;
      if (run.t0 == null) {
        // constant acceleration between the first two moving fixes, walked back to 0 km/h; never before the last standing fix
        const a = (fix.kmh - run.first.kmh) / (fix.t - run.first.t);   // km/h per ms
        const t0 = a > 0 ? run.first.t - run.first.kmh / a : run.tStill;
        run.t0 = Math.min(run.first.t, Math.max(run.tStill, t0));
      }
      const seg = distanceM(p, fix);
      const before = run.dist;
      run.dist += seg;
      run.maxKmh = Math.max(run.maxKmh, fix.kmh);
      if (run.t100 == null && fix.kmh >= TARGET_KMH && p.kmh < TARGET_KMH) {
        const f = (TARGET_KMH - p.kmh) / (fix.kmh - p.kmh);
        run.t100 = (p.t + f * (fix.t - p.t)) - run.t0;
      }
      if (run.t400 == null && run.dist >= DIST_M) {
        const f = seg > 0 ? (DIST_M - before) / seg : 1;
        run.t400 = (p.t + f * (fix.t - p.t)) - run.t0;
        run.v400 = p.kmh + f * (fix.kmh - p.kmh);
      }
      const lifted = fix.kmh < run.maxKmh - LIFT_KMH;
      if ((run.t100 != null && run.t400 != null) || lifted || fix.t - run.t0 > MAX_RUN_MS || fix.kmh <= STILL_KMH) this._finish(fix);
      return this.view();
    }

    _finish(fix) {
      const run = this.run;
      this.run = null;
      this.state = "done";
      this.stillSince = fix.kmh <= STILL_KMH ? fix.t : null;
      if (run.t100 == null && run.t400 == null) { this.last = null; return; }   // no full 0–100 or 400 m: nothing to keep
      const r = { at: Date.now(), t100: run.t100 != null ? Math.round(run.t100) : null, t400: run.t400 != null ? Math.round(run.t400) : null, v400: run.v400 != null ? Math.round(run.v400) : null };
      this.last = r;
      this.results.push(r);
      this._save();
    }

    /** What the card shows: { state, text }. */
    view() {
      const s = (ms) => (ms / 1000).toFixed(1);
      let text;
      if (this.state === "running") {
        const r = this.run;
        const el = r.t0 != null && this.prev ? this.prev.t - r.t0 : 0;
        text = "⏱ " + s(Math.max(0, el)) + " წმ · " + Math.round(this.prev ? this.prev.kmh : 0) + " კმ/სთ" + (r.t100 != null ? " · 0–100 " + s(r.t100) : "");
      } else if (this.state === "done" && this.last) {
        const b = this.best();
        text = "⏱ " + (this.last.t100 != null ? "0–100: " + s(this.last.t100) + " წმ" : "") + (this.last.t400 != null ? (this.last.t100 != null ? " · " : "") + "400 მ: " + s(this.last.t400) + " წმ" : "") + (b ? " · საუკეთესო " + s(b) : "");
      } else if (this.state === "armed") {
        text = "⏱ მზადაა · მხოლოდ დახურულ ტრასაზე";
      } else {
        const b = this.best();
        text = "⏱ 0–100: გაჩერდი და დაიწყე" + (b ? " · საუკეთესო " + s(b) + " წმ" : "");
      }
      return { state: this.state, text };
    }
  }

  /** Browser part: one small card next to the speedometer and the GPS hook. Text changes only on a GPS fix (no animation). */
  function mount() {
    if (typeof document === "undefined" || window.__accelHook) return null;
    const host = document.querySelector(".car-hud-stats");
    if (!host) return null;
    const card = document.createElement("div");
    card.id = "accel-card";
    card.className = "accel-card";
    host.appendChild(card);
    const timer = new AccelTimer();
    const paint = (v) => {
      if (card.textContent !== v.text) card.textContent = v.text;
      card.className = "accel-card " + v.state;
    };
    paint(timer.view());
    window.__accelHook = (fix) => paint(timer.update(fix));
    window.accelTimer = timer;
    return timer;
  }

  return { AccelTimer, mount, distanceM, STORAGE_KEY };
});
