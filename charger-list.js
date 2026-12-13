/**
 * charger-list.js - EV charger drawer (separate list, nearest first, "fast DC only" filter).
 *
 * Pure helpers (haversine, parsePowerKw, buildList) are unit-tested in Node; ChargerDrawer is the thin DOM layer.
 * The list is built only while the drawer is open (on open, on filter change, then every 10 s): nothing runs per frame.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ChargerList = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const FAST_DC_KW = 50;
  const MAX_ROWS = 40;

  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371, r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /** "150 kW" -> 150, "22kW AC" -> 22, anything unparsable -> 0. */
  function parsePowerKw(power) {
    const m = String(power == null ? "" : power).replace(",", ".").match(/(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : 0;
  }

  function formatDistance(km) {
    return km < 1 ? Math.round(km * 10) * 100 + " მ" : (km < 10 ? km.toFixed(1) : String(Math.round(km))) + " კმ";
  }

  /**
   * v3.10.156: does a station's connector list fit the car? plug: "all" | "eu" (CCS2 / Type 2: a European Tesla) | "nacs" (a US
   * Tesla: NACS sockets only). type: dachar's text, e.g. "CCS2, GBT" or "GBT, Type 1, Type 2". Unknown type passes (no data).
   */
  function plugOk(type, plug) {
    if (!plug || plug === "all") return true;
    const t = String(type || "").toLowerCase();
    if (!t) return true;
    if (plug === "eu") return /ccs\s*2|ccs(?!\s*1)|type\s*2|tesla|supercharger/.test(t);
    if (plug === "nacs") return /nacs|tesla|supercharger/.test(t);
    return true;
  }
  const PLUG_KEY = "tesla_nav_plug";
  const PLUG_LABEL = { all: "🔌 ყველა შტეფსელი", eu: "🔌 CCS2 / Type 2 (EU)", nacs: "🔌 NACS (US)" };
  function savedPlug() { try { const v = localStorage.getItem(PLUG_KEY); return PLUG_LABEL[v] ? v : "all"; } catch (_) { return "all"; } }

  /** Nearest-first list. opts: { fastOnly, plug, max }. Returns [{ st, km, kw }]. */
  function buildList(chargers, pos, opts) {
    opts = opts || {};
    const max = opts.max || MAX_ROWS;
    const out = [];
    for (const st of chargers || []) {
      if (!st || !isFinite(st.lat) || !isFinite(st.lon)) continue;
      const kw = parsePowerKw(st.power);
      if (opts.fastOnly && kw < FAST_DC_KW) continue;
      if (!plugOk(st.type, opts.plug)) continue;
      out.push({ st, km: haversineKm(pos.lat, pos.lng, st.lat, st.lon), kw });
    }
    out.sort((a, b) => a.km - b.km);
    return out.slice(0, max);
  }

  // v3.10.146 (Yandex "dispatch by road time"): the nearest stations by air get their real driving time from one free OSRM
  // table request (car -> each station), and the list puts them in road-time order: a station across the river is no
  // longer "nearest". Only when the list is open; the map never changes.
  const ROAD_ROWS = 10;
  const OSRM_TABLE_SERVERS = [
    "https://router.project-osrm.org/table/v1/driving/",
    "https://routing.openstreetmap.de/routed-car/table/v1/driving/"
  ];
  function tableUrl(server, pos, stations) {
    return server + [pos.lng + "," + pos.lat].concat(stations.map((st) => st.lon + "," + st.lat)).join(";") + "?sources=0&annotations=duration,distance";
  }
  /** OSRM table answer -> Map(station -> { sec, km }) for the stations it could reach. */
  function parseTable(json, stations) {
    const out = new Map();
    const d = json && json.code === "Ok" && json.durations && json.durations[0], m = json && json.distances && json.distances[0];
    if (!d) return out;
    stations.forEach((st, i) => { const sec = d[i + 1]; if (sec != null && isFinite(sec)) out.set(st, { sec, km: m && isFinite(m[i + 1]) ? m[i + 1] / 1000 : null }); });
    return out;
  }
  /** Rows with a road time first (fastest first), then the rest by air distance. */
  function applyRoadTimes(rows, road) {
    if (!road || !road.size) return rows;
    rows.forEach((r) => { const x = road.get(r.st); if (x) { r.sec = x.sec; r.roadKm = x.km; } });
    const timed = rows.filter((r) => r.sec != null).sort((a, b) => a.sec - b.sec);
    return timed.concat(rows.filter((r) => r.sec == null));
  }
  function roadText(r) {
    if (r.sec == null) return "~" + formatDistance(r.km);
    return Math.max(1, Math.round(r.sec / 60)) + " წთ · " + formatDistance(r.roadKm != null ? r.roadKm : r.km);
  }

  // ------------------------------------------------------------------ DOM layer
  class ChargerDrawer {
    constructor(engine, getPos, opts) {
      this.engine = engine;
      this.getPos = getPos;
      this.onFocus = (opts && opts.onFocus) || null;
      this.fastOnly = false;
      this.timer = null;
      this.road = new Map(); this.roadPos = null; this.roadAt = 0; this.roadBusy = false; this.roadFast = null;
      this.el = document.getElementById("chargers-drawer");
      if (!this.el) return;
      this.listEl = this.el.querySelector(".cd-list");
      this.countEl = this.el.querySelector(".cd-count");
      this.filterBtn = this.el.querySelector(".cd-filter");
      this.el.querySelector(".cd-close").addEventListener("click", () => this.close());
      this.filterBtn.addEventListener("click", () => {
        this.fastOnly = !this.fastOnly;
        this.filterBtn.classList.toggle("active", this.fastOnly);
        this.render();
      });
      // v3.10.156: connector filter, kept on this device; tap cycles all -> EU -> NACS
      this.plug = savedPlug();
      this.plugBtn = document.createElement("button");
      this.plugBtn.type = "button";
      this.plugBtn.className = "cd-filter cd-plug";
      const paintPlug = () => { this.plugBtn.textContent = PLUG_LABEL[this.plug]; this.plugBtn.classList.toggle("active", this.plug !== "all"); };
      paintPlug();
      this.plugBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.plug = { all: "eu", eu: "nacs", nacs: "all" }[this.plug];
        try { localStorage.setItem(PLUG_KEY, this.plug); } catch (_) {}
        paintPlug();
        this.roadFast = null;   // the list changed: road times again
        this.render();
      });
      this.filterBtn.insertAdjacentElement("afterend", this.plugBtn);
    }

    isOpen() { return !!this.el && this.el.classList.contains("open"); }
    toggle() { this.isOpen() ? this.close() : this.open(); return this.isOpen(); }

    open() {
      if (!this.el) return;
      this.el.classList.add("open");
      this.render();
      this.timer = setInterval(() => this.render(), 10000);
    }

    close() {
      if (!this.el) return;
      this.el.classList.remove("open");
      clearInterval(this.timer);
      this.timer = null;
    }

    render() {
      if (!this.el || !this.engine) return;
      const pos = this.getPos();
      const rows = applyRoadTimes(buildList(this.engine.chargers, pos, { fastOnly: this.fastOnly, plug: this.plug }), this.road);
      this.fetchRoad(pos, rows);
      this.countEl.textContent = rows.length ? rows.length + " უახლოესი" : "";
      this.listEl.textContent = "";
      if (!rows.length) {
        const empty = document.createElement("div");
        empty.className = "cd-empty";
        empty.textContent = "დამტენები ვერ მოიძებნა";
        this.listEl.appendChild(empty);
        return;
      }
      const frag = document.createDocumentFragment();
      for (const r of rows) frag.appendChild(this.row(r));
      this.listEl.appendChild(frag);
    }

    /** One OSRM table request for the nearest stations by air, again only after 1 km of driving, 5 min, or a filter change. */
    fetchRoad(pos, rows) {
      if (this.roadBusy || !pos || !isFinite(pos.lat) || typeof fetch !== "function") return;
      const moved = this.roadPos ? haversineKm(pos.lat, pos.lng, this.roadPos.lat, this.roadPos.lng) : Infinity;
      if (moved < 1 && Date.now() - this.roadAt < 300000 && this.roadFast === this.fastOnly) return;
      const stations = rows.slice().sort((a, b) => a.km - b.km).slice(0, ROAD_ROWS).map((r) => r.st);
      if (!stations.length) return;
      this.roadBusy = true;
      const done = (road) => {
        this.roadBusy = false; this.roadPos = { lat: pos.lat, lng: pos.lng }; this.roadAt = Date.now(); this.roadFast = this.fastOnly;
        if (road && road.size) { this.road = road; if (this.isOpen()) this.render(); }
      };
      (async () => {
        for (const server of OSRM_TABLE_SERVERS) {
          const ctrl = typeof AbortController === "function" ? new AbortController() : null;
          const t = setTimeout(() => ctrl && ctrl.abort(), 6000);
          try {
            const r = await fetch(tableUrl(server, pos, stations), ctrl ? { signal: ctrl.signal } : {});
            if (r.ok) { const road = parseTable(await r.json(), stations); if (road.size) return done(road); }
          } catch (_) { /* next server */ } finally { clearTimeout(t); }
        }
        done(null);   // no network: the air distances stay, try again later
      })();
    }

    row(r) {
      const st = r.st;
      const row = document.createElement("div");
      row.className = "cd-row";

      const info = document.createElement("div");
      info.className = "cd-info";
      const name = document.createElement("div");
      name.className = "cd-name";
      // v3.10.136 (design audit B3): many stations are named only by the city ("თბილისი"); then the operator leads the name
      const nm = st.name || "EV დამტენი";
      const generic = !!st.operator && nm.length <= 14 && !/[\d,.]/.test(nm);
      name.textContent = generic ? st.operator + " · " + nm : nm;
      const meta = document.createElement("div");
      meta.className = "cd-meta";
      const kw = document.createElement("span");
      kw.className = "cd-kw" + (r.kw >= 100 ? " ultra" : r.kw >= FAST_DC_KW ? " fast" : "");
      kw.textContent = st.power || "—";
      meta.appendChild(kw);
      const rest = [st.type, generic ? "" : st.operator, st.price].filter(Boolean).join(" · ");
      if (rest) meta.appendChild(document.createTextNode(" " + rest));
      info.appendChild(name);
      info.appendChild(meta);
      info.addEventListener("click", () => { if (this.onFocus) this.onFocus(st); });

      const side = document.createElement("div");
      side.className = "cd-side";
      const dist = document.createElement("div");
      dist.className = "cd-dist";
      dist.textContent = roadText(r);
      const go = document.createElement("button");
      go.className = "cd-go";
      go.type = "button";
      go.textContent = "მარშრუტი";
      go.addEventListener("click", () => {
        this.close();
        if (this.engine.onRouteToCharger) this.engine.onRouteToCharger({ lat: st.lat, lng: st.lon, name: st.name, address: st.name });
      });
      side.appendChild(dist);
      side.appendChild(go);

      row.appendChild(info);
      row.appendChild(side);
      return row;
    }
  }

  return { plugOk, savedPlug, haversineKm, parsePowerKw, formatDistance, buildList, tableUrl, parseTable, applyRoadTimes, roadText, ChargerDrawer, FAST_DC_KW, MAX_ROWS, ROAD_ROWS };
});
