// A fake Elepos VMAX behind the SerialLink interface, built from the
// manuals. It knows only what they say: a real one may differ, which is why
// VMAX_MODELS keeps the driver from printing facturas until it is tried.
//
// What it models: frames without checksum or sequence, ACK / NAK / BEL, the
// raw-byte status, the state machine (a cancel only before the subtotal, a
// close only once paid), line amounts with no quantity, IVA on the
// accumulated base, the number taken on open and spent by a cancel, and the
// separate factura / NC counters. Faults per command byte: "nak" (refused),
// "swallow" (never read), "lost_reply" (ran, answer lost), and a crash
// after N frames (cable pulled; reconnect() keeps the open document).

import { ACK, BEL, ETX, NAK, STX } from "./vmax-frame.mjs";
import { CMD, assertAllowed } from "./vmax-commands.mjs";
import { STATE } from "./vmax-parse.mjs";

const FS = "\x1c";
const fixed = (s, w) => String(s).slice(0, w).padEnd(w, " ");

/** round(a / b), half up, bigints ≥ 0. */
const divRound = (a, b) => (a * 2n + b) / (b * 2n);

/**
 * @param {{ registro?: string, rif?: string, lastFactura?: number, lastNotaCredito?: number, zCounter?: number,
 *   general?: number, taxIncluded?: boolean, decimals?: number, architecture?: 2 | 4,
 *   maxTextLines?: number, quantityTimesPrice?: boolean, dayOpen?: boolean, zRequired?: boolean, acceptsReportZ?: boolean,
 *   printDelayMs?: number, latencyMs?: number }} [opts]
 *   quantityTimesPrice: reads «2 x …» in an item's text and multiplies (what
 *   the manuals say it does NOT do) — proves the 'K' check cancels
 *   maxTextLines: comment lines a document takes before it answers NAK
 */
export function createVmaxSimulator(opts = {}) {
  const state = {
    registro: (opts.registro ?? "VMX1400001").toUpperCase(),
    rif: opts.rif ?? "J000000000",
    counters: { factura: opts.lastFactura ?? 100, nc: opts.lastNotaCredito ?? 10, voided: 0, voidedNc: 0, dnf: 50, z: opts.zCounter ?? 20 },
    machine: STATE.IDLE,
    dayOpen: opts.dayOpen !== false,
    paperOut: false,
    zRequired: opts.zRequired === true,
    /** @type {null | { credit: boolean, number: number, base: number, exempt: number, items: number, due: number, text: number }} */
    doc: null,
    nfLines: 0,
  };
  const general = opts.general ?? 1600;
  const vmax4 = (opts.architecture ?? 4) === 4;
  const printDelayMs = opts.printDelayMs ?? 0;
  const latencyMs = opts.latencyMs ?? 0;

  /** Printed lines (what a person would see on paper). */
  const paper = [];
  /** Every frame executed: { cmd, data }. */
  const received = [];
  /** Frames the driver's allowlist would refuse (must stay empty). */
  const forbidden = [];
  /** @type {Array<{ cmd: number, kind: "nak" | "swallow" | "lost_reply" }>} */
  const faults = [];
  let crashAfter = null;
  let alive = true;
  let listeners = [];
  let closeListeners = [];

  const REFUSED = Symbol("nak");
  const DONE = Symbol("ack");

  function tax() {
    return state.doc ? Number(divRound(BigInt(state.doc.base) * BigInt(general), 10000n)) : 0;
  }
  const total = () => (state.doc ? state.doc.base + tax() + state.doc.exempt : 0);

  function statusBytes() {
    const m = state.machine;
    const fiscal = !!state.doc;
    const flag = (...bits) => bits.reduce((b, [bit, on]) => b | (on ? 1 << bit : 0), 1);
    return [
      flag([1, true]),
      flag([7, fiscal], [6, !!state.doc?.items], [5, m === STATE.SUBTOTAL || m === STATE.PAYMENT], [3, m === STATE.PAYMENT], [2, m === STATE.NON_FISCAL], [1, state.dayOpen]),
      flag(),
      flag([4, state.paperOut]),
      flag([4, !!state.doc?.items], [3, !!state.doc?.credit], [2, m === STATE.PAYMENT && state.doc.due > 0], [1, m === STATE.PAYMENT && state.doc.due === 0]),
      flag([7, opts.taxIncluded === true]),
      ...[...String(m)].map((c) => c.charCodeAt(0)),
      flag([1, state.zRequired]),
    ];
  }

  function execute(cmd, d) {
    const m = state.machine;
    const doc = state.doc;
    if (!vmax4 && (cmd === CMD.SERIAL || cmd >= 0xc0)) return REFUSED;
    switch (cmd) {
      case CMD.STATUS:
        return statusBytes();
      case CMD.FEATURES:
        return ["VEF", "01", "02", "ISC", "ISC-880", "48", "1028096", "3901439", "1995", "99.96%", "5376", "113", "256", "250834", "0", "0103"].join(FS);
      case CMD.SERIAL:
        return `${[state.registro, "1234567890123456", "131213QA20000015", "0000001"].join(FS)}${FS}`;
      case CMD.MECHANISM:
        return state.paperOut ? "0041" : "0000";
      case CMD.REPORT: {
        const c = state.counters;
        if (d === "0") {
          return (
            `${fixed("SENIAT", 10)}${fixed(state.rif, 15)}${general}*0800*3100*${opts.decimals ?? 2}${fixed("Bolivares", 10)}Bs ` +
            `${opts.taxIncluded ? "1" : "0"}${fixed(state.registro, 10)}291220261430`
          );
        }
        if (d === "1") return `${c.z}*2912202609000*0*0*0*`;
        if (d === "3") return [c.factura, c.voided, c.nc, c.voidedNc].join("*");
        return REFUSED;
      }
      case CMD.INFO:
        if (!doc || ![STATE.SALE, STATE.REFUND, STATE.SUBTOTAL, STATE.PAYMENT].includes(m)) return REFUSED;
        return [doc.number, doc.items, doc.exempt, doc.base, 0, 0, m].join("*");
      case CMD.OPEN: {
        if (m !== STATE.IDLE || state.paperOut || state.zRequired) return REFUSED;
        const [head, name = "", rif = "", date = "", number = "", serial = ""] = d.split(FS);
        const credit = head === "&2";
        if (credit && !(name && rif && /^\d{8}$/.test(date) && /^\d{1,8}$/.test(number) && serial)) return REFUSED;
        const n = credit ? ++state.counters.nc : ++state.counters.factura;
        state.dayOpen = true;
        state.doc = { credit, number: n, base: 0, exempt: 0, items: 0, due: 0, text: 0 };
        state.machine = credit ? STATE.REFUND_START : STATE.SALE_START;
        paper.push(`${credit ? "NOTA DE CREDITO" : "FACTURA"} ${n}`);
        if (name) paper.push(`${name} ${rif}`.trim());
        if (credit) paper.push(`Factura ${number} ${date} ${serial}`);
        return `${n}*${credit ? state.counters.voidedNc : state.counters.voided}`;
      }
      case CMD.ITEM:
      case CMD.REFUND: {
        const states = cmd === CMD.REFUND ? [STATE.REFUND_START, STATE.REFUND] : [STATE.SALE_START, STATE.SALE];
        if (!states.includes(m)) return REFUSED;
        const desc = d.slice(1, 21).trim();
        let cents = Number(d.slice(21, 31));
        if (cents <= 0) return REFUSED;
        const qty = opts.quantityTimesPrice ? /^([\d,]+) x /.exec(desc) : null;
        if (qty) cents = Math.round(cents * Number(qty[1].replace(",", ".")));
        if (d[31] === "0") doc.exempt += cents;
        else doc.base += cents;
        doc.items++;
        state.machine = cmd === CMD.REFUND ? STATE.REFUND : STATE.SALE;
        paper.push(`${desc} ${cents}${d[31] === "0" ? " (E)" : ""}`);
        return `${doc.items}${FS}${doc.base + doc.exempt}`;
      }
      case CMD.SUBTOTAL:
        if (m !== STATE.SALE && m !== STATE.REFUND) return REFUSED;
        state.machine = STATE.SUBTOTAL;
        doc.due = total();
        paper.push(`SUBTOTAL ${doc.base + doc.exempt}`);
        return [total(), doc.exempt, doc.base, tax(), 0, 0, 0, 0, doc.items].join(FS);
      case CMD.PAY: {
        if (m !== STATE.SUBTOTAL && !(m === STATE.PAYMENT && doc.due > 0)) return REFUSED;
        const cents = Number(d.slice(21));
        const change = Math.max(0, cents - doc.due);
        doc.due = Math.max(0, doc.due - cents);
        state.machine = STATE.PAYMENT;
        paper.push(`${d.slice(1, 21).trim()} ${cents}`);
        return `${doc.due}${FS}${change}`;
      }
      case CMD.TEXT:
        if (m === STATE.NON_FISCAL) {
          state.nfLines++;
          paper.push(d);
          return DONE;
        }
        if (!doc || m === STATE.SUBTOTAL || doc.text >= (opts.maxTextLines ?? Infinity)) return REFUSED;
        doc.text++;
        paper.push(d);
        return DONE;
      case CMD.CLOSE: {
        if (m !== STATE.PAYMENT || doc.due > 0) return REFUSED;
        const answer = `${doc.number}${FS}${total()}`;
        paper.push(`TOTAL ${total()}`, `MH ${state.registro}`);
        state.doc = null;
        state.machine = STATE.IDLE;
        return answer;
      }
      case CMD.CANCEL:
        if (![STATE.SALE_START, STATE.SALE, STATE.REFUND_START, STATE.REFUND].includes(m)) return REFUSED;
        if (doc.credit) state.counters.voidedNc = doc.number;
        else state.counters.voided = doc.number;
        paper.push("DOCUMENTO ANULADO");
        state.doc = null;
        state.machine = STATE.IDLE;
        return DONE;
      case CMD.NF_OPEN:
        if (m !== STATE.IDLE || state.paperOut) return REFUSED;
        state.machine = STATE.NON_FISCAL;
        state.nfLines = 0;
        paper.push("DOCUMENTO NO FISCAL");
        return DONE;
      case CMD.NF_CLOSE:
        if (m !== STATE.NON_FISCAL || state.nfLines === 0) return REFUSED;
        state.machine = STATE.IDLE;
        return String(++state.counters.dnf);
      case CMD.REPORT_X:
        if (m !== STATE.IDLE || !state.dayOpen) return REFUSED;
        paper.push("REPORTE X");
        return DONE;
      case CMD.REPORT_Z:
        if (m !== STATE.IDLE || !state.dayOpen || state.paperOut) return REFUSED;
        state.counters.z++;
        state.dayOpen = false;
        state.zRequired = false;
        paper.push(`REPORTE Z ${state.counters.z}`);
        return String(state.counters.z).padStart(4, "0");
      default:
        return REFUSED;
    }
  }

  const PRINTING = new Set([CMD.OPEN, CMD.SUBTOTAL, CMD.CLOSE, CMD.CANCEL, CMD.NF_CLOSE, CMD.REPORT_X, CMD.REPORT_Z]);

  function emit(bytes) {
    const deliver = () => {
      if (!alive) return;
      for (const cb of listeners) cb(Uint8Array.from(bytes));
    };
    if (latencyMs > 0) setTimeout(deliver, latencyMs);
    else queueMicrotask(deliver);
  }

  function handle(bytes) {
    if (crashAfter !== null) {
      if (crashAfter <= 0) {
        alive = false;
        return;
      }
      crashAfter--;
    }
    const cmd = bytes[0];
    const data = String.fromCharCode(...bytes.slice(1));
    const i = faults.findIndex((x) => x.cmd === cmd);
    const fault = i >= 0 ? faults.splice(i, 1)[0].kind : null;
    if (fault === "swallow") return;
    try {
      assertAllowed(cmd, data, { reportZ: opts.acceptsReportZ === true });
    } catch {
      forbidden.push({ cmd, data });
    }
    received.push({ cmd, data });
    const result = fault === "nak" ? REFUSED : execute(cmd, data);
    if (fault === "lost_reply") return;
    const answer =
      result === REFUSED
        ? [NAK]
        : result === DONE
          ? [ACK]
          : [STX, ...(typeof result === "string" ? [...result].map((c) => c.charCodeAt(0)) : result), ETX, ACK];
    if (PRINTING.has(cmd) && printDelayMs > 0) {
      const busy = setInterval(() => emit([BEL]), Math.max(5, Math.floor(printDelayMs / 3)));
      setTimeout(() => {
        clearInterval(busy);
        emit(answer);
      }, printDelayMs);
      return;
    }
    emit(answer);
  }

  /** @type {number[] | null} */
  let frame = null;
  function makeLink() {
    return {
      write(bytes) {
        if (!alive) return;
        for (const b of bytes) {
          if (b === STX) frame = [];
          else if (b === ETX && frame) {
            const f = frame;
            frame = null;
            if (f.length > 0) handle(f);
          } else frame?.push(b);
        }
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
      frame = null;
      alive = true;
      if (crashAfter !== null && crashAfter <= 0) crashAfter = null;
      listeners = [];
      closeListeners = [];
      link = makeLink();
      return link;
    },
  };
}
