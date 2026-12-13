// A fake NetSoft RIGAZSA (PNP protocol) behind the SerialLink interface.
//
// Real machines are legal records, so every flow runs here first: the unit
// tests drive it directly, FUJUN_FISCAL_SIMULATOR=pnp:<RIF>[:<registro>]
// exposes it as the bridge's "SIMULADOR" port, and the app's direct
// connection offers it in development («Usar simulador RIGAZSA»).
//
// What it models (RIGAZSA manual v1.1): frames with SEQ + BCC, the 0x12
// busy byte while printing, a repeated SEQ answered with the previous reply
// and NOT executed again, status words on every reply, ERROR replies, the
// factura / nota de crédito state machine (0x40 → 0x41/0x42 → 0x43 → 0x45
// 'A' → 0x41 → 0x45 'E', or 0x44 'C' before the close), item amounts net of
// IVA with IVA on the accumulated base, separate factura / NC / DNF counters
// (an open takes the number; a cancel burns it), Z required, paper out,
// Reporte X/Z. Faults per command byte: "error", "swallow" (never read),
// "lost_reply" (ran, answer lost), and a crash after N frames (cable
// pulled; reconnect() keeps the open document).
//
// dialect "pnp" (PNP's own machines, manual v5.4): no 0x17 / 0x4D / 0x44,
// rates on 0x38 'W', close 'T' answering [.., facturas since Z, number,
// NC counter, IGTF], the PNP 0x43 layout, at most 3 consecutive 0x41, a
// plain 0x4A; powerCycle() cancels a document not yet closed («DOCUMENTO
// CANCELADO», its number spent) and completes one past the close.

import { BUSY, ETX, FS, STX, bcc, createPnpReader } from "./pnp-frame.mjs";
import { assertAllowed } from "./pnp-commands.mjs";

const pad = (n, w) => String(Math.max(0, Math.trunc(n))).padStart(w, "0").slice(-w);
const hex4 = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, "0");

/** round(a / b) half up, non-negative bigints. */
function divRound(a, b) {
  return (a * 2n + b) / (b * 2n);
}

/**
 * @param {{ registro?: string, rif?: string, firmware?: string | null,
 *   rates?: { reduced: number, general: number, increased: number },
 *   lastFactura?: number, lastNotaCredito?: number, lastNoFiscal?: number, zCounter?: number,
 *   printDelayMs?: number, latencyMs?: number, zRequired?: boolean,
 *   amountFormat?: "cents" | "decimal", statusOnReads?: boolean,
 *   dialect?: "rigazsa" | "pnp", acceptsReportZ?: boolean, taxSemantics?: "excluded" | "included",
 *   itemFieldCount?: 5 | 8, statusRates?: boolean }} [opts]
 *   itemFieldCount: the only 0x42 form it takes (default: both)
 *   statusRates false: a "pnp" machine whose firmware has no 0x38 'W'
 *   taxSemantics "included": the machine reads item amounts as IVA-inclusive
 *   (what the manuals say it does NOT do) — proves the 0x43 check cancels
 *   dialect "pnp": no 0x17 / 0x4D (a PNP-brand machine)
 *   amountFormat: how 0x43 writes amounts ("123456" or "1234.56")
 *   statusOnReads false: 0x80 / 0x17 / 0x4D answer without the status words
 */
export function createPnpSimulator(opts = {}) {
  const state = {
    registro: (opts.registro ?? "NSA0000001").toUpperCase(),
    rif: opts.rif ?? "J000000000",
    firmware: opts.firmware === undefined ? "RIG-1.1" : opts.firmware,
    rates: opts.rates ?? { reduced: 800, general: 1600, increased: 3100 },
    counters: {
      factura: opts.lastFactura ?? 100,
      nc: opts.lastNotaCredito ?? 10,
      dnf: opts.lastNoFiscal ?? 50,
      z: opts.zCounter ?? 20,
    },
    zRequired: opts.zRequired === true,
    paperOut: false,
    /** @type {null | { kind: "factura" | "nota_credito", base: number, exempt: number, items: number, partial: boolean, header: string[] }} */
    doc: null,
    nfOpen: false,
    lastSeq: -1,
    /** @type {Uint8Array | null} */
    lastReply: null,
    busyUntil: 0,
    /** Consecutive 0x41 lines in the open document. */
    textRun: 0,
  };
  const dialect = opts.dialect ?? "rigazsa";
  const amountFormat = opts.amountFormat ?? "cents";
  const statusOnReads = opts.statusOnReads !== false;
  const printDelayMs = opts.printDelayMs ?? 0;
  const latencyMs = opts.latencyMs ?? 0;

  /** Printed lines (what a person would see on paper). */
  const paper = [];
  /** Every frame executed: { cmd, fields }. */
  const received = [];
  /** Frames the driver's allowlist would refuse (must stay empty). */
  const forbidden = [];
  /** @type {Array<{ cmd: number, kind: "error" | "swallow" | "lost_reply" }>} */
  const faults = [];
  let crashAfter = null;
  let alive = true;
  let listeners = [];
  let closeListeners = [];

  const amount = (cents) =>
    amountFormat === "decimal" ? `${Math.trunc(cents / 100)}.${pad(Math.abs(cents) % 100, 2)}` : String(Math.trunc(cents));

  function fiscalWord() {
    // A fiscalized PNP-brand machine sets bits 9 and 10 («No utilizado» in
    // its manual) on every reply: Quipao's answered 0600 idle (2026-12-04).
    // On the RIGAZSA those two bits are faults.
    let w = dialect === "pnp" ? 0x0600 : 0;
    if (state.zRequired) w |= 1 << 11;
    if (state.doc) w |= 1 << 12;
    if (state.nfOpen) w |= 1 << 13;
    return w;
  }
  function printerWord() {
    return state.paperOut ? 1 << 14 : 0;
  }
  function statusCode() {
    if (state.zRequired) return "04";
    if (state.doc) return "01";
    if (state.nfOpen) return "02";
    return "00";
  }

  function frame(seq, cmd, fields) {
    const body = [STX, seq, cmd];
    for (const f of fields) {
      body.push(FS);
      for (const ch of String(f)) body.push(ch.charCodeAt(0) & 0xff);
    }
    body.push(ETX);
    for (const ch of bcc(body)) body.push(ch.charCodeAt(0));
    return Uint8Array.from(body);
  }

  const words = () => [hex4(printerWord()), hex4(fiscalWord())];
  const ok = (...data) => ({ fields: [...words(), ...data] });
  const okRead = (...data) => ({ fields: statusOnReads ? [...words(), ...data] : data });
  const err = (n) => ({ fields: [...words(), String(n), `ERROR${n}`] });

  function totals() {
    const d = state.doc;
    if (!d) return { base: 0, tax: 0, exempt: 0, total: 0 };
    if (opts.taxSemantics === "included") {
      const base = Number(divRound(BigInt(d.base) * 10000n, 10000n + BigInt(state.rates.general)));
      return { base, tax: d.base - base, exempt: d.exempt, total: d.base + d.exempt };
    }
    const tax = Number(divRound(BigInt(d.base) * BigInt(state.rates.general), 10000n));
    return { base: d.base, tax, exempt: d.exempt, total: d.base + tax + d.exempt };
  }

  function execute(cmd, f) {
    const docOpen = !!state.doc;
    switch (cmd) {
      case 0x38: {
        const common = [String(state.lastSeq), statusCode(), "00", "261203", "120000"];
        if (f[0] === "N") {
          return ok(...common, "1", "1", pad(state.counters.factura, 8), pad(state.counters.dnf, 8), pad(state.counters.z, 4));
        }
        if (f[0] === "T") return ok(...common, pad(state.counters.nc, 8));
        if (f[0] === "W" && dialect === "pnp") {
          if (opts.statusRates === false) return err(191);
          return ok(...common, pad(state.rates.general, 4), pad(state.rates.reduced, 4), pad(state.rates.increased, 4));
        }
        return ok(...common, "0");
      }
      case 0x80:
        return okRead(state.registro, state.rif);
      case 0x17:
        if (dialect !== "rigazsa" || !state.firmware) return err(33);
        return okRead(state.firmware, "210224");
      case 0x4d:
        if (dialect !== "rigazsa") return err(33);
        return okRead(
          "38",
          "N",
          "S",
          pad(state.counters.z, 4),
          "RedCaja",
          "https://seniat.example",
          "3600",
          pad(state.rates.reduced, 4),
          pad(state.rates.general, 4),
          pad(state.rates.increased, 4),
          "ERGA",
          "Bs",
        );
      case 0x40: {
        if (state.zRequired || docOpen || state.nfOpen) return err(33);
        if (state.paperOut) return err(33);
        const credit = f[6] === "D";
        if (credit && (!f[0] || f[0] === "\x7f" || !f[2] || !f[3] || !/^\d{6}$/.test(f[4] ?? "") || !/^\d{4}$/.test(f[5] ?? ""))) {
          return err(credit ? 3 : 1);
        }
        if (credit) state.counters.nc++;
        else state.counters.factura++;
        state.doc = { kind: credit ? "nota_credito" : "factura", base: 0, exempt: 0, items: 0, partial: false, header: f.slice(0, 2) };
        state.textRun = 0;
        paper.push(credit ? `NOTA DE CREDITO ${state.counters.nc}` : `FACTURA ${state.counters.factura}`);
        return ok();
      }
      case 0x41:
        if (!docOpen) return err(33);
        if (f[0].length > (dialect === "pnp" ? 40 : state.doc.partial ? 48 : 19)) return err(1);
        if (dialect === "pnp" && state.textRun >= 3) return err(111);
        state.textRun++;
        paper.push(f[0]);
        return ok();
      case 0x42: {
        if (!docOpen || state.doc.partial) return err(33);
        if (f[0].length > 19 || !/^\d+$/.test(f[1] ?? "") || !/^\d+$/.test(f[2] ?? "")) return err(1);
        if (opts.itemFieldCount && f.length !== opts.itemFieldCount) return err(1);
        const rate = f[3];
        const exempt = rate === "E" && dialect !== "pnp";
        if (!exempt && Number(rate) !== state.rates.general) return err(dialect === "pnp" ? 121 : 4);
        state.textRun = 0;
        const line = Number(divRound(BigInt(f[2]) * BigInt(f[1]), 1000n));
        if (exempt) state.doc.exempt += line;
        else state.doc.base += line;
        state.doc.items++;
        paper.push(`${f[0]} x${Number(f[1]) / 1000} ${line}${exempt ? " (E)" : ""}`);
        return ok(String(state.doc.items));
      }
      case 0x43: {
        if (!docOpen) return err(33);
        const t = totals();
        const z = amount(0);
        if (dialect === "pnp") {
          // [—, —, exento, base A, tasa A, IVA A, base B, tasa B, IVA B, base C, tasa C, IVA C, percibido, valor base, total]
          // — PNP's own simulator (the manual's table drops base C).
          return ok(z, z, amount(t.exempt), amount(t.base), pad(state.rates.general, 4), amount(t.tax), z, "0800", z, z, "3100", z, z, amount(t.base + t.exempt), amount(t.total));
        }
        return ok(amount(t.exempt), z, z, "0800", z, amount(t.base), pad(state.rates.general, 4), amount(t.tax), z, "3100", z, z, z, z, z, z, z, z, z, z, z, z);
      }
      case 0x44:
        if (dialect === "pnp") return err(191); // not in the PNP manual
        if (!docOpen || state.doc.partial) return err(33);
        paper.push(state.doc.kind === "nota_credito" ? "NOTA DE CREDITO ANULADA" : "FACTURA ANULADA");
        state.doc = null;
        return ok("", "", "");
      case 0x45: {
        if (!docOpen) return err(33);
        if (state.doc.items === 0) return err(33);
        state.textRun = 0;
        if (f[0] === "A") {
          state.doc.partial = true;
          paper.push(`TOTAL ${totals().total}`);
          return ok();
        }
        if (f[0] !== (dialect === "pnp" ? "T" : "E")) return err(1);
        if (!state.doc.partial) paper.push(`TOTAL ${totals().total}`);
        const number = state.doc.kind === "nota_credito" ? state.counters.nc : state.counters.factura;
        paper.push("MH");
        state.doc = null;
        if (dialect === "pnp") return ok("1", pad(state.counters.factura, 8), pad(state.counters.nc, 8), "0");
        return ok(pad(number, 8));
      }
      case 0x48:
        if (docOpen || state.nfOpen) return err(33);
        state.counters.dnf++;
        state.nfOpen = true;
        paper.push("DOCUMENTO NO FISCAL");
        return ok();
      case 0x49:
        if (!state.nfOpen) return err(33);
        paper.push(f[0]);
        return ok();
      case 0x4a:
        if (!state.nfOpen) return err(33);
        // The real RIGAZSA refuses the close without its 'E' (ERROR 01).
        if (f[0] !== "E" && dialect !== "pnp") return err(1);
        state.nfOpen = false;
        return ok();
      case 0x39:
        if (docOpen || state.nfOpen) return err(33);
        if (f[0] === "Z") {
          state.counters.z++;
          state.zRequired = false;
          paper.push(`REPORTE Z ${state.counters.z}`);
        } else if (f[0] === "X") {
          paper.push("REPORTE X");
        } else return err(1);
        return ok("261203", "120000");
      default:
        return err(33);
    }
  }

  const PRINTING = new Set([0x40, 0x44, 0x45, 0x48, 0x49, 0x4a, 0x39]);

  function emit(bytes) {
    const out = bytes;
    const deliver = () => {
      if (!alive) return;
      for (const cb of listeners) cb(out);
    };
    if (latencyMs > 0) setTimeout(deliver, latencyMs);
    else queueMicrotask(deliver);
  }

  function handle(ev) {
    if (!alive || ev.type !== "frame" || !ev.bccOk) return;
    if (crashAfter !== null) {
      if (crashAfter <= 0) {
        alive = false;
        return;
      }
      crashAfter--;
    }
    // A repeated sequence number: the previous answer, nothing runs again.
    if (ev.seq === state.lastSeq && state.lastReply) {
      emit(state.lastReply);
      return;
    }
    const fault = faults.findIndex((x) => x.cmd === ev.cmd);
    const f = fault >= 0 ? faults.splice(fault, 1)[0] : null;
    if (f?.kind === "swallow") return;
    try {
      assertAllowed(ev.cmd, ev.fields, { reportZ: opts.acceptsReportZ === true });
    } catch {
      forbidden.push({ cmd: ev.cmd, fields: ev.fields });
    }
    received.push({ cmd: ev.cmd, fields: ev.fields });
    const result = f?.kind === "error" ? err(33) : execute(ev.cmd, ev.fields);
    const reply = frame(ev.seq, ev.cmd, result.fields);
    state.lastSeq = ev.seq;
    state.lastReply = reply;
    if (f?.kind === "lost_reply") return;
    if (PRINTING.has(ev.cmd) && printDelayMs > 0) {
      state.busyUntil = Date.now() + printDelayMs;
      const busy = setInterval(() => emit(Uint8Array.of(BUSY)), Math.max(5, Math.floor(printDelayMs / 3)));
      setTimeout(() => {
        clearInterval(busy);
        emit(reply);
      }, printDelayMs);
      return;
    }
    emit(reply);
  }

  const reader = createPnpReader(handle);

  function makeLink() {
    return {
      write(bytes) {
        if (!alive) return;
        reader.push(bytes);
      },
      onData(cb) {
        listeners.push(cb);
      },
      onClose(cb) {
        closeListeners.push(cb);
      },
      async close() {
        listeners = [];
        closeListeners = [];
      },
    };
  }

  let link = makeLink();

  return {
    get link() {
      return link;
    },
    state,
    paper,
    received,
    forbidden,
    /** One-shot fault on the next frame with command byte `cmd`. */
    fault(cmd, kind) {
      faults.push({ cmd, kind });
    },
    /** Stop answering anything after `n` more frames (cable pulled). */
    crashAfter(n) {
      crashAfter = n;
    },
    /** Plug the cable back in: a fresh link, the same machine. */
    reconnect() {
      reader.reset();
      alive = true;
      if (crashAfter !== null && crashAfter <= 0) crashAfter = null;
      listeners = [];
      closeListeners = [];
      link = makeLink();
      return link;
    },
    reloadPaper() {
      state.paperOut = false;
    },
    /** Turn it off and on (PNP manual): a document not yet closed is
     *  cancelled, its number spent; one past the close is completed. */
    powerCycle() {
      if (state.doc) {
        if (state.doc.partial) paper.push("MH");
        else paper.push("** INTERRUPCION ELECTRICA **", "DOCUMENTO CANCELADO");
        state.doc = null;
      }
      state.nfOpen = false;
      state.textRun = 0;
    },
    totals,
  };
}
