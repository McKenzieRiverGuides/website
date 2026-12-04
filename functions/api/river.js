// Cloudflare Pages Function serving GET /api/river.
// Caches combined USGS + NOAA readings in RIVER_KV (falling back to Cloudflare Cache API)
// so river pages stay fast and resilient during USGS outages or mobile rate limits.

import {
  VIDA,
  GAUGES,
  OGC_BASE,
  NOAA_BASE,
  WQ_PARAMS,
  FRESH_MS,
  EAGER_REFRESH_MS,
  RETRY_COOLDOWN_MS,
  parseLatestJson,
  parseHistoryCsv,
  downsampleSeries,
  parseNoaaJson,
  mergeSnapshots,
  buildClientPayload,
} from "../../lib/river-data.js";

const KV_KEY = "snapshot:v1";
const CACHE_URL = "https://river-cache.internal/snapshot-v1";
const OTHER_SITES = GAUGES.filter((g) => g.site !== VIDA).map((g) => g.site);

function jsonResponse(data, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
    },
  });
}

async function readSnapshot(env, cache) {
  if (env?.RIVER_KV) {
    try {
      const val = await env.RIVER_KV.get(KV_KEY, { type: "json" });
      if (val && typeof val === "object") return val;
    } catch {
      // Fall through to Cache API fallback
    }
  }
  if (cache) {
    try {
      const res = await cache.match(CACHE_URL);
      if (res) return await res.json();
    } catch {
      // Ignore cache read error
    }
  }
  return null;
}

async function writeSnapshot(env, cache, snapshot) {
  if (env?.RIVER_KV) {
    try {
      await env.RIVER_KV.put(KV_KEY, JSON.stringify(snapshot));
    } catch {
      // Ignore KV write failure
    }
  }
  if (cache) {
    try {
      await cache.put(
        CACHE_URL,
        new Response(JSON.stringify(snapshot), {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
          },
        })
      );
    } catch {
      // Ignore Cache API write failure
    }
  }
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  let ctrl, timer;
  if (!signal && typeof AbortController !== "undefined") {
    ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
  }
  try {
    return await fetch(url, { ...options, signal: signal || ctrl?.signal });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isoDaysAgo(nowMs, days) {
  return new Date(nowMs - days * 864e5).toISOString().replace(/\.\d+Z$/, "Z");
}

function hasAnyData(snapshot) {
  if (!snapshot) return false;
  const hasLatest = Object.keys(snapshot.latest || {}).some((s) => Object.keys(snapshot.latest[s] || {}).length > 0);
  const hasHistory = Object.keys(snapshot.history || {}).some((s) =>
    Object.values(snapshot.history[s] || {}).some((arr) => Array.isArray(arr) && arr.length > 0)
  );
  const hasForecast = Object.values(snapshot.forecasts || {}).some(
    (f) => f && ((f["00060"] || []).length > 0 || (f["00065"] || []).length > 0)
  );
  return hasLatest || hasHistory || hasForecast;
}

async function fetchUpstream(env, timeoutMs) {
  const nowMs = Date.now();
  const usgsHeaders = { Accept: "application/json, text/csv;q=0.9" };
  if (env?.USGS_API_KEY) usgsHeaders["X-Api-Key"] = env.USGS_API_KEY;
  const noaaHeaders = {
    Accept: "application/json",
    "User-Agent": "MRGA Website (https://mckenzieguides.com, info@mckenzieguides.com)",
  };

  const siteIds = GAUGES.map((g) => `USGS-${g.site}`).join(",");
  const start30 = isoDaysAgo(nowMs, 30);
  const start7 = isoDaysAgo(nowMs, 7);

  const vidaCsvUrl = (code) =>
    `${OGC_BASE}continuous/items?f=csv&limit=10000&skipGeometry=true&properties=time,value,parameter_code&monitoring_location_id=USGS-${VIDA}&parameter_code=${code}&datetime=${start30}/..`;

  const urls = [
    { kind: "latest", url: `${OGC_BASE}latest-continuous/items?f=json&limit=500&skipGeometry=true&monitoring_location_id=${siteIds}&parameter_code=${WQ_PARAMS.join(",")}`, headers: usgsHeaders, type: "json" },
    { kind: "vidaHist", code: "00060", url: vidaCsvUrl("00060"), headers: usgsHeaders, type: "text" },
    { kind: "vidaHist", code: "00010", url: vidaCsvUrl("00010"), headers: usgsHeaders, type: "text" },
    { kind: "vidaHist", code: "00065", url: vidaCsvUrl("00065"), headers: usgsHeaders, type: "text" },
    { kind: "otherHist", url: `${OGC_BASE}continuous/items?f=csv&limit=10000&skipGeometry=true&properties=monitoring_location_id,time,value,parameter_code&monitoring_location_id=${OTHER_SITES.map((s) => `USGS-${s}`).join(",")}&parameter_code=00060&datetime=${start7}/..`, headers: usgsHeaders, type: "text" },
    ...GAUGES.map((g) => ({ kind: "noaa", lid: g.lid, url: `${NOAA_BASE}${g.lid}/stageflow`, headers: noaaHeaders, type: "json" })),
  ];

  const settled = await Promise.allSettled(
    urls.map(async (item) => {
      const res = await fetchWithTimeout(item.url, { headers: item.headers }, timeoutMs);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return item.type === "json" ? await res.json() : await res.text();
    })
  );

  let latest = {};
  let latestOk = false;
  let vidaFlowHistOk = false;
  const history = {};
  const forecasts = {};
  const noaaObserved = {};
  let vido3Ok = false;

  settled.forEach((result, idx) => {
    if (result.status !== "fulfilled") return;
    const item = urls[idx];
    const data = result.value;

    if (item.kind === "latest") {
      latest = parseLatestJson(data);
      latestOk = Object.keys(latest).length > 0;
    } else if (item.kind === "vidaHist") {
      const parsed = parseHistoryCsv(data, VIDA);
      const series = parsed[VIDA]?.[item.code];
      if (series && series.length > 0) {
        history[VIDA] = history[VIDA] || {};
        history[VIDA][item.code] = downsampleSeries(series, nowMs);
        if (item.code === "00060") vidaFlowHistOk = true;
      }
    } else if (item.kind === "otherHist") {
      const parsed = parseHistoryCsv(data);
      for (const site of Object.keys(parsed)) {
        history[site] = history[site] || {};
        for (const code of Object.keys(parsed[site])) {
          if (parsed[site][code].length > 0) {
            history[site][code] = downsampleSeries(parsed[site][code], nowMs);
          }
        }
      }
    } else if (item.kind === "noaa") {
      const parsed = parseNoaaJson(data);
      forecasts[item.lid] = {
        issued: parsed.issued,
        "00065": parsed.forecast["00065"],
        "00060": parsed.forecast["00060"],
      };
      noaaObserved[item.lid] = parsed.observed;
      if (item.lid === "VIDO3" && (parsed.forecast["00060"].length > 0 || parsed.forecast["00065"].length > 0 || parsed.observed["00060"].length > 0)) {
        vido3Ok = true;
      }
    }
  });

  const usgsOk = latestOk && (vidaFlowHistOk || Boolean(latest[VIDA]?.["00060"]));
  return {
    latest,
    history,
    forecasts,
    noaaObserved,
    usgsOk,
    noaaOk: vido3Ok,
  };
}

async function refresh(env, cache, prevSnapshot, timeoutMs) {
  const nowMs = Date.now();
  const fresh = await fetchUpstream(env, timeoutMs);
  const merged = mergeSnapshots(prevSnapshot, fresh, nowMs);
  if (hasAnyData(merged)) {
    await writeSnapshot(env, cache, merged);
  }
  return merged;
}

export async function onRequest(context) {
  const { request, env = {}, waitUntil } = context;
  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed." }, 405, "no-store");
  }

  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const now = Date.now();
  const snapshot = await readSnapshot(env, cache);

  const age = snapshot && snapshot.fetchedAt ? now - snapshot.fetchedAt : Infinity;
  const sinceAttempt = snapshot ? now - (snapshot.lastAttemptAt || snapshot.fetchedAt || 0) : Infinity;

  if (snapshot && hasAnyData(snapshot) && (age < FRESH_MS || sinceAttempt < RETRY_COOLDOWN_MS)) {
    return jsonResponse(buildClientPayload(snapshot, now), 200, "public, max-age=120, stale-while-revalidate=600");
  }

  if (snapshot && hasAnyData(snapshot) && age < EAGER_REFRESH_MS) {
    const bg = refresh(env, cache, snapshot, 8000).catch(() => {});
    if (typeof waitUntil === "function") waitUntil(bg);
    return jsonResponse(buildClientPayload(snapshot, now), 200, "public, max-age=60, stale-while-revalidate=300");
  }

  const timeoutMs = snapshot ? 4000 : 8000;
  const merged = await refresh(env, cache, snapshot, timeoutMs);
  if (hasAnyData(merged)) {
    return jsonResponse(buildClientPayload(merged, Date.now()), 200, "public, max-age=60, stale-while-revalidate=300");
  }

  return jsonResponse({ error: "River readings are temporarily unavailable." }, 503, "no-store");
}
