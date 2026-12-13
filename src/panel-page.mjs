// The bridge's status page (0.9.10): one self-contained HTML document, served
// by lan-server.mjs at http://127.0.0.1:7373/ to a browser on the bridge PC.
// What it shows and every word in it come from /panel/status
// (panel.mjs → buildPanelStatus); this file only draws.
//
// Rules for editing it:
//   - no external files (the PC may have no internet) and no build step: the
//     binary carries this string;
//   - bridge PCs run old browsers (a Chrome 109 on Windows 7 is in the
//     fleet): plain ES5-style script, no CSS newer than 2021;
//   - everything from /panel/status goes in with textContent, never as HTML
//     (printer names are typed by staff);
//   - the embedded script has no backticks and no "${", so it can live in
//     this template literal untouched.

/** Sent with the page. Inline code only, calls only to the bridge itself. */
export const PANEL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** @param {{ version: string }} opts */
export function renderPanelPage({ version }) {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Print Bridge</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%230f172a'/%3E%3Cpath d='M10 13V8h12v5M10 22H8a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-2M10 18h12v7H10z' fill='none' stroke='%23f59e0b' stroke-width='2' stroke-linejoin='round'/%3E%3C/svg%3E">
<style>
:root{
  --bg:#f3f4f6;--card:#ffffff;--line:#e2e5ea;--text:#0f172a;--muted:#5b6678;
  --ok:#15803d;--ok-bg:#eaf7ee;--warn:#b45309;--warn-bg:#fdf5e3;--bad:#b91c1c;--bad-bg:#fdecec;
  --idle:#5b6678;--idle-bg:#eef0f3;--btn:#0f172a;--btn-fg:#ffffff;--focus:#f59e0b;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#0b1120;--card:#141d2f;--line:#26324a;--text:#e8edf5;--muted:#9aa7bd;
    --ok:#4ade80;--ok-bg:#12301f;--warn:#fbbf24;--warn-bg:#33270d;--bad:#f87171;--bad-bg:#3a1717;
    --idle:#9aa7bd;--idle-bg:#1c2740;--btn:#e8edf5;--btn-fg:#0b1120;
  }
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:760px;margin:0 auto;padding:20px 16px 40px}
header{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.logo{flex:none;width:40px;height:40px;border-radius:10px;background:#0f172a;display:flex;align-items:center;justify-content:center}
.logo svg{width:24px;height:24px}
.brand{min-width:0;flex:1}
.brand b{display:block;font-size:18px;line-height:1.2}
.brand span{display:block;font-size:13px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pill{flex:none;font-size:13px;font-weight:600;padding:4px 10px;border-radius:999px;background:var(--warn-bg);color:var(--warn)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px}
.hero{display:flex;gap:16px;align-items:flex-start;padding:20px;border-left-width:6px}
.hero .ico{flex:none;width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center}
.hero .ico svg{width:26px;height:26px}
.hero h1{margin:0;font-size:26px;line-height:1.2;letter-spacing:-.01em}
.hero p{margin:6px 0 0;color:var(--muted);font-size:16px}
.lv-ok{border-left-color:var(--ok)}.lv-ok .ico{background:var(--ok-bg);color:var(--ok)}
.lv-warn{border-left-color:var(--warn)}.lv-warn .ico{background:var(--warn-bg);color:var(--warn)}
.lv-bad{border-left-color:var(--bad)}.lv-bad .ico{background:var(--bad-bg);color:var(--bad)}
.lv-idle{border-left-color:var(--idle)}.lv-idle .ico{background:var(--idle-bg);color:var(--idle)}
h2{margin:26px 4px 8px;font-size:13px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);display:flex;justify-content:space-between;gap:12px;align-items:baseline}
h2 small{font-size:13px;font-weight:500;letter-spacing:0;text-transform:none}
.rows>div{padding:14px 16px;border-top:1px solid var(--line)}
.rows>div:first-child{border-top:0}
.printer{display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap}
.dot{flex:none;width:12px;height:12px;border-radius:50%;margin-top:6px}
.dot.ok{background:var(--ok)}.dot.warn{background:var(--warn)}.dot.bad{background:var(--bad)}.dot.idle{background:transparent;border:2px solid var(--idle)}
.printer .what{flex:1;min-width:200px}
.printer .top{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px}
.printer .name{font-size:17px;font-weight:650}
.printer .via{font-size:14px;color:var(--muted);font-variant-numeric:tabular-nums;word-break:break-word}
.printer .state{font-weight:600}
.state.ok{color:var(--ok)}.state.warn{color:var(--warn)}.state.bad{color:var(--bad)}.state.idle{color:var(--idle)}
.hint{font-size:14px;color:var(--muted);margin-top:4px}
.result{font-size:14px;margin-top:8px;padding:8px 10px;border-radius:8px}
.result.ok{background:var(--ok-bg);color:var(--ok)}.result.bad{background:var(--bad-bg);color:var(--bad)}
button{font:inherit;font-size:15px;font-weight:600;min-height:44px;padding:8px 16px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer}
button:hover{border-color:var(--muted)}
button:disabled{opacity:.55;cursor:default}
button:focus-visible,summary:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.ticket{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
.ticket time{flex:none;width:48px;color:var(--muted);font-variant-numeric:tabular-nums}
.ticket .what{flex:1;min-width:160px}
.ticket .what span{color:var(--muted)}
.chip{flex:none;font-size:13px;font-weight:700;padding:3px 10px;border-radius:999px}
.chip.printed{background:var(--ok-bg);color:var(--ok)}
.chip.failed{background:var(--bad-bg);color:var(--bad)}
.chip.printing{background:var(--warn-bg);color:var(--warn);animation:pulse 1.2s ease-in-out infinite}
.ticket .err{flex-basis:100%;font-size:14px;color:var(--bad);padding-left:60px}
@keyframes pulse{50%{opacity:.55}}
@media (prefers-reduced-motion:reduce){.chip.printing{animation:none}}
.empty{color:var(--muted)}
.notice{margin-top:10px;padding:12px 16px;border-radius:12px;font-size:15px}
.notice.bad{background:var(--bad-bg);color:var(--bad)}.notice.warn{background:var(--warn-bg);color:var(--warn)}.notice.idle{background:var(--idle-bg);color:var(--text)}
details{margin-top:26px}
summary{cursor:pointer;color:var(--muted);font-size:14px;font-weight:600;padding:6px 4px;border-radius:6px}
dl{margin:8px 0 0;padding:14px 16px;display:grid;grid-template-columns:minmax(120px,auto) 1fr;gap:8px 16px;font-size:14px}
dt{color:var(--muted)}dd{margin:0;font-variant-numeric:tabular-nums;word-break:break-word}
footer{margin-top:22px;font-size:13px;color:var(--muted);text-align:center}
.stale{opacity:.45;pointer-events:none}
</style>
</head>
<body>
<main>
  <header>
    <div class="logo" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><path d="M7 9V4h10v5M7 17H5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2M7 14h10v6H7z"/></svg></div>
    <div class="brand"><b>Print Bridge</b><span id="sub">Andes Cocina · v${esc(version)}</span></div>
    <div class="pill" id="pill" hidden>Reconectando…</div>
  </header>

  <section class="card hero lv-idle" id="hero" role="status" aria-live="polite">
    <div class="ico" id="hero-ico" aria-hidden="true"></div>
    <div><h1 id="hero-title">Cargando…</h1><p id="hero-detail">Leyendo el estado del bridge.</p></div>
  </section>
  <div id="notices"></div>

  <div id="body">
    <h2>Impresoras</h2>
    <div class="card rows" id="printers"><div class="empty">Cargando…</div></div>

    <h2>Últimos tickets <small id="counts"></small></h2>
    <div class="card rows" id="tickets"><div class="empty">Cargando…</div></div>

    <details>
      <summary>Datos para soporte</summary>
      <dl class="card" id="details"></dl>
    </details>
  </div>

  <footer id="foot">Esta página solo se ve desde esta PC. Puedes cerrarla: el bridge sigue imprimiendo.</footer>
</main>
<script>
(function () {
  "use strict";
  var ICONS = {
    ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4L2.5 20h19L12 4z"/><path d="M12 10v4.5M12 17.5v.1"/></svg>',
    bad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
    idle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>'
  };
  var POLL_MS = 3000;
  // The restart wrapper brings a crashed bridge back in about 5 s: only after
  // this many missed polls is it "closed".
  var CLOSED_AFTER = 4;
  var TEST_OK = "Prueba enviada. Si no salió el papel, revisa la impresora: papel, tapa y luz de error.";

  var last = null;       // last good /panel/status
  var fails = 0;         // polls missed in a row
  var testing = {};      // printer id -> true while its test prints
  var results = {};      // printer id -> { ok, text, until }
  var drawn = "";

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function hhmm(iso) {
    var d = new Date(iso);
    return isNaN(d) ? "" : pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function ago(iso) {
    var s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (isNaN(s)) return "";
    if (s < 60) return "hace un momento";
    if (s < 3600) return "hace " + Math.floor(s / 60) + " min";
    if (s < 86400) return "hace " + Math.floor(s / 3600) + " h";
    return "el " + new Date(iso).toLocaleDateString("es");
  }

  function setHero(level, title, detail) {
    var hero = $("hero");
    hero.className = "card hero lv-" + level;
    $("hero-ico").innerHTML = ICONS[level] || ICONS.idle;
    $("hero-title").textContent = title;
    $("hero-detail").textContent = detail;
    document.title = (level === "ok" ? "" : "⚠ ") + "Print Bridge — " + title;
  }

  function drawPrinters(s) {
    var box = $("printers");
    var focused = document.activeElement && document.activeElement.getAttribute("data-printer");
    box.textContent = "";
    if (!s.printers.length) {
      box.appendChild(el("div", "empty", "Este bridge aún no tiene impresoras."));
      return;
    }
    s.printers.forEach(function (p) {
      var row = el("div", "printer");
      row.appendChild(el("span", "dot " + p.level));
      var what = el("div", "what");
      var top = el("div", "top");
      top.appendChild(el("span", "name", p.name));
      top.appendChild(el("span", "state " + p.level, p.title));
      what.appendChild(top);
      what.appendChild(el("div", "via", p.via + (p.last_ok_at ? " · último ticket " + ago(p.last_ok_at) : "")));
      if (p.hint) what.appendChild(el("div", "hint", p.hint));
      var r = results[p.id];
      if (r) what.appendChild(el("div", "result " + (r.ok ? "ok" : "bad"), r.text));
      row.appendChild(what);
      var btn = el("button", "", testing[p.id] ? "Imprimiendo…" : "Imprimir prueba");
      btn.type = "button";
      btn.disabled = !!testing[p.id];
      btn.setAttribute("data-printer", p.id);
      btn.addEventListener("click", function () { runTest(p.id); });
      row.appendChild(btn);
      box.appendChild(row);
      if (focused === p.id) btn.focus();
    });
  }

  function drawTickets(s) {
    var box = $("tickets");
    box.textContent = "";
    var since = hhmm(s.started_at);
    var c = s.counts;
    $("counts").textContent = c.printed + (c.printed === 1 ? " impreso" : " impresos") +
      (c.failed ? ", " + c.failed + (c.failed === 1 ? " fallo" : " fallos") : "") + " desde las " + since;
    if (!s.tickets.length) {
      box.appendChild(el("div", "empty", "Nada impreso desde que se abrió el bridge (" + since + ")."));
      return;
    }
    s.tickets.forEach(function (t) {
      var row = el("div", "ticket");
      var time = el("time", "", hhmm(t.at));
      time.setAttribute("datetime", t.at);
      row.appendChild(time);
      var what = el("div", "what", t.label + " ");
      var note = t.source === "offline" ? " · pedido sin internet" : t.source === "reprint" ? " · reimpresión" : "";
      what.appendChild(el("span", "", "→ " + t.printer + note));
      row.appendChild(what);
      row.appendChild(el("span", "chip " + t.state,
        t.state === "printed" ? "Impreso" : t.state === "failed" ? "Falló" : "Imprimiendo…"));
      if (t.error) row.appendChild(el("div", "err", t.error));
      box.appendChild(row);
    });
  }

  function drawNotices(s) {
    var box = $("notices");
    box.textContent = "";
    s.notices.forEach(function (n) { box.appendChild(el("div", "notice " + n.level, n.text)); });
  }

  function drawDetails(s) {
    var dl = $("details");
    dl.textContent = "";
    function add(k, v) { dl.appendChild(el("dt", "", k)); dl.appendChild(el("dd", "", v)); }
    add("Versión", "v" + s.version);
    add("Nombre de esta PC", s.label);
    add("Sistema", s.details.os);
    add("Abierto desde", hhmm(s.started_at) + " (" + ago(s.started_at) + ")");
    add("Andes Cocina", s.cloud === "online" ? "Conectado" : s.cloud === "starting" ? "Conectando…" : "Sin conexión");
    add("Dirección en la red local", s.details.address.length ? s.details.address.join(", ") : "Sin red");
    if (s.details.fiscal.length) add("Máquina fiscal", s.details.fiscal.join(", "));
    if (s.details.restart) {
      add("Último reinicio automático", new Date(s.details.restart.at).toLocaleString("es") + " (" + s.details.restart.reason + ")");
    }
  }

  function draw() {
    var now = Date.now();
    Object.keys(results).forEach(function (id) { if (results[id].until < now) delete results[id]; });
    var closed = fails >= CLOSED_AFTER;
    $("pill").hidden = !(fails > 0 && !closed);
    $("body").className = closed ? "stale" : "";
    $("notices").className = closed ? "stale" : "";
    $("foot").hidden = closed;
    if (closed) {
      var win = last ? last.details.os === "Windows" : /Win/.test(navigator.platform || "");
      setHero("bad", "El bridge está cerrado", "Esta PC no está imprimiendo. " +
        (win ? "Ábrelo con el acceso directo «Print Bridge» del escritorio" : "Vuelve a abrir el bridge") +
        "; esta página se actualiza sola.");
      drawn = "";
      return;
    }
    if (!last) return;
    // Redraw only when something a person can see changed (the half-minute
    // bucket keeps "hace 2 min" moving).
    var sig = JSON.stringify([last.summary, last.printers, last.tickets, last.notices, last.details,
      last.cloud, last.counts, last.label, testing, results, Math.floor(now / 30000)]);
    if (sig === drawn) return;
    drawn = sig;
    setHero(last.summary.level, last.summary.title, last.summary.detail);
    $("sub").textContent = "Andes Cocina · v" + last.version + " · " + last.label;
    drawNotices(last);
    drawPrinters(last);
    drawTickets(last);
    drawDetails(last);
  }

  function poll() {
    if (document.hidden) return;
    fetch("/panel/status", { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("status"); return r.json(); })
      .then(function (s) { fails = 0; last = s; draw(); })
      .catch(function () { fails++; draw(); });
  }

  function runTest(id) {
    if (testing[id]) return;
    testing[id] = true;
    delete results[id];
    draw();
    fetch("/panel/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ printer_id: id })
    })
      .then(function (r) { return r.json(); })
      .then(function (b) {
        results[id] = b && b.ok
          ? { ok: true, text: TEST_OK, until: Date.now() + 30000 }
          : { ok: false, text: "No se pudo imprimir la prueba. " + ((b && b.message) || ""), until: Date.now() + 60000 };
      })
      .catch(function () {
        results[id] = { ok: false, text: "No se pudo pedir la prueba: el bridge no respondió.", until: Date.now() + 60000 };
      })
      .then(function () { delete testing[id]; draw(); poll(); });
  }

  $("hero-ico").innerHTML = ICONS.idle;
  document.addEventListener("visibilitychange", function () { if (!document.hidden) poll(); });
  setInterval(poll, POLL_MS);
  poll();
})();
</script>
</body>
</html>
`;
}
