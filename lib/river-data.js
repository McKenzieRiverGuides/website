// Shared USGS + NOAA river data helpers (Node & Cloudflare Workers compatible).

export const VIDA = "14162500";

export const GAUGES = [
  { site: "14158850", name: "McKenzie below Trail Bridge Dam", short: "below Trail Bridge Dam", place: "Near Belknap Springs", lid: "TRBO3", forecastLabel: "Trail Bridge" },
  { site: "14162500", name: "McKenzie near Vida", short: "near Vida", place: "Main gauge", lid: "VIDO3", forecastLabel: "Vida" },
  { site: "14163900", name: "McKenzie near Walterville", short: "near Walterville", place: "Walterville", lid: "MCZO3", forecastLabel: "Walterville" },
];

export const OGC_BASE = "https://api.waterdata.usgs.gov/ogcapi/v1/collections/";
export const NOAA_BASE = "https://api.water.noaa.gov/nwps/v1/gauges/";
export const WQ_PARAMS = ["00060", "00010", "00065", "63680", "00300", "00400"];

export const FRESH_MS = 20 * 60 * 1000;
export const EAGER_REFRESH_MS = 4 * 60 * 60 * 1000;
export const RETRY_COOLDOWN_MS = 5 * 60 * 1000;
export const STALE_NOTICE_MS = 2 * 60 * 60 * 1000;

const TWO_DAYS_MS = 48 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
const TWO_DECIMAL_CODES = new Set(["00065", "63680", "00300", "00400"]);

/**
 * Convert a raw USGS parameter value into display units and precision.
 * Water temperature (00010) converts from °C to °F (1 decimal); flow (00060) rounds to integer.
 */
export function convertValue(code, raw) {
  const n = Number(raw);
  if (code === "00010") return Math.round((n * 9 / 5 + 32) * 10) / 10;
  if (code === "00060") return Math.round(n);
  if (TWO_DECIMAL_CODES.has(code)) return Math.round(n * 100) / 100;
  return Math.round(n * 100) / 100;
}

function parseTimestamp(str) {
  if (!str) return NaN;
  return Date.parse(String(str).trim().replace(" ", "T"));
}

/**
 * Parse USGS `latest-continuous` GeoJSON into `{ [site]: { [code]: [epochMs, value] } }`.
 * Values are already converted via `convertValue`.
 */
export function parseLatestJson(json) {
  const out = {};
  const features = Array.isArray(json?.features) ? json.features : [];
  for (const f of features) {
    const p = f?.properties;
    if (!p) continue;
    const site = String(p.monitoring_location_id || "").replace(/^USGS-/, "");
    const code = String(p.parameter_code || "").trim();
    const raw = parseFloat(p.value);
    const t = parseTimestamp(p.time);
    if (!site || !code || isNaN(raw) || raw <= -999 || isNaN(t)) continue;
    const val = convertValue(code, raw);
    out[site] = out[site] || {};
    if (!out[site][code] || out[site][code][0] < t) {
      out[site][code] = [t, val];
    }
  }
  return out;
}

/**
 * Parse USGS `continuous` CSV into `{ [site]: { [code]: [[epochMs, value], ...] } }`.
 * Supports single-site CSV (using `defaultSite`) and multi-site CSV (`monitoring_location_id`).
 */
export function parseHistoryCsv(csv, defaultSite = VIDA) {
  const out = {};
  const text = String(csv || "").trim();
  if (!text) return out;
  const rows = text.split(/\r?\n/);
  if (rows.length < 2) return out;

  const head = rows[0].split(",").map((h) => h.trim());
  const ti = head.indexOf("time");
  const vi = head.indexOf("value");
  const ci = head.indexOf("parameter_code");
  const si = head.indexOf("monitoring_location_id");
  if (ti < 0 || vi < 0 || ci < 0) return out;

  for (let i = 1; i < rows.length; i++) {
    const line = rows[i].trim();
    if (!line) continue;
    const c = line.split(",");
    const raw = parseFloat(c[vi]);
    const t = parseTimestamp(c[ti]);
    const code = String(c[ci] || "").trim();
    const site = si >= 0 && c[si] ? String(c[si]).trim().replace(/^USGS-/, "") : defaultSite;
    if (!site || !code || isNaN(raw) || raw <= -999 || isNaN(t)) continue;
    out[site] = out[site] || {};
    out[site][code] = out[site][code] || [];
    out[site][code].push([t, convertValue(code, raw)]);
  }

  for (const site of Object.keys(out)) {
    for (const code of Object.keys(out[site])) {
      out[site][code].sort((a, b) => a[0] - b[0]);
    }
  }
  return out;
}

/**
 * Downsample an ascending `[[epochMs, value], ...]` series:
 * - full resolution within 48 hours of `nowMs`
 * - 1-hour buckets from 2 to 7 days old
 * - 3-hour buckets older than 7 days
 * Always preserves the very first point and the latest point in each bucket.
 */
export function downsampleSeries(pts, nowMs = Date.now()) {
  if (!Array.isArray(pts) || pts.length <= 2) return Array.isArray(pts) ? pts.slice() : [];
  const cutoff2d = nowMs - TWO_DAYS_MS;
  const cutoff7d = nowMs - SEVEN_DAYS_MS;
  const buckets = new Map();
  const recent = [];

  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const t = pt[0];
    if (t >= cutoff2d) {
      recent.push(pt);
    } else if (i === 0) {
      // Preserve the very first point so the range start stays anchored.
      buckets.set("__first__", pt);
    } else if (t >= cutoff7d) {
      buckets.set(`1h:${Math.floor(t / HOUR_MS)}`, pt);
    } else {
      buckets.set(`3h:${Math.floor(t / THREE_HOURS_MS)}`, pt);
    }
  }

  const older = Array.from(buckets.values()).sort((a, b) => a[0] - b[0]);
  return older.concat(recent);
}

function parseNoaaBlock(block) {
  const stage = [];
  const flow = [];
  const rows = Array.isArray(block?.data) ? block.data : [];
  for (const p of rows) {
    const t = parseTimestamp(p?.validTime);
    if (isNaN(t)) continue;
    const primary = parseFloat(p?.primary);
    if (!isNaN(primary) && primary > -999) {
      stage.push([t, convertValue("00065", primary)]);
    }
    const secondary = parseFloat(p?.secondary);
    if (!isNaN(secondary) && secondary > -999) {
      flow.push([t, Math.round(secondary * 1000)]);
    }
  }
  stage.sort((a, b) => a[0] - b[0]);
  flow.sort((a, b) => a[0] - b[0]);
  return { "00065": stage, "00060": flow };
}

/**
 * Parse NOAA NWPS `stageflow` JSON into forecast and observed stage/flow series.
 */
export function parseNoaaJson(json) {
  const f = json?.forecast || {};
  const issuedRaw = f.issuedTime ? parseTimestamp(f.issuedTime) : NaN;
  return {
    issued: isNaN(issuedRaw) ? null : issuedRaw,
    forecast: parseNoaaBlock(f),
    observed: parseNoaaBlock(json?.observed),
  };
}

function cloneSiteMap(map) {
  const out = {};
  if (!map || typeof map !== "object") return out;
  for (const site of Object.keys(map)) {
    out[site] = { ...(map[site] || {}) };
  }
  return out;
}

/**
 * Merge a fresh upstream fetch with the previous cached snapshot so partial failures
 * preserve the last known good data, and cold-start USGS outages fall back to NOAA observed data.
 */
export function mergeSnapshots(prev, fresh, nowMs = Date.now()) {
  const prevSnap = prev || {};
  const latest = cloneSiteMap(prevSnap.latest);
  const history = cloneSiteMap(prevSnap.history);
  const forecasts = { ...(prevSnap.forecasts || {}) };

  const freshLatest = fresh?.latest || {};
  for (const site of Object.keys(freshLatest)) {
    latest[site] = { ...(latest[site] || {}), ...(freshLatest[site] || {}) };
  }

  const freshHistory = fresh?.history || {};
  for (const site of Object.keys(freshHistory)) {
    history[site] = { ...(history[site] || {}), ...(freshHistory[site] || {}) };
  }

  const freshForecasts = fresh?.forecasts || {};
  for (const lid of Object.keys(freshForecasts)) {
    if (freshForecasts[lid]) forecasts[lid] = freshForecasts[lid];
  }

  // Fallback to NOAA observed flow/stage for any gauge lacking USGS data (e.g., cold start during outage).
  const noaaObserved = fresh?.noaaObserved || {};
  for (const g of GAUGES) {
    const obs = noaaObserved[g.lid];
    if (!obs) continue;
    for (const code of ["00060", "00065"]) {
      const obsSeries = obs[code] || [];
      if (!obsSeries.length) continue;
      if (!latest[g.site]?.[code]) {
        latest[g.site] = latest[g.site] || {};
        latest[g.site][code] = obsSeries[obsSeries.length - 1];
      }
      if (!history[g.site]?.[code]?.length) {
        history[g.site] = history[g.site] || {};
        history[g.site][code] = downsampleSeries(obsSeries, nowMs);
      }
    }
  }

  const usgsOk = Boolean(fresh?.usgsOk);
  const noaaOk = Boolean(fresh?.noaaOk);
  const anyOk = usgsOk || noaaOk;

  const usgsFetchedAt = usgsOk ? nowMs : (prevSnap.usgsFetchedAt ?? null);
  const noaaFetchedAt = noaaOk ? nowMs : (prevSnap.noaaFetchedAt ?? null);
  const fetchedAt = anyOk ? nowMs : (prevSnap.fetchedAt ?? null);

  return {
    version: 2,
    fetchedAt,
    usgsFetchedAt,
    noaaFetchedAt,
    lastAttemptAt: nowMs,
    usgsOk,
    noaaOk,
    latest,
    history,
    forecasts,
  };
}

function newestObservedAt(latest) {
  let newest = null;
  const vidaLatest = latest?.[VIDA];
  if (vidaLatest) {
    for (const pt of Object.values(vidaLatest)) {
      if (Array.isArray(pt) && typeof pt[0] === "number" && (newest === null || pt[0] > newest)) {
        newest = pt[0];
      }
    }
  }
  if (newest !== null) return newest;
  for (const siteMap of Object.values(latest || {})) {
    for (const pt of Object.values(siteMap || {})) {
      if (Array.isArray(pt) && typeof pt[0] === "number" && (newest === null || pt[0] > newest)) {
        newest = pt[0];
      }
    }
  }
  return newest;
}

/**
 * Format a snapshot into the JSON payload served to the browser by `/api/river`.
 */
export function buildClientPayload(snapshot, nowMs = Date.now()) {
  const s = snapshot || {};
  const usgsFetchedAt = s.usgsFetchedAt ?? null;
  const stale = !s.usgsOk || !usgsFetchedAt || (nowMs - usgsFetchedAt > STALE_NOTICE_MS);
  return {
    version: 2,
    fetchedAt: s.fetchedAt ?? null,
    usgsFetchedAt,
    noaaFetchedAt: s.noaaFetchedAt ?? null,
    observedAt: newestObservedAt(s.latest),
    usgsOk: Boolean(s.usgsOk),
    noaaOk: Boolean(s.noaaOk),
    stale,
    latest: s.latest || {},
    history: s.history || {},
    forecasts: s.forecasts || {},
  };
}
