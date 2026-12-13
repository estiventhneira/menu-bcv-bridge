// Status page of the bridge (0.9.10) — what the person at the bridge PC sees
// at http://127.0.0.1:7373/ instead of reading the console.
//
// Up to 0.9.9 the bridge's only face was a minimized console scrolling
// developer logs. Staff could not tell "is it printing?" from it, and every
// triage went through the app or a call. The page answers that in plain
// Spanish: is it connected, what each printer is doing, the last tickets,
// and a test print that needs neither the app nor the internet.
//
// This module is the logic, kept pure so the app's vitest can pin it
// (src/lib/printing/bridge-panel.test.ts):
//   - createTicketBoard: the last tickets this run printed, in memory;
//   - buildPanelStatus:  the JSON the page polls, wording included;
//   - isPanelClient / isPanelAction: who may see the page and press buttons.
// The HTML is panel-page.mjs; the routes are in lan-server.mjs; index.mjs
// feeds it the live state.
//
// Who may see it: only a browser on the bridge PC itself. The LAN server
// listens on every interface, so anyone on the restaurant WiFi reaches the
// port; they keep getting the one-line «red local OK» check and nothing else.

/** Tickets kept for the page. A restart empties the list. */
export const BOARD_MAX = 40;
/** Tickets the page shows. */
export const PANEL_TICKETS = 15;
/** The heartbeat asks the cloud every 30 s: two missed ones = no connection. */
export const CLOUD_SILENT_MS = 75_000;
/** A bridge that hasn't signed in after this long isn't "starting" anymore. */
export const CLOUD_STARTING_MS = 20_000;

const KIND_LABELS = {
  kitchen_ticket: "Comanda",
  kitchen_modification: "Cambio en comanda",
  customer_ticket: "Recibo",
  caja_report: "Cierre de caja",
  caja_movement: "Movimiento de caja",
  test: "Prueba",
};

/** "Comanda #482" — what a person calls the ticket. */
export function ticketLabel(kind, payload) {
  const base = KIND_LABELS[kind] ?? "Ticket";
  if (kind === "test") return base;
  const n = payload && typeof payload === "object" ? payload.order_number : null;
  return (typeof n === "string" || typeof n === "number") && String(n).trim() !== ""
    ? `${base} #${String(n).trim().slice(0, 24)}`
    : base;
}

/**
 * A print error in words the person at the PC can act on. `os` is how the
 * page names the computer («Windows» / «Esta computadora»).
 */
export function friendlyError(message, os = "Windows") {
  const m = typeof message === "string" ? message : "";
  if (/Timeout connecting/i.test(m)) return "No respondió: está apagada o fuera de la red.";
  if (/ECONNREFUSED/.test(m)) return "Rechazó la conexión: apágala y enciéndela.";
  if (/EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ENETDOWN/.test(m)) return "No se llega a ella por la red de esta PC.";
  if (/Timeout (sending|closing)/i.test(m)) return "Se conectó pero no terminó de recibir el ticket: revisa el papel y la tapa.";
  if (/ECONNRESET|EPIPE/.test(m)) return "Cortó la conexión a mitad del ticket.";
  if (/Win32 error 1801|OpenPrinter/i.test(m)) return `${os} no tiene instalada una impresora con ese nombre.`;
  if (/Win32 error 5\b/i.test(m)) return `${os} no dio permiso para usar la impresora.`;
  // CUPS (macOS / Linux) for a printer name it doesn't know.
  if (/^lp '.*(No such file or directory|does not exist|Unknown destination)/i.test(m)) {
    return `${os} no tiene instalada una impresora con ese nombre.`;
  }
  if (/timed out after/i.test(m)) return `${os} no terminó de mandar el ticket a la impresora.`;
  // Any other answer of the OS print queue: say whose it is, keep its words.
  const queue = /^(?:spooler|lp) '[^']*': ([\s\S]*)$/.exec(m);
  if (queue) return `${os} no pudo imprimir en ella (${queue[1].replace(/\s+/g, " ").trim().slice(0, 120)}).`;
  if (/Sin respuesta de la nube/i.test(m)) return "Andes Cocina no respondió.";
  const clean = m.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 160) : "No se pudo imprimir.";
}

/**
 * The last tickets of this run, newest first, plus when each printer last
 * printed or failed (kept apart so it outlives the list).
 * @param {{ now?: () => number, max?: number }} [opts]
 */
export function createTicketBoard({ now = () => Date.now(), max = BOARD_MAX } = {}) {
  /** @type {Map<string, { id: string, at: number, label: string, printer_id: string, printer_name: string, source: string, state: "printing" | "printed" | "failed", error: string | null }>} */
  const tickets = new Map(); // insertion order = oldest first
  /** @type {Map<string, { ok_at: number | null, fail_at: number | null, error: string | null }>} */
  const perPrinter = new Map();
  let printed = 0;
  let failed = 0;

  function put(job, printer, source, state, error) {
    const id = String(job.id);
    // A retry of the same ticket is one row, moved back to the top.
    tickets.delete(id);
    tickets.set(id, {
      id,
      at: now(),
      label: ticketLabel(job.kind, job.payload),
      printer_id: printer.id,
      printer_name: printer.name,
      source,
      state,
      error,
    });
    while (tickets.size > max) tickets.delete(tickets.keys().next().value);
  }

  function stat(printerId) {
    let s = perPrinter.get(printerId);
    if (!s) {
      s = { ok_at: null, fail_at: null, error: null };
      perPrinter.set(printerId, s);
    }
    return s;
  }

  // These run inside the print path (index.mjs → runJob), after the ticket
  // went out: an exception here would mark a printed ticket as failed and
  // print it again. The page is never worth a ticket, so they never throw.
  const safe = (fn) => (...args) => {
    try {
      fn(...args);
    } catch {}
  };

  return {
    /** The ticket is on its way to the printer. */
    start: safe((job, printer, source) => {
      put(job, printer, source, "printing", null);
    }),
    /** The printer took it. */
    printed: safe((job, printer, source) => {
      put(job, printer, source, "printed", null);
      printed++;
      stat(printer.id).ok_at = now();
    }),
    /** It didn't print (this attempt). */
    failed: safe((job, printer, source, message) => {
      const text = typeof message === "string" ? message : null;
      put(job, printer, source, "failed", text);
      failed++;
      const s = stat(printer.id);
      s.fail_at = now();
      s.error = text;
    }),
    /** Printers that no longer exist stop being remembered. */
    retain(printerIds) {
      for (const id of perPrinter.keys()) if (!printerIds.has(id)) perPrinter.delete(id);
    },
    snapshot() {
      return {
        tickets: [...tickets.values()].reverse(),
        printers: new Map(perPrinter),
        printed,
        failed,
      };
    },
  };
}

const PROBLEM_LEVEL = "bad";

/**
 * One printer as the page shows it.
 * @returns {{ state: string, level: "ok" | "warn" | "bad" | "idle", title: string, hint: string | null }}
 */
export function printerView(p, stat, os) {
  const net = p.net ?? null;
  if (p.held_by_other) {
    return { state: "other_bridge", level: "idle", title: "La imprime otra PC", hint: "Esta PC queda de respaldo y la toma si la otra deja de responder." };
  }
  if (net?.state === "conflict") {
    return net.pin === "on"
      ? {
          state: "conflict",
          level: "warn",
          title: "Comparte su dirección IP con otro equipo",
          hint: "El bridge sigue imprimiendo en ella. Resérvale la IP en el router para que no vuelva a pasar.",
        }
      : {
          state: "conflict",
          level: PROBLEM_LEVEL,
          title: "Otro equipo tiene su dirección IP",
          hint: "Apágala y enciéndela. Para que no se repita, resérvale la IP en el router.",
        };
  }
  if (net?.state === "refused") {
    return { state: "refused", level: PROBLEM_LEVEL, title: "No acepta la conexión", hint: "Algo responde en su dirección pero no deja imprimir. Apágala y enciéndela." };
  }
  if (net?.state === "unreachable" || p.resting) {
    return { state: "unreachable", level: PROBLEM_LEVEL, title: "No responde", hint: "Revisa que esté encendida y conectada a la red. Sus tickets esperan y salen cuando vuelva." };
  }
  if (p.os_missing) {
    return {
      state: "not_installed",
      level: PROBLEM_LEVEL,
      title: `${os} no la encuentra`,
      hint: `No hay una impresora llamada «${p.os_printer_name}» instalada en esta PC.`,
    };
  }
  const okAt = stat?.ok_at ?? null;
  const failAt = stat?.fail_at ?? null;
  if (failAt !== null && (okAt === null || failAt > okAt)) {
    return { state: "failing", level: PROBLEM_LEVEL, title: "Falló el último ticket", hint: friendlyError(stat.error, os) };
  }
  if (net?.state === "moved" && net.followed_host) {
    return {
      state: "moved",
      level: "ok",
      title: "Lista",
      hint: `Cambió de dirección y el bridge la siguió: ahora está en ${net.followed_host}. Guarda la nueva IP en Andes Cocina, en Impresoras.`,
    };
  }
  if (okAt !== null || net?.state === "ok") {
    return { state: "ok", level: "ok", title: "Lista", hint: null };
  }
  return { state: "idle", level: "idle", title: "Sin tickets todavía", hint: "No ha impreso desde que se abrió el bridge. Usa «Imprimir prueba» para comprobarla." };
}

function cloudState({ cloudReady, uptimeMs, cloudAnswerAgoMs }) {
  if (!cloudReady) return uptimeMs < CLOUD_STARTING_MS ? "starting" : "offline";
  if (cloudAnswerAgoMs !== null && cloudAnswerAgoMs > CLOUD_SILENT_MS) return "offline";
  return "online";
}

function summarize({ cloud, printers, windowHint }) {
  const bad = printers.filter((p) => p.level === PROBLEM_LEVEL);
  if (bad.length === 1) {
    return { level: "bad", title: `${bad[0].name} no está imprimiendo`, detail: `${bad[0].title}. ${bad[0].hint ?? ""}`.trim() };
  }
  if (bad.length > 1) {
    return { level: "bad", title: `${bad.length} impresoras no están imprimiendo`, detail: "Abajo dice qué le pasa a cada una." };
  }
  if (cloud === "starting") {
    return { level: "warn", title: "Conectando…", detail: "El bridge se está conectando con Andes Cocina." };
  }
  if (cloud === "offline") {
    return {
      level: "warn",
      title: "Sin conexión con Andes Cocina",
      detail: "Revisa el internet de esta PC. Mientras tanto se imprime lo que las tablets del local envían por la red local.",
    };
  }
  if (printers.length === 0) {
    return { level: "warn", title: "Sin impresoras", detail: "Este bridge aún no tiene impresoras. Agrega una WiFi o USB (bridge) en Andes Cocina, en Impresoras." };
  }
  if (printers.every((p) => p.state === "other_bridge")) {
    return { level: "ok", title: "De respaldo", detail: "Otra PC imprime estas impresoras. Esta toma su lugar si aquella deja de responder." };
  }
  return { level: "ok", title: "Todo en orden", detail: `Los tickets se imprimen solos.${windowHint}` };
}

/**
 * The JSON the page polls. Everything a person reads is decided here, so the
 * page only draws.
 *
 * @param {{
 *   version: string, label: string, platform: string,
 *   now: number, startedAt: number,
 *   cloudReady: boolean, cloudAnswerAgoMs: number | null,
 *   lan: { port: number | null, addresses: string[] },
 *   printers: Array<{
 *     id: string, name: string, transport: string,
 *     host?: string, port?: number, os_printer_name?: string,
 *     held_by_other: boolean, resting: boolean, os_missing: boolean,
 *     net: { state: string, followed_host: string | null, pin?: string } | null,
 *   }>,
 *   board: ReturnType<ReturnType<typeof createTicketBoard>["snapshot"]>,
 *   printing: number,
 *   offline?: { queued: number, failed: number, unacked: number } | null,
 *   opsQueued?: number,
 *   fiscal?: Array<{ registro: string, port: string }>,
 *   lastRestart?: { at: string, check: string } | null,
 * }} input
 */
export function buildPanelStatus(input) {
  const win = input.platform === "win32";
  const os = win ? "Windows" : "Esta computadora";
  const cloud = cloudState({
    cloudReady: input.cloudReady,
    uptimeMs: input.now - input.startedAt,
    cloudAnswerAgoMs: input.cloudAnswerAgoMs,
  });
  const printers = input.printers
    .map((p) => {
      const stat = input.board.printers.get(p.id) ?? null;
      const view = printerView(p, stat, os);
      return {
        id: p.id,
        name: p.name,
        via: p.transport === "wifi"
          ? `WiFi · ${p.host}${p.port && p.port !== 9100 ? `:${p.port}` : ""}`
          : `USB · «${p.os_printer_name}»`,
        ...view,
        last_ok_at: stat?.ok_at ? new Date(stat.ok_at).toISOString() : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true }));

  const summary = summarize({
    cloud,
    printers,
    windowHint: win ? " Deja abierta la ventana negra «Fujun Print Bridge»: es el programa que imprime." : "",
  });
  const notices = [];
  // The headline is about a printer: the lost connection still gets said.
  if (cloud === "offline" && summary.level === "bad") {
    notices.push({ level: "warn", text: "Sin conexión con Andes Cocina. Revisa el internet de esta PC." });
  }
  const off = input.offline ?? null;
  if (off && off.failed > 0) {
    notices.push({
      level: "bad",
      text: `${off.failed} ticket${off.failed === 1 ? "" : "s"} de pedidos sin internet no ${off.failed === 1 ? "salió" : "salieron"} tras varios intentos. Reimprímelo${off.failed === 1 ? "" : "s"} desde Andes Cocina, en Impresoras.`,
    });
  }
  if (off && off.queued > 0) {
    notices.push({ level: "warn", text: `${off.queued} ticket${off.queued === 1 ? "" : "s"} de pedidos sin internet esperando su impresora.` });
  }
  if (off && off.unacked > 0) {
    notices.push({ level: "idle", text: `${off.unacked} ticket${off.unacked === 1 ? "" : "s"} ya impreso${off.unacked === 1 ? "" : "s"}: se confirma${off.unacked === 1 ? "" : "n"} en Andes Cocina cuando vuelva el internet.` });
  }
  if ((input.opsQueued ?? 0) > 0) {
    const n = input.opsQueued;
    notices.push({ level: "idle", text: `${n} operaci${n === 1 ? "ón" : "ones"} de las tablets guardada${n === 1 ? "" : "s"} aquí: sube${n === 1 ? "" : "n"} sola${n === 1 ? "" : "s"} cuando vuelva el internet.` });
  }

  const restart = input.lastRestart
    ? {
        at: input.lastRestart.at,
        reason: input.lastRestart.check === "loop" ? "estaba congelado" : "Andes Cocina no le respondía",
      }
    : null;

  return {
    ok: true,
    version: input.version,
    label: input.label,
    now: new Date(input.now).toISOString(),
    started_at: new Date(input.startedAt).toISOString(),
    cloud,
    summary,
    printers,
    notices,
    printing: input.printing,
    counts: { printed: input.board.printed, failed: input.board.failed },
    tickets: input.board.tickets.slice(0, PANEL_TICKETS).map((t) => ({
      id: t.id,
      at: new Date(t.at).toISOString(),
      label: t.label,
      printer: t.printer_name,
      source: t.source,
      state: t.state,
      error: t.state === "failed" ? friendlyError(t.error, os) : null,
    })),
    details: {
      address: input.lan.port && input.lan.addresses.length
        ? input.lan.addresses.map((a) => `${a}:${input.lan.port}`)
        : [],
      fiscal: (input.fiscal ?? []).map((m) => `${m.registro} en ${m.port}`),
      restart,
      os: win ? "Windows" : input.platform === "darwin" ? "macOS" : "Linux",
    },
  };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * A browser on the bridge PC itself, asking for the bridge by a local name.
 * The Host check is what stops DNS rebinding: a foreign site whose name
 * resolves to 127.0.0.1 reaches this socket from loopback too, but the
 * browser sends that site's name as Host.
 * @param {{ socket?: { remoteAddress?: string }, headers: Record<string, string | string[] | undefined> }} req
 */
export function isPanelClient(req) {
  if (!LOOPBACK.has(req.socket?.remoteAddress ?? "")) return false;
  const host = String(req.headers.host ?? "").toLowerCase();
  return LOCAL_NAMES.has(host.replace(/:\d+$/, ""));
}

/**
 * A button pressed on the page itself. Browsers send Origin on every POST,
 * and a foreign page (or a form on it) carries its own, so this is what
 * keeps another site open on the PC from printing test tickets.
 */
export function isPanelAction(req) {
  if (!isPanelClient(req)) return false;
  const origin = req.headers.origin;
  return typeof origin === "string" && origin.toLowerCase() === `http://${String(req.headers.host).toLowerCase()}`;
}
