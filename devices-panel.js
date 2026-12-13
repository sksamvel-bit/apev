/**
 * devices-panel.js - "🔐 მოწყობილობები და PIN-ები" in the settings window, for the owner only (v3.10.60, PINs v3.10.61).
 *
 * When the settings window opens, the page asks /api/admin/devices. The server answers only a device signed in with the
 * MASTER PIN; a guest gets 403 and the column stays hidden (the server also refuses every action from a guest, so hiding
 * is not the protection). The panel lists the owner's devices and the guest PINs and can sign a device out, free / change /
 * add / remove a guest PIN, or sign out every other device. PINs and device tokens never reach the page, except a PIN the
 * server generated, which it shows once.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DevicesPanel = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** "ახლა", "5 წთ წინ", "3 სთ წინ", "2 დღის წინ", "" for unknown. */
  function ago(ts, now) {
    if (!ts) return "";
    const s = Math.max(0, ((now || Date.now()) - ts) / 1000);
    if (s < 90) return "ახლა";
    if (s < 3600) return Math.round(s / 60) + " წთ წინ";
    if (s < 48 * 3600) return Math.round(s / 3600) + " სთ წინ";
    return Math.round(s / 86400) + " დღის წინ";
  }

  function icon(label) {
    return { Tesla: "🚗", iPhone: "📱", Android: "📱", iPad: "📱", Windows: "💻", Mac: "💻", Linux: "💻" }[label] || "🔹";
  }

  const ERRORS = {
    length: "PIN 6–32 სიმბოლო უნდა იყოს",
    chars: "მხოლოდ ლათინური ასოები, ციფრები და . _ -",
    "same-as-master": "მთავარ PIN-ს ემთხვევა",
    duplicate: "ეს PIN სხვა სტუმარს უკვე აქვს",
    "too-many": "მაქსიმუმ 10 სტუმარი",
    "current-device": "ამ მოწყობილობას აქედან ვერ გამოიყვან",
    "store-unavailable": "საცავი დროებით მიუწვდომელია, სცადე მოგვიანებით",
    "daily-cap": "დღის ლიმიტი ამოიწურა (უფასო Upstash-ის დასაცავად), სცადე ხვალ"
  };
  function errorText(code, status) { return ERRORS[code] || "ვერ შესრულდა (" + (code || status) + ")"; }

  /** Rows for the view: masters [{ id, title, sub, current, action }], guests [{ id, n, title, sub, bound }]. */
  function rows(data, now) {
    const out = { masters: [], guests: [] };
    for (const m of (data && data.masters) || []) {
      const sub = m.id === "legacy" ? "განახლებამდე შესული ყველა მოწყობილობა" : [m.ip, m.lastSeen ? "ბოლოს: " + ago(m.lastSeen, now) : ""].filter(Boolean).join(" · ");
      out.masters.push({ id: m.id, title: (m.id === "legacy" ? "🗝️ " : icon(m.label) + " ") + m.label + (m.current ? " (ეს)" : ""), sub, current: !!m.current, action: m.current && m.id !== "legacy" ? null : "გამოყვანა" });
    }
    for (const g of (data && data.guests) || []) {
      out.guests.push({
        id: g.id, n: g.n, bound: !!g.bound,
        title: "👤 სტუმარი " + g.n + ": " + (g.bound ? icon(g.label) + " " + g.label : "თავისუფალი"),
        sub: g.bound ? [g.ip, g.lastSeen ? "ბოლოს: " + ago(g.lastSeen, now) : ""].filter(Boolean).join(" · ") : (g.changedAt ? "PIN შეიცვალა " + ago(g.changedAt, now) : "PIN-ს ჯერ არავინ შეუყვანია")
      });
    }
    return out;
  }

  /**
   * v3.10.153: rows of the "📷 კამერა აქ" reports: [{ id, ok, title, sub, map }]. Not confirmed first; "×2" = tapped twice there,
   * "OSM-ში უკვე არის" = an OSM camera is within 60 m (most likely a duplicate).
   */
  function camRows(data, now) {
    const out = [];
    for (const r of (data && data.list) || []) {
      const bits = [ago(r.last || r.t, now)];
      if (r.spd != null) bits.push(r.spd + " კმ/სთ");
      if (r.n > 1) bits.push("×" + r.n);
      if (r.by === "guest") bits.push("სტუმარი");
      const sub = [r.lat.toFixed(5) + ", " + r.lon.toFixed(5), r.dir != null ? "მიმართ. " + r.dir + "°" : "მიმართ. უცნობი", r.acc != null ? "±" + r.acc + " მ" : ""].filter(Boolean).join(" · ");
      out.push({
        id: r.id, ok: !!r.ok,
        title: (r.ok ? "✅ " : "📷 ") + "#" + r.id + " · " + bits.filter(Boolean).join(" · ") + (r.osmNear ? " · OSM-ში უკვე არის" : ""),
        sub,
        map: "https://www.google.com/maps?q=" + r.lat + "," + r.lon
      });
    }
    return out;
  }

  /** v3.10.153: CSP report-only rows: [{ title, sub }] ("script-src · https://x.com ×3"). */
  function cspRows(data, now) {
    return ((data && data.list) || []).map((r) => ({ title: r.directive + " · " + r.blocked + " ×" + r.n, sub: [r.page, "ბოლოს: " + ago(r.last, now)].filter(Boolean).join(" · ") }));
  }

  /** v3.10.154: trip log rows, newest first: [{ title, sub }]. */
  function tripRows(list) {
    const two = (n) => String(n).padStart(2, "0");
    return (list || []).map((t) => {
      const d = new Date(t.start);
      return {
        title: "🧾 " + two(d.getDate()) + "." + two(d.getMonth() + 1) + " " + two(d.getHours()) + ":" + two(d.getMinutes()) + " · " + t.km.toFixed(1) + " კმ · " + t.min + " წთ",
        sub: "მოძრაობაში " + t.movingMin + " წთ · საშ. " + t.avgKmh + " კმ/სთ · მაქს. " + t.maxKmh + " კმ/სთ"
      };
    });
  }

  /** v3.10.155: learned roads (newest first): [{ title, sub, map }]. */
  function learnedRows(list) {
    return (Array.isArray(list) ? list.slice().reverse() : []).map((l) => ({
      title: "🧭 " + (l.dest || "მგზავრობა") + ": " + l.savedMin + " წთ-ით სწრაფად",
      sub: "გეგმა " + l.plannedMin + " წთ · რეალურად " + l.actualMin + " წთ · " + ago(l.t) + (l.leftAt ? "" : " · გადახვევის ადგილი დამალულია (ზონა)"),
      map: l.leftAt ? "https://www.google.com/maps?q=" + l.leftAt.lat + "," + l.leftAt.lng : null
    }));
  }

  /** v3.10.154: diagnostics rows: [{ id, title, text }] (newest first, as the server sends them). */
  function diagRows(data, now) {
    return ((data && data.list) || []).map((r) => ({ id: r.id, title: "🩺 #" + r.id + " · " + (r.device || "?") + (r.version ? " · v" + r.version : "") + " · " + ago(r.t, now), text: r.text || "" }));
  }

  // ------------------------------------------------------------------ browser part
  function init() {
    if (typeof document === "undefined") return;
    const box = document.getElementById("devices-panel"), btn = document.getElementById("btn-settings");
    if (!box || !btn) return;
    const win = box.closest ? box.closest(".settings-modal-window") : null;
    let busy = false, editing = null, shownPin = null, data = null;
    let view = "devices", cams = null, csp = null, diag = null, diagOpen = null;   // v3.10.153: the panel shows one view at a time (the window keeps its size)

    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const button = (cls, text, fn, confirmText) => {
      const b = el("button", "devices-btn " + cls, text);
      b.type = "button";
      let armed = null;
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        if (confirmText && !armed) { b.textContent = confirmText; b.classList.add("armed"); armed = setTimeout(() => { armed = null; b.textContent = text; b.classList.remove("armed"); }, 4000); return; }
        if (armed) clearTimeout(armed);
        fn();
      });
      return b;
    };

    /** Inline editor: type a PIN or let the server make one. target: "guest-N" (change) or "new" (add). */
    function editor(target) {
      const wrap = el("div", "devices-edit");
      const input = el("input", "devices-input");
      input.type = "text"; input.autocomplete = "off"; input.spellcheck = false; input.maxLength = 32;
      input.placeholder = "ახალი PIN (6+ სიმბოლო)";
      input.addEventListener("click", (e) => e.stopPropagation());
      const url = target === "new" ? "/api/admin/guest-add" : "/api/admin/guest-pin";
      const id = target === "new" ? undefined : target;
      wrap.appendChild(input);
      wrap.appendChild(button("primary", "შენახვა", () => { if (input.value.trim()) act(url, { id, pin: input.value.trim() }); }));
      wrap.appendChild(button("", "🎲 შექმნა", () => act(url, { id, generate: true })));
      wrap.appendChild(button("", "✕", () => { editing = null; render(); }));
      setTimeout(() => { try { input.focus(); } catch (_) {} }, 0);
      return wrap;
    }

    /** v3.10.153: the "📷 კამერები" and "🛡️ CSP" views, in place of the devices view. */
    function renderExtra() {
      const back = button("", "← მოწყობილობები", () => { view = "devices"; render(); });
      const head = el("div", "devices-viewhead");
      head.appendChild(el("h3", "devices-title", { cams: "📷 მონიშნული კამერები", csp: "🛡️ CSP (მხოლოდ შეტყობინება)", diag: "🩺 დიაგნოსტიკა", trips: "🧾 მგზავრობები და 🧭 ნასწავლი გზები (მხოლოდ ამ მანქანაში)" }[view] || ""));
      head.appendChild(back);
      box.appendChild(head);
      const list = el("div", "devices-list");
      box.appendChild(list);
      if (view === "cams") {
        const r = camRows(cams);
        if (!cams) list.appendChild(el("div", "devices-meta", "იტვირთება…"));
        else if (!r.length) list.appendChild(el("div", "devices-meta", "ჯერ არაფერია: მანქანაში დააჭირე 📷+ ღილაკს სიჩქარის კამერასთან"));
        for (const it of r) {
          const row = el("div", "devices-row" + (it.ok ? "" : " current"));
          const info = el("div", "devices-info");
          info.appendChild(el("div", "devices-name", it.title));
          info.appendChild(el("div", "devices-meta", it.sub));
          row.appendChild(info);
          const acts = el("div", "devices-acts");
          const a = el("a", "devices-btn", "🗺️");
          a.href = it.map; a.target = "_blank"; a.rel = "noopener noreferrer"; a.title = "რუკაზე ნახვა";
          a.addEventListener("click", (e) => e.stopPropagation());
          acts.appendChild(a);
          if (!it.ok) acts.appendChild(button("primary", "✓ დადასტურება", () => camAct(it.id, "ok")));
          acts.appendChild(button("danger", "🗑", () => camAct(it.id, "del"), "წავშალო?"));
          row.appendChild(acts);
          list.appendChild(row);
        }
        box.appendChild(el("div", "devices-note", "დადასტურებული კამერა გაფრთხილებებს ემატება (OSM-ის კამერებთან ერთად)"));
      } else if (view === "trips") {
        // v3.10.154: the trip log lives in this browser only (trip-log.js); nothing comes from the server
        // v3.10.155: learned roads first (a detour that was faster than the plan), local only like the trips
        let learned = [];
        try { learned = JSON.parse(localStorage.getItem("tesla_nav_learned") || "[]"); } catch (_) {}
        for (const it of learnedRows(learned)) {
          const row = el("div", "devices-row current");
          const info = el("div", "devices-info");
          info.appendChild(el("div", "devices-name", it.title));
          info.appendChild(el("div", "devices-meta", it.sub));
          row.appendChild(info);
          if (it.map) { const a = el("a", "devices-btn", "🗺️"); a.href = it.map; a.target = "_blank"; a.rel = "noopener noreferrer"; a.addEventListener("click", (e) => e.stopPropagation()); row.appendChild(a); }
          list.appendChild(row);
        }
        const log = window.tripLog, r = tripRows(log ? log.list() : []);
        if (!r.length) list.appendChild(el("div", "devices-meta", "ჯერ არაფერია: მგზავრობა ჩაიწერება 300 მ-ზე მეტზე, 5 წთ გაჩერების მერე"));
        for (const it of r) {
          const row = el("div", "devices-row");
          const info = el("div", "devices-info");
          info.appendChild(el("div", "devices-name", it.title));
          info.appendChild(el("div", "devices-meta", it.sub));
          row.appendChild(info);
          list.appendChild(row);
        }
        if (log && r.length) box.appendChild(button("danger wide", "🗑 ჟურნალის გასუფთავება", () => { log.clear(); render(); }, "წავშალო ყველა?"));
      } else if (view === "diag") {
        // v3.10.154: one-tap diagnostics from the car (what the debug HUD shows + errors + the last tests)
        const acts = el("div", "devices-acts devices-extra");
        acts.appendChild(button("primary", "📤 ამ მოწყობილობიდან გაგზავნა", async () => {
          if (typeof window.sendDiagnostics !== "function") return;
          if (await window.sendDiagnostics()) { diag = await getJson("/api/admin/diag"); diagOpen = diag && diag.list[0] ? diag.list[0].id : null; render(); }
        }));
        if (diag && diag.list.length) acts.appendChild(button("danger", "🗑 გასუფთავება", () => diagClear(), "წავშალო ყველა?"));
        box.insertBefore(acts, list);
        if (!diag) list.appendChild(el("div", "devices-meta", "იტვირთება…"));
        else if (!diag.list.length) list.appendChild(el("div", "devices-meta", "ჯერ არაფერია გაგზავნილი"));
        for (const it of diagRows(diag)) {
          const row = el("div", "devices-row");
          const info = el("div", "devices-info");
          info.appendChild(el("div", "devices-name", it.title));
          if (diagOpen === it.id) info.appendChild(el("pre", "devices-pre", it.text));
          row.appendChild(info);
          row.appendChild(button("", diagOpen === it.id ? "▲" : "▼", () => { diagOpen = diagOpen === it.id ? null : it.id; render(); }));
          list.appendChild(row);
        }
      } else {
        const r = cspRows(csp);
        if (!csp) list.appendChild(el("div", "devices-meta", "იტვირთება…"));
        else if (!r.length) list.appendChild(el("div", "devices-meta", "შეტყობინება არ არის: ეს წესი ახლა არაფერს დაბლოკავდა"));
        for (const it of r) {
          const row = el("div", "devices-row");
          const info = el("div", "devices-info");
          info.appendChild(el("div", "devices-name", it.title));
          if (it.sub) info.appendChild(el("div", "devices-meta", it.sub));
          row.appendChild(info);
          list.appendChild(row);
        }
        box.appendChild(el("div", "devices-note", "არაფერს ბლოკავს. სერვერის გადატვირთვისას სია იწმინდება."));
      }
    }

    function render() {
      box.textContent = "";
      if (view !== "devices") { renderExtra(); box.hidden = false; if (win) win.classList.add("has-devices"); return; }
      const r = rows(data);
      box.appendChild(el("h3", "devices-title", "🔐 მოწყობილობები"));
      if (data.degraded) box.appendChild(el("div", "devices-note warn", "⚠️ საცავი დროებით მიუწვდომელია: ცვლილებები ახლა არ შეინახება."));
      if (shownPin) {
        const pinBox = el("div", "devices-newpin");
        pinBox.appendChild(el("div", "devices-meta", "ახალი PIN (გადაეცი სტუმარს, მეორედ აღარ გამოჩნდება):"));
        pinBox.appendChild(el("div", "devices-pin", shownPin));
        box.appendChild(pinBox);
      }

      // two blocks: one column in the wide (3rd column) layout, side by side on the car's small screen (v3.10.75)
      const cols = el("div", "devices-cols"), mine = el("div", "devices-block"), guests = el("div", "devices-block");
      cols.appendChild(mine); cols.appendChild(guests); box.appendChild(cols);
      mine.appendChild(el("div", "devices-sub", "ჩემი მოწყობილობები"));
      for (const it of r.masters) {
        const row = el("div", "devices-row" + (it.current ? " current" : ""));
        const info = el("div", "devices-info");
        info.appendChild(el("div", "devices-name", it.title));
        if (it.sub) info.appendChild(el("div", "devices-meta", it.sub));
        row.appendChild(info);
        if (it.action) row.appendChild(button("danger", it.action, () => act("/api/admin/revoke", { id: it.id }), "დარწმუნებული?"));
        mine.appendChild(row);
      }

      guests.appendChild(el("div", "devices-sub", "სტუმრები (PIN = ერთი მოწყობილობა)"));
      for (const it of r.guests) {
        const row = el("div", "devices-row");
        const info = el("div", "devices-info");
        info.appendChild(el("div", "devices-name", it.title));
        if (it.sub) info.appendChild(el("div", "devices-meta", it.sub));
        row.appendChild(info);
        const acts = el("div", "devices-acts");
        acts.appendChild(button("", "🔑 PIN", () => { editing = it.id; shownPin = null; render(); }));
        if (it.bound) acts.appendChild(button("danger", "მოხსნა", () => act("/api/admin/revoke", { id: it.id }), "დარწმუნებული?"));
        acts.appendChild(button("danger", "🗑", () => act("/api/admin/guest-remove", { id: it.id }), "წავშალო?"));
        row.appendChild(acts);
        guests.appendChild(row);
        if (editing === it.id) guests.appendChild(editor(it.id));
      }
      if (!r.guests.length) guests.appendChild(el("div", "devices-meta", "სტუმრის PIN-ები არ არის"));
      if (editing === "new") guests.appendChild(editor("new"));
      else if (r.guests.length < (data.maxGuests || 10)) guests.appendChild(button("wide", "＋ სტუმრის დამატება", () => { editing = "new"; shownPin = null; render(); }));

      // v3.10.153: the camera reports and the CSP report-only counts
      const extra = el("div", "devices-acts devices-extra");
      const pend = cams && cams.pending ? " (" + cams.pending + " ახალი)" : "";
      extra.appendChild(button(cams && cams.pending ? "primary" : "", "📷 კამერები" + pend, () => { view = "cams"; render(); }));
      extra.appendChild(button("", "🛡️ CSP" + (csp && csp.total ? " (" + csp.total + ")" : ""), () => { view = "csp"; render(); }));
      extra.appendChild(button("", "🧾 მგზავრობები", () => { view = "trips"; render(); }));
      extra.appendChild(button("", "🩺 დიაგნოსტიკა" + (diag && diag.list.length ? " (" + diag.list.length + ")" : ""), () => { view = "diag"; render(); }));
      box.appendChild(extra);
      box.appendChild(button("danger wide", "🚪 ყველა სხვა მოწყობილობის გამოყვანა", () => act("/api/admin/revoke-others", {}), "დარწმუნებული? სტუმრებიც გამოვლენ"));
      box.appendChild(el("div", "devices-note", "მოხსნა: სტუმარი გამოდის, PIN რჩება · 🔑: ახალი PIN · მთავარი PIN: მხოლოდ Render-ში"));
      box.hidden = false;
      if (win) win.classList.add("has-devices");
    }

    async function load() {
      try {
        const res = await fetch("/api/admin/devices", { cache: "no-store" });
        if (!res.ok) { box.hidden = true; if (win) win.classList.remove("has-devices"); return; }   // guest / open mode
        data = await res.json();
        editing = null; shownPin = null; view = "devices";
        render();
        loadExtra();
      } catch (_) { box.hidden = true; if (win) win.classList.remove("has-devices"); }
    }

    /** v3.10.153: the two extra lists, after the devices (their failure leaves the devices view as it is). */
    async function loadExtra() {
      const [c, p, d] = await Promise.all([getJson("/api/admin/cameras"), getJson("/api/admin/csp"), getJson("/api/admin/diag")]);
      cams = c; csp = p; diag = d;
      if (data) render();
    }

    function getJson(u) { return fetch(u, { cache: "no-store" }).then((r) => r.ok ? r.json() : null).catch(() => null); }

    async function diagClear() {
      try {
        const res = await fetch("/api/admin/diag", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clear: true }) });
        if (res.ok) { diag = await res.json(); render(); }
      } catch (_) {}
    }

    async function camAct(id, action) {
      if (busy) return;
      busy = true;
      try {
        const res = await fetch("/api/admin/camera", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, action }) });
        const j = await res.json().catch(() => ({}));
        if (res.ok) {
          cams = j;
          render();
          // a confirmed camera warns on this screen at once (the list is otherwise read once per start)
          if (window.camerasEngine && typeof window.camerasEngine.load === "function") window.camerasEngine.load({ fresh: true });
          if (window.showToast) window.showToast(action === "ok" ? "📷 დადასტურდა" : "📷 წაიშალა", "success", 2000);
        } else if (window.showToast) window.showToast(errorText(j.error, res.status), "error", 3500);
      } catch (_) {
        if (window.showToast) window.showToast("კავშირის შეცდომა", "error", 3000);
      } finally { busy = false; }
    }

    async function act(url, body) {
      if (busy) return;
      busy = true;
      try {
        const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const j = await res.json().catch(() => ({}));
        if (res.ok) {
          data = j; editing = null; shownPin = j.newPin || null;
          render();
          if (window.showToast && !j.newPin) window.showToast("🔐 შესრულდა", "success", 2000);
        } else if (window.showToast) window.showToast(errorText(j.error, res.status), "error", 3500);
      } catch (_) {
        if (window.showToast) window.showToast("კავშირის შეცდომა", "error", 3000);
      } finally { busy = false; }
    }

    btn.addEventListener("click", load);
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
  }

  return { ago, rows, icon, errorText, camRows, cspRows, diagRows, tripRows, learnedRows };
});
