/**
 * Live Weather Engine
 * Uses Open-Meteo free API (no keys needed) to provide live road conditions,
 * temperature, and wind speed.
 *
 * v3.10.59: rain / snow ahead (the next 2 hours in 15-minute steps) and a road-ice warning at +3 °C or below, the way
 * car makers warn. Each warning is said once per episode, not on every fetch.
 */

// WMO weather codes: drizzle / rain / showers / thunderstorm, and snow
function isRainCode(c) { return (c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95; }
function isSnowCode(c) { return (c >= 71 && c <= 77) || c === 85 || c === 86; }

/**
 * Open-Meteo JSON -> { kind: "rain" | "snow", inMin } when it is dry now and wet within the next 2 hours, else null.
 * A slot counts as wet when its code says rain/snow or it brings >= 0.2 mm in 15 minutes.
 */
function precipAhead(json) {
  const cur = json && json.current, m = json && json.minutely_15;
  if (!cur || !m || !Array.isArray(m.precipitation)) return null;
  const wetNow = isRainCode(cur.weather_code) || isSnowCode(cur.weather_code) || cur.precipitation >= 0.2;
  if (wetNow) return null;
  const startIdx = m.time ? Math.max(0, m.time.indexOf(cur.time)) : 0;
  for (let i = startIdx + 1; i < m.precipitation.length && i <= startIdx + 8; i++) {
    const code = m.weather_code ? m.weather_code[i] : 0, mm = m.precipitation[i] || 0;
    if (isSnowCode(code) || isRainCode(code) || mm >= 0.2) {
      const snow = isSnowCode(code) || (mm > 0 && cur.temperature_2m <= 1);
      return { kind: snow ? "snow" : "rain", inMin: (i - startIdx) * 15 };
    }
  }
  return null;
}

/** Text for a precipitation warning ("ყურადღება" makes speech.js play the alert chime). */
function precipText(p) {
  const what = p.kind === "snow" ? "თოვლი" : "წვიმა";
  return "ყურადღება, " + what + " მოსალოდნელია დაახლოებით " + p.inMin + " წუთში";
}

const ICE_TEMP_C = 3;            // air at +3 °C can mean ice on bridges and shaded road
const REPEAT_MS = 60 * 60 * 1000;

class WeatherEngine {
  constructor(opts) {
    this.lastFetched = 0;
    this.lastLat = null;
    this.lastLng = null;
    this.cachedData = null;
    this.fetchFn = (opts && opts.fetchFn) || ((...a) => fetch(...a));
    this.lastPrecipAt = 0;
    this.lastPrecipKind = null;
    this.iceWarned = false;
  }

  getWeatherIconAndText(code) {
    if (code === 0) return { icon: "☀️", text: "მზიანი" };
    if (code >= 1 && code <= 3) return { icon: "⛅", text: "მოღრუბლული" };
    if (code === 45 || code === 48) return { icon: "🌫️", text: "ნისლი" };
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return { icon: "🌧️", text: "წვიმა" };
    if ((code >= 71 && code <= 77) || (code >= 85 && code <= 86)) return { icon: "❄️", text: "თოვლი" };
    if (code >= 95) return { icon: "⛈️", text: "ჭექა-ქუხილი" };
    return { icon: "🌤️", text: "ნათელი" };
  }

  async fetchWeather(lat, lng) {
    const now = Date.now();
    // Throttle: don't re-fetch within 10 minutes unless moved > 5km
    if (this.cachedData && (now - this.lastFetched < 600000)) {
      if (this.lastLat && Math.abs(lat - this.lastLat) < 0.05 && Math.abs(lng - this.lastLng) < 0.05) {
        return this.cachedData;
      }
    }

    // v3.10.158 (audit #4): it is called on every GPS fix, so one request at a time, and after a failure (no network, 429,
    // bad answer) wait 1, 2, 4 ... 10 min before trying again (it used to retry every second while the network was down).
    if (this._inflight) return this._inflight;
    if (now < (this._retryAt || 0)) return this.cachedData;
    this._inflight = this._fetchNow(lat, lng, now).then((d) => {
      if (d) { this._fails = 0; this._retryAt = 0; }
      else { this._fails = (this._fails || 0) + 1; this._retryAt = Date.now() + Math.min(600000, 60000 * Math.pow(2, this._fails - 1)); }
      return d || this.cachedData;
    }).finally(() => { this._inflight = null; });
    return this._inflight;
  }

  async _fetchNow(lat, lng, now) {
    let timer = null;
    try {
      const ac = typeof AbortController === "function" ? new AbortController() : null;
      if (ac) timer = setTimeout(() => ac.abort(), 15000);   // a hanging request on a weak signal must not stay open
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,visibility,precipitation&minutely_15=precipitation,weather_code&forecast_minutely_15=9&timezone=auto`;
      const res = await this.fetchFn(url, ac ? { signal: ac.signal } : undefined);
      if (!res.ok) return null;

      const data = await res.json();
      const curr = data && data.current;
      if (!curr) return null;
      const condition = this.getWeatherIconAndText(curr.weather_code);

      this.cachedData = {
        temp: Math.round(curr.temperature_2m),
        tempExact: curr.temperature_2m,
        windKmh: Math.round(curr.wind_speed_10m),
        gustKmh: isFinite(curr.wind_gusts_10m) ? Math.round(curr.wind_gusts_10m) : null,   // v3.10.156
        windDir: isFinite(curr.wind_direction_10m) ? curr.wind_direction_10m : null,       // where the wind comes FROM (deg)
        visibilityM: isFinite(curr.visibility) ? Math.round(curr.visibility) : null,
        humidity: curr.relative_humidity_2m,
        icon: condition.icon,
        text: condition.text,
        precip: precipAhead(data)
      };

      this.lastFetched = now;
      this.lastLat = lat;
      this.lastLng = lng;

      return this.cachedData;
    } catch (e) {
      console.warn("Weather fetch notice:", e.message);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Warnings worth saying for this data, each once per episode: [{ kind: "rain"|"snow"|"ice", text }].
   * Rain/snow again only after an hour or when the kind changes; ice again only after the air was above +3 °C.
   */
  alertsFor(data, now = Date.now()) {
    const out = [];
    if (!data) return out;
    const p = data.precip;
    if (p && (p.kind !== this.lastPrecipKind || now - this.lastPrecipAt > REPEAT_MS)) {
      this.lastPrecipKind = p.kind;
      this.lastPrecipAt = now;
      out.push({ kind: p.kind, text: precipText(p) });
    }
    const t = data.tempExact != null ? data.tempExact : data.temp;
    if (isFinite(t)) {
      if (t <= ICE_TEMP_C && !this.iceWarned) {
        this.iceWarned = true;
        out.push({ kind: "ice", text: "ყურადღება, ჰაერი " + Math.round(t) + " გრადუსია: ხიდებზე და ჩრდილში შესაძლოა ყინული იყოს" });
      } else if (t > ICE_TEMP_C + 1) {
        this.iceWarned = false;
      }
    }
    // v3.10.156: gusts of 60+ km/h and fog under 300 m, once per episode (again after they ease: gusts < 45, sight > 600 m)
    if (isFinite(data.gustKmh) && data.gustKmh !== null) {
      if (data.gustKmh >= GUST_KMH && !this.gustWarned) { this.gustWarned = true; out.push({ kind: "wind", text: "ყურადღება, ძლიერი ქარი: დაბერვა " + data.gustKmh + " კმ/სთ-მდე" }); }
      else if (data.gustKmh < GUST_KMH - 15) this.gustWarned = false;
    }
    if (isFinite(data.visibilityM) && data.visibilityM !== null) {
      if (data.visibilityM < FOG_M && !this.fogWarned) { this.fogWarned = true; out.push({ kind: "fog", text: "ყურადღება, ნისლი: ხილვადობა დაახლოებით " + Math.max(50, Math.round(data.visibilityM / 50) * 50) + " მეტრი" }); }
      else if (data.visibilityM > FOG_M * 2) this.fogWarned = false;
    }
    return out;
  }
}
const GUST_KMH = 60, FOG_M = 300;

if (typeof window !== "undefined") window.WeatherEngine = WeatherEngine;
if (typeof module === "object" && module.exports) module.exports = { WeatherEngine, precipAhead, precipText, isRainCode, isSnowCode, ICE_TEMP_C };
