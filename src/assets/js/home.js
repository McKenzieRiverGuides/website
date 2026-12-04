/* Homepage: hero slideshow, festival video, river gauge card, member counts. */
/* Hero slideshow of historic photos: crossfades every 7 s with a slow zoom; loads each next photo just before it shows.
   With a single photo it simply zooms slowly. Pause button; no auto-advance for reduced-motion users. */
(function () {
  var slides = [].slice.call(document.querySelectorAll(".hist-photo")), cap = document.getElementById("histCap"), btn = document.getElementById("heroToggle");
  slides.forEach(function (im) { if (im.dataset.pos) im.style.objectPosition = im.dataset.pos; });
  if (slides.length < 2) { if (slides[0]) slides[0].classList.add("solo"); return; }
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  var i = 0, timer = null, HOLD = 7000;
  function prep(im) { if (!im.getAttribute("src") && im.dataset.src) im.src = im.dataset.src; }
  function go() {
    var cur = slides[i]; i = (i + 1) % slides.length; var nxt = slides[i];
    prep(nxt); prep(slides[(i + 1) % slides.length]);
    nxt.classList.remove("on", "out"); void nxt.offsetWidth; nxt.classList.add("on");
    setTimeout(function () { cur.classList.add("out"); cur.classList.remove("on"); }, 1700);
    cap.style.opacity = 0; setTimeout(function () { cap.textContent = nxt.dataset.cap || ""; cap.style.opacity = 1; }, 800);
  }
  function start() { clearInterval(timer); timer = setInterval(go, HOLD); }
  btn.hidden = false;
  btn.addEventListener("click", function () {
    if (timer) { clearInterval(timer); timer = null; btn.textContent = "▶"; btn.setAttribute("aria-label", "Play slideshow"); }
    else { go(); start(); btn.textContent = "❚❚"; btn.setAttribute("aria-label", "Pause slideshow"); }
  });
  window.addEventListener("load", function () { prep(slides[1]); start(); });
})();

/* Festival background video: loads only when the section comes near the screen, plays while visible,
   pause button for everyone, still image only for people who prefer reduced motion. */
(function () {
  var v = document.getElementById("festVideo"), b = document.getElementById("vidToggle");
  if (!v) return;
  var userPaused = false, loaded = false;
  function show(playing) { b.textContent = playing ? "❚❚" : "▶"; b.setAttribute("aria-label", (playing ? "Pause" : "Play") + " background video"); }
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) { show(false); b.hidden = true; return; }
  function load() { if (loaded) return; loaded = true; v.querySelectorAll("source").forEach(function (s) { s.src = s.dataset.src; }); v.load(); }
  function play() { var p = v.play(); show(true); if (p) p.catch(function () { show(false); }); }
  var io = new IntersectionObserver(function (es) {
    es.forEach(function (e) {
      if (e.isIntersecting) { load(); if (!userPaused) play(); } else { v.pause(); }
    });
  }, { rootMargin: "200px 0px" });
  io.observe(v.parentElement);
  b.addEventListener("click", function () { userPaused = !v.paused; if (v.paused) { load(); play(); } else { v.pause(); show(false); } });
})();

/* Live river readings from USGS gauge 14162500 (McKenzie River near Vida), via /api/river (cached in KV),
   falling back to direct USGS API calls (e.g. localhost dev) or localStorage if offline. */
(function () {
  var OGC = "https://api.waterdata.usgs.gov/ogcapi/v1/collections/", SITE = "USGS-14162500", VIDA = "14162500";
  var STORAGE_KEY = "mrga_river_v1";
  function set(id, text) { var el = document.getElementById(id); if (el) el.textContent = text; }
  var wrapEl = document.getElementById("g-spark-wrap");

  function fmtWhen(ms) {
    return new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function fetchWithTimeout(url, timeoutMs) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : {})
      .then(function (r) { if (timer) clearTimeout(timer); return r; }, function (e) { if (timer) clearTimeout(timer); throw e; });
  }

  function saveLocal(payload) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(payload)); } catch (e) {}
  }

  function readLocal() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && (parsed.latest?.[VIDA] || parsed.history?.[VIDA]) ? parsed : null;
    } catch (e) { return null; }
  }

  function renderHomeGauge(data) {
    var v = (data.latest && data.latest[VIDA]) || {};
    if (v["00060"]) set("g-flow", Math.round(v["00060"][1]).toLocaleString());
    if (v["00010"]) set("g-temp", Math.round(v["00010"][1]) + "°F");
    if (v["00065"]) set("g-height", v["00065"][1].toFixed(2) + " ft");
    var when = v["00060"] || v["00010"] || v["00065"];
    var refMs = when ? when[0] : (data.observedAt || data.usgsFetchedAt || null);
    if (data.stale) {
      set("g-updated", refMs ? "USGS gauge · cached from " + fmtWhen(refMs) : "USGS gauge · cached readings");
    } else {
      set("g-updated", refMs ? "USGS gauge · updated " + fmtWhen(refMs) : "USGS gauge 14162500");
    }

    var flowArr = (data.history && data.history[VIDA] && data.history[VIDA]["00060"]) || [];
    var anchor = flowArr.length ? flowArr[flowArr.length - 1][0] : Date.now();
    var pts = flowArr.filter(function (p) { return p[0] >= anchor - 7 * 864e5; });
    if (pts.length > 1) {
      var vs = pts.map(function (p) { return p[1]; }), lo = Math.min.apply(0, vs), hi = Math.max.apply(0, vs), span = hi - lo || 1;
      var t0 = pts[0][0], dt = (pts[pts.length - 1][0] - t0) || 1;
      var pathEl = document.querySelector("#g-spark path");
      if (pathEl) pathEl.setAttribute("d", pts.map(function (p, i) { return (i ? "L" : "M") + ((p[0] - t0) / dt * 300).toFixed(1) + " " + (52 - (p[1] - lo) / span * 48).toFixed(1); }).join(" "));
    }
    if (wrapEl) wrapEl.classList.add("done");
  }

  function fetchDirect() {
    var start = new Date(Date.now() - 7 * 864e5).toISOString().replace(/\.\d+Z$/, "Z");
    var pLatest = fetchWithTimeout(OGC + "latest-continuous/items?f=json&limit=50&skipGeometry=true&monitoring_location_id=" + SITE + "&parameter_code=00060,00010,00065", 9000)
      .then(function (r) { if (!r.ok) throw r.status; return r.json(); })
      .then(function (d) {
        var v = {};
        (d.features || []).forEach(function (f) {
          var p = f.properties, n = parseFloat(p.value), t = Date.parse((p.time || "").replace(" ", "T"));
          if (isNaN(n) || n <= -999 || isNaN(t)) return;
          v[p.parameter_code] = [t, p.parameter_code === "00010" ? Math.round((n * 9 / 5 + 32) * 10) / 10 : n];
        });
        return v;
      });
    var pHist = fetchWithTimeout(OGC + "continuous/items?f=csv&limit=10000&skipGeometry=true&properties=time,value&monitoring_location_id=" + SITE + "&parameter_code=00060&datetime=" + start + "/..", 9000)
      .then(function (r) { if (!r.ok) throw r.status; return r.text(); })
      .then(function (csv) {
        var rows = csv.trim().split(/\r?\n/), head = rows.shift().split(","), ti = head.indexOf("time"), vi = head.indexOf("value");
        return rows.map(function (l) { var c = l.split(","); return [Date.parse((c[ti] || "").replace(" ", "T")), parseFloat(c[vi])]; })
          .filter(function (p) { return !isNaN(p[0]) && !isNaN(p[1]) && p[1] > -999; }).sort(function (a, b) { return a[0] - b[0]; });
      });
    return Promise.all([pLatest, pHist]).then(function (res) {
      if (!Object.keys(res[0]).length && !res[1].length) throw new Error("Empty direct USGS data");
      var latest = {}, history = {};
      latest[VIDA] = res[0];
      history[VIDA] = { "00060": res[1] };
      return { version: 1, fetchedAt: Date.now(), usgsFetchedAt: Date.now(), stale: false, latest: latest, history: history };
    });
  }

  fetchWithTimeout("/api/river", 8000)
    .then(function (r) { if (!r.ok) throw r.status; return r.json(); })
    .then(function (data) {
      if (!data || (!data.latest?.[VIDA] && !data.history?.[VIDA])) throw new Error("Empty payload");
      saveLocal(data);
      renderHomeGauge(data);
    })
    .catch(function () {
      return fetchDirect()
        .then(function (data) {
          saveLocal(data);
          renderHomeGauge(data);
        })
        .catch(function () {
          var cached = readLocal();
          if (cached) {
            cached.stale = true;
            renderHomeGauge(cached);
          } else {
            set("g-updated", "Live readings are slow or unavailable right now. See USGS for current data.");
            if (wrapEl) wrapEl.classList.add("done");
          }
        });
    });
})();

/* Guide and member counts: baked in at build time from the public directory sheet, refreshed quietly from the live sheet. */
(function () {
  document.querySelectorAll("[data-count]").forEach(function (el) {
    var tab = el.getAttribute("data-count");
    MRGA.sheet(tab).then(function (rows) {
      rows = rows.filter(function (r) { return tab === "Guides" ? (r["First Name"] || r["Last Name"]) : r.Name; });
      if (rows.length) el.textContent = rows.length;
    }).catch(function () {});
  });
})();
