/* MRGA shared script: phone menu + helpers for reading the public directory sheet. */
(function () {
  var b = document.body, btn = b.querySelector(".menu-btn"), panel = document.getElementById("menuPanel");
  if (!btn || !panel) return;
  function setOpen(open) {
    panel.classList.toggle("open", open);
    b.classList.toggle("menu-open", open);
    btn.setAttribute("aria-expanded", open);
    btn.textContent = open ? "Close" : "Menu";
  }
  btn.addEventListener("click", function () { setOpen(!panel.classList.contains("open")); });
  /* Esc closes the menu and puts the keyboard back on the Menu button. */
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && panel.classList.contains("open")) { setOpen(false); btn.focus(); }
  });
})();

/* Public directory sheet ("MRGA Directory – Public (website)"), read as CSV. Same parser as src/_data/directory.js. */
window.MRGA = window.MRGA || {};
MRGA.SHEET_ID = "186En2Teq58HH3EeufoKBbKtzYxZ5xnfdvxa9OvzV780";
MRGA.sheet = function (tab) {
  return fetch("https://docs.google.com/spreadsheets/d/" + MRGA.SHEET_ID + "/gviz/tq?tqx=out:csv&headers=1&sheet=" + encodeURIComponent(tab))
    .then(function (r) { if (!r.ok) throw r.status; return r.text(); })
    .then(function (csv) {
      var rows = [], row = [], f = "", q = false;
      for (var i = 0; i < csv.length; i++) {
        var c = csv[i];
        if (q) { if (c === '"' && csv[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c; }
        else if (c === '"') q = true;
        else if (c === ",") { row.push(f); f = ""; }
        else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; }
        else if (c !== "\r") f += c;
      }
      if (f || row.length) { row.push(f); rows.push(row); }
      var head = rows.shift().map(function (h) { return h.trim(); });
      return rows.map(function (r) {
        var o = {}; head.forEach(function (h, j) { if (h) o[h] = (r[j] || "").trim(); }); return o;
      }).filter(function (o) { return Object.keys(o).some(function (k) { return o[k]; }); });
    });
};
MRGA.esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
/* Data baked into the page at build time: <script type="application/json" id="...">. */
MRGA.baked = function (id) { var el = document.getElementById(id); try { return el ? JSON.parse(el.textContent) : null; } catch (e) { return null; } };
/* Hide events whose date has passed since the last build. */
document.querySelectorAll("[data-event-date]").forEach(function (el) {
  if (new Date(el.getAttribute("data-event-date") + "T23:59:59") < new Date()) el.hidden = true;
});
document.querySelectorAll("[data-events-limit]").forEach(function (box) {
  var max = +box.getAttribute("data-events-limit");
  box.querySelectorAll("[data-event]:not([hidden])").forEach(function (el, i) { if (i >= max) el.hidden = true; });
});
document.querySelectorAll("[data-events]").forEach(function (box) {
  if (!box.querySelector("[data-event]:not([hidden])")) box.hidden = true;
});

/* Officer guide-card & event popups (<dialog>) and one-click copy buttons. */
(function () {
  document.addEventListener("click", function (e) {
    var trigger = e.target.closest("[data-guide-dialog], [data-ev-dialog]");
    if (trigger) {
      if (trigger.hasAttribute("data-ev-dialog") && !window.matchMedia("(max-width: 700px)").matches) return;
      var id = trigger.getAttribute("data-guide-dialog") || trigger.getAttribute("data-ev-dialog");
      var dlg = document.getElementById(id);
      if (dlg && typeof dlg.showModal === "function") dlg.showModal();
      return;
    }
    var closeBtn = e.target.closest(".guide-dlg-close, .ev-dlg-close");
    if (closeBtn) {
      var openDlg = closeBtn.closest("dialog");
      if (openDlg) openDlg.close();
      return;
    }
    if (e.target.matches("dialog.guide-dialog, dialog.ev-dialog")) {
      e.target.close();
      return;
    }
    if (window.matchMedia("(max-width: 700px)").matches && !e.target.closest("a, button, .adm-tools")) {
      var evCard = e.target.closest(".ev[data-ev-card-dialog]");
      if (evCard) {
        var evDlg = document.getElementById(evCard.getAttribute("data-ev-card-dialog"));
        if (evDlg && typeof evDlg.showModal === "function") evDlg.showModal();
        return;
      }
    }
    var copyBtn = e.target.closest("[data-copy]");
    if (copyBtn) {
      var val = copyBtn.getAttribute("data-copy") || "";
      if (!val) return;
      function markCopied() {
        var lbl = copyBtn.querySelector(".copy-label");
        copyBtn.classList.add("copied");
        if (lbl) lbl.textContent = "Copied";
        clearTimeout(copyBtn._copyTimer);
        copyBtn._copyTimer = setTimeout(function () {
          copyBtn.classList.remove("copied");
          if (lbl) lbl.textContent = "";
        }, 1800);
      }
      function fallbackCopy() {
        var ta = document.createElement("textarea");
        ta.value = val;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0";
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand("copy"); } catch (err) {}
        document.body.removeChild(ta);
        markCopied();
      }
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(val).then(markCopied, fallbackCopy);
      } else {
        fallbackCopy();
      }
    }
  });
})();
