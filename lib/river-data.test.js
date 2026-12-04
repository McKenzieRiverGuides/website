import test from "node:test";
import assert from "node:assert/strict";

import {
  VIDA,
  FRESH_MS,
  EAGER_REFRESH_MS,
  parseLatestJson,
  parseHistoryCsv,
  downsampleSeries,
  parseNoaaJson,
  mergeSnapshots,
  buildClientPayload,
} from "./river-data.js";
import { onRequest } from "../functions/api/river.js";

function makeMemoryKv(initial = null) {
  const store = new Map();
  if (initial !== null) store.set("snapshot:v2", JSON.stringify(initial));
  return {
    async get(key, opts) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return opts?.type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
    _store: store,
  };
}

test("parseLatestJson converts water temp to F, keeps newest timestamp, and filters sentinel values", () => {
  const geo = {
    features: [
      { properties: { monitoring_location_id: "USGS-14162500", parameter_code: "00060", time: "2026-12-04T04:00:00+00:00", value: "2500" } },
      { properties: { monitoring_location_id: "USGS-14162500", parameter_code: "00060", time: "2026-12-04T04:15:00+00:00", value: "2510" } },
      { properties: { monitoring_location_id: "USGS-14162500", parameter_code: "00010", time: "2026-12-04T04:15:00+00:00", value: "10.0" } },
      { properties: { monitoring_location_id: "USGS-14162500", parameter_code: "00065", time: "2026-12-04T04:15:00+00:00", value: "-999999" } },
      { properties: { monitoring_location_id: "USGS-14158850", parameter_code: "00060", time: "2026-12-04T04:15:00+00:00", value: "840" } },
    ],
  };

  const out = parseLatestJson(geo);
  assert.deepEqual(out["14162500"]["00060"], [Date.parse("2026-12-04T04:15:00+00:00"), 2510]);
  assert.deepEqual(out["14162500"]["00010"], [Date.parse("2026-12-04T04:15:00+00:00"), 50]);
  assert.equal(out["14162500"]["00065"], undefined);
  assert.deepEqual(out["14158850"]["00060"], [Date.parse("2026-12-04T04:15:00+00:00"), 840]);
});

test("parseHistoryCsv handles single-site and multi-site CSVs and sorts ascending", () => {
  const singleCsv = [
    "x,y,time,value,parameter_code",
    ",,2026-12-04 04:30:00+00:00,10.0,00010",
    ",,2026-12-04 04:00:00+00:00,5.0,00010",
    ",,2026-12-04 04:15:00+00:00,-999999,00010",
  ].join("\n");
  const single = parseHistoryCsv(singleCsv, VIDA);
  assert.deepEqual(single[VIDA]["00010"], [
    [Date.parse("2026-12-04T04:00:00+00:00"), 41],
    [Date.parse("2026-12-04T04:30:00+00:00"), 50],
  ]);

  const multiCsv = [
    "x,y,monitoring_location_id,time,value,parameter_code",
    ",,USGS-14163900,2026-12-04 04:15:00+00:00,2010,00060",
    ",,USGS-14158850,2026-12-04 04:15:00+00:00,820,00060",
  ].join("\n");
  const multi = parseHistoryCsv(multiCsv);
  assert.equal(multi["14163900"]["00060"][0][1], 2010);
  assert.equal(multi["14158850"]["00060"][0][1], 820);
});

test("downsampleSeries keeps 48h full-res, 2-7d hourly, and >7d 3-hour buckets", () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const pts = [
    [now - 20 * 24 * 3600e3, 900], // very first point preserved
    [now - 20 * 24 * 3600e3 + 30 * 60e3, 910],
    [now - 20 * 24 * 3600e3 + 120 * 60e3, 920], // latest in that 3h bucket
    [now - 72 * 3600e3, 1000], // 2-7d -> hourly
    [now - 72 * 3600e3 + 45 * 60e3, 1020],
    [now - 71 * 3600e3, 1030],
    [now - 71 * 3600e3 + 30 * 60e3, 1040],
    [now - 10 * 3600e3, 2000], // within 48h -> full-res
    [now - 10 * 3600e3 + 15 * 60e3, 2010],
    [now - 10 * 3600e3 + 30 * 60e3, 2020],
  ];

  const out = downsampleSeries(pts, now);
  assert.deepEqual(out, [
    [now - 20 * 24 * 3600e3, 900],
    [now - 20 * 24 * 3600e3 + 120 * 60e3, 920],
    [now - 72 * 3600e3 + 45 * 60e3, 1020],
    [now - 71 * 3600e3 + 30 * 60e3, 1040],
    [now - 10 * 3600e3, 2000],
    [now - 10 * 3600e3 + 15 * 60e3, 2010],
    [now - 10 * 3600e3 + 30 * 60e3, 2020],
  ]);
});

test("parseNoaaJson parses forecast and observed stage/flow and converts kcfs to cfs", () => {
  const noaa = parseNoaaJson({
    observed: {
      data: [
        { validTime: "2026-12-04T03:00:00Z", primary: 1.4, secondary: 2.5 },
        { validTime: "2026-12-04T04:00:00Z", primary: -9999, secondary: -9999 },
      ],
    },
    forecast: {
      issuedTime: "2026-12-04T04:15:00Z",
      data: [
        { validTime: "2026-12-04T06:00:00Z", primary: 1.55, secondary: 2.75 },
      ],
    },
  });

  assert.equal(noaa.issued, Date.parse("2026-12-04T04:15:00Z"));
  assert.deepEqual(noaa.observed["00065"], [[Date.parse("2026-12-04T03:00:00Z"), 1.4]]);
  assert.deepEqual(noaa.observed["00060"], [[Date.parse("2026-12-04T03:00:00Z"), 2500]]);
  assert.deepEqual(noaa.forecast["00065"], [[Date.parse("2026-12-04T06:00:00Z"), 1.55]]);
  assert.deepEqual(noaa.forecast["00060"], [[Date.parse("2026-12-04T06:00:00Z"), 2750]]);
});

test("mergeSnapshots handles USGS outage with prior KV, NOAA outage, and cold-start NOAA observed fallback", () => {
  const t1 = 1_700_000_000_000;
  const healthy = mergeSnapshots(null, {
    latest: { [VIDA]: { "00060": [t1, 2500] } },
    history: { [VIDA]: { "00060": [[t1 - 900e3, 2480], [t1, 2500]] } },
    forecasts: { VIDO3: { issued: t1, "00060": [[t1 + 3600e3, 2600]], "00065": [] } },
    noaaObserved: {},
    usgsOk: true,
    noaaOk: true,
  }, t1);
  assert.equal(healthy.usgsOk, true);
  assert.equal(healthy.noaaOk, true);
  assert.equal(buildClientPayload(healthy, t1).stale, false);

  // USGS outage with prior snapshot preserves USGS data and marks stale
  const t2 = t1 + 3600e3;
  const usgsDown = mergeSnapshots(healthy, {
    latest: {},
    history: {},
    forecasts: { VIDO3: { issued: t2, "00060": [[t2 + 3600e3, 2700]], "00065": [] } },
    noaaObserved: {},
    usgsOk: false,
    noaaOk: true,
  }, t2);
  assert.equal(usgsDown.latest[VIDA]["00060"][1], 2500);
  assert.equal(usgsDown.usgsFetchedAt, t1);
  assert.equal(usgsDown.noaaFetchedAt, t2);
  assert.equal(buildClientPayload(usgsDown, t2).stale, true);

  // NOAA outage preserves prior forecasts
  const noaaDown = mergeSnapshots(healthy, {
    latest: { [VIDA]: { "00060": [t2, 2550] } },
    history: { [VIDA]: { "00060": [[t1, 2500], [t2, 2550]] } },
    forecasts: {},
    noaaObserved: {},
    usgsOk: true,
    noaaOk: false,
  }, t2);
  assert.equal(noaaDown.forecasts.VIDO3["00060"][0][1], 2600);
  assert.equal(noaaDown.noaaFetchedAt, t1);
  assert.equal(buildClientPayload(noaaDown, t2).stale, false);

  // Cold-start USGS outage falls back to NOAA observed
  const coldFallback = mergeSnapshots(null, {
    latest: {},
    history: {},
    forecasts: { VIDO3: { issued: t1, "00060": [[t1 + 3600e3, 2600]], "00065": [] } },
    noaaObserved: { VIDO3: { "00060": [[t1 - 3600e3, 2400], [t1, 2450]], "00065": [[t1, 1.35]] } },
    usgsOk: false,
    noaaOk: true,
  }, t1);
  assert.deepEqual(coldFallback.latest[VIDA]["00060"], [t1, 2450]);
  assert.equal(coldFallback.history[VIDA]["00060"].length, 2);
  assert.equal(buildClientPayload(coldFallback, t1).stale, true);
});

test("onRequest serves /api/river lifecycle: cold start, fresh hit, stale-while-revalidate, outage fallback, 503, 405", async () => {
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  let sawApiKey = null;

  try {
    // 1. Method check
    const postRes = await onRequest({ request: new Request("https://example.com/api/river", { method: "POST" }), env: {} });
    assert.equal(postRes.status, 405);

    // 2. Cold start fetches upstream and writes KV
    globalThis.fetch = async (url, opts) => {
      fetchCalls++;
      if (String(url).includes("api.waterdata.usgs.gov")) {
        sawApiKey = opts?.headers?.["X-Api-Key"] || null;
        if (String(url).includes("latest-continuous")) {
          return new Response(JSON.stringify({
            features: [
              { properties: { monitoring_location_id: "USGS-14162500", parameter_code: "00060", time: "2026-12-04T04:15:00+00:00", value: "2510" } },
              { properties: { monitoring_location_id: "USGS-14162500", parameter_code: "00010", time: "2026-12-04T04:15:00+00:00", value: "10.0" } },
            ],
          }));
        }
        if (String(url).includes("monitoring_location_id=USGS-14158850")) {
          return new Response("x,y,time,value,parameter_code\n,,2026-12-04 04:15:00+00:00,820,00060\n");
        }
        return new Response("x,y,time,value,parameter_code\n,,2026-12-04 04:00:00+00:00,2500,00060\n,,2026-12-04 04:15:00+00:00,2510,00060\n");
      }
      return new Response(JSON.stringify({
        observed: { data: [] },
        forecast: { issuedTime: "2026-12-04T04:15:00Z", data: [{ validTime: "2026-12-04T06:00:00Z", primary: 1.5, secondary: 2.6 }] },
      }));
    };

    const kv = makeMemoryKv();
    const res1 = await onRequest({
      request: new Request("https://example.com/api/river"),
      env: { RIVER_KV: kv, USGS_API_KEY: "test-key-123" },
    });
    assert.equal(res1.status, 200);
    assert.equal(sawApiKey, "test-key-123");
    assert.equal(fetchCalls, 13);
    const body1 = await res1.json();
    assert.equal(body1.version, 2);
    assert.equal(body1.stale, false);
    assert.equal(body1.latest[VIDA]["00060"][1], 2510);
    assert.equal(body1.latest[VIDA]["00010"][1], 50);
    assert.ok(kv._store.has("snapshot:v2"));

    // 3. Fresh cache hit does not call fetch
    fetchCalls = 0;
    const res2 = await onRequest({
      request: new Request("https://example.com/api/river"),
      env: { RIVER_KV: kv },
    });
    assert.equal(res2.status, 200);
    assert.equal(fetchCalls, 0);

    // 4. Stale-while-revalidate (>20 min, <4h) returns cached immediately and schedules waitUntil
    const now = Date.now();
    const agedKv = makeMemoryKv({
      version: 2,
      fetchedAt: now - FRESH_MS - 60_000,
      usgsFetchedAt: now - FRESH_MS - 60_000,
      noaaFetchedAt: now - FRESH_MS - 60_000,
      lastAttemptAt: now - FRESH_MS - 60_000,
      usgsOk: true,
      noaaOk: true,
      latest: { [VIDA]: { "00060": [now - 1800_000, 2400] } },
      history: { [VIDA]: { "00060": [[now - 1800_000, 2400]] } },
      forecasts: {},
    });
    let bgPromise = null;
    const res3 = await onRequest({
      request: new Request("https://example.com/api/river"),
      env: { RIVER_KV: agedKv },
      waitUntil(p) { bgPromise = p; },
    });
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    assert.equal(body3.latest[VIDA]["00060"][1], 2400);
    assert.ok(bgPromise, "waitUntil should be called for background refresh");
    await bgPromise;
    const afterBg = await agedKv.get("snapshot:v2", { type: "json" });
    assert.equal(afterBg.latest[VIDA]["00060"][1], 2510);

    // 5. Outage with >4h old snapshot preserves prior readings and marks stale: true
    globalThis.fetch = async () => new Response("Service Unavailable", { status: 503 });
    const oldTime = now - EAGER_REFRESH_MS - 60_000;
    const outageKv = makeMemoryKv({
      version: 2,
      fetchedAt: oldTime,
      usgsFetchedAt: oldTime,
      noaaFetchedAt: oldTime,
      lastAttemptAt: oldTime,
      usgsOk: true,
      noaaOk: true,
      latest: { [VIDA]: { "00060": [oldTime, 2222] } },
      history: { [VIDA]: { "00060": [[oldTime, 2222]] } },
      forecasts: { VIDO3: { issued: oldTime, "00060": [[oldTime + 3600e3, 2300]], "00065": [] } },
    });
    const res4 = await onRequest({
      request: new Request("https://example.com/api/river"),
      env: { RIVER_KV: outageKv },
    });
    assert.equal(res4.status, 200);
    const body4 = await res4.json();
    assert.equal(body4.stale, true);
    assert.equal(body4.latest[VIDA]["00060"][1], 2222);

    // 6. Complete cold-start failure returns 503
    const emptyKv = makeMemoryKv();
    const res5 = await onRequest({
      request: new Request("https://example.com/api/river"),
      env: { RIVER_KV: emptyKv },
    });
    assert.equal(res5.status, 503);
  } finally {
    globalThis.fetch = realFetch;
  }
});
