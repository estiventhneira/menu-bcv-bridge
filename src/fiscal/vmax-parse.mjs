// VMAX fiscal protocol — what the answers mean. Pure.

import { normalizeRif } from "./hka-parse.mjs";

export { normalizeRif };

const text = (bytes) => String.fromCharCode(...bytes);

/** Fields of an answer: FS (0x1C) between them, or '*' in the counters, the
 *  open and the document's figures. */
export function splitFields(bytes) {
  const s = text(bytes);
  const out = s.split(/[\x1c*]/).map((f) => f.trim());
  // «…<28>0000001<28><3>»: a separator at the end adds no field.
  while (out.length > 1 && out[out.length - 1] === "") out.pop();
  return out;
}

/** Digits only → integer; null otherwise. */
export function int(field) {
  const s = String(field ?? "").trim();
  if (!/^\d{1,15}$/.test(s)) return null;
  return Number(s);
}

function need(value, what) {
  if (value === null) throw new Error(`${what} ilegible`);
  return value;
}

// ── status ('_') ────────────────────────────────────────────────────────

/** Machine states (manual, tabla 2). */
export const STATE = Object.freeze({
  IDLE: 0,
  SALE_START: 1,
  SALE: 2,
  SUBTOTAL: 3,
  PAYMENT: 4,
  SALE_END: 5,
  NON_FISCAL: 6,
  PROGRAMMING: 7,
  ERROR: 8,
  REFUND_START: 9,
  REFUND: 10,
});

/** An open document that can still be cancelled: before its subtotal. */
const CANCELLABLE = new Set([STATE.SALE_START, STATE.SALE, STATE.REFUND_START, STATE.REFUND]);
const FISCAL_OPEN = new Set([...CANCELLABLE, STATE.SUBTOTAL, STATE.PAYMENT, STATE.SALE_END]);

/**
 * @typedef {{
 *   state: number, ready: boolean, docOpen: "none" | "fiscal" | "nonfiscal", cancellable: boolean,
 *   paid: boolean, dayOpen: boolean, taxIncluded: boolean, zRequired: boolean, critical: boolean,
 *   offline: boolean, error: string | null, message: string | null, raw: number[],
 * }} VmaxStatus
 */

/**
 * Six flag bytes (bit 0 always on), the state in one or two digits, and the
 * validation byte. Anything else isn't a VMAX's status and throws: this is
 * also how a VMAX is told apart from whatever else answers on a port.
 *
 * The manual describes bits 5 of the print byte and 3–6 of the validation
 * byte differently in its chapter and its appendix; both call every one of
 * them a memory fault, and so does this.
 * @param {Uint8Array} bytes
 * @returns {VmaxStatus}
 */
export function parseStatus(bytes) {
  const raw = [...bytes];
  const bad = () => new Error(`vmax: status ilegible (${raw.map((b) => b.toString(16).padStart(2, "0")).join(" ")})`);
  if (raw.length !== 8 && raw.length !== 9) throw bad();
  const flags = [...raw.slice(0, 6), raw[raw.length - 1]];
  const digits = text(raw.slice(6, -1));
  if (flags.some((b) => (b & 1) === 0) || !/^(?:\d|10)$/.test(digits)) throw bad();
  const [init, sale, , print, internal, init2, valid] = flags;
  const state = Number(digits);
  const on = (byte, ...bits) => bits.some((b) => (byte & (1 << b)) !== 0);

  const docOpen = FISCAL_OPEN.has(state) || on(sale, 7) ? "fiscal" : state === STATE.NON_FISCAL || on(sale, 2) ? "nonfiscal" : "none";
  const memoryFull = on(print, 6, 3) || on(valid, 5);
  const memoryFault = on(print, 7, 5) || on(valid, 6, 4, 3);
  const clock = on(init, 4, 3);
  const zRequired = on(valid, 1);
  const offline = on(print, 4, 2);
  const critical = memoryFull || memoryFault || clock || state === STATE.ERROR;

  let error = null;
  let message = null;
  if (memoryFull) {
    error = "machine_error";
    message = "Una memoria de la máquina fiscal está llena. Llama al servicio técnico.";
  } else if (memoryFault) {
    error = "machine_error";
    message = "La máquina fiscal reporta una falla en su memoria fiscal o de auditoría. Llama al servicio técnico.";
  } else if (clock) {
    error = "machine_error";
    message = "La fecha u hora de la máquina fiscal no es válida. Llama al servicio técnico.";
  } else if (offline) {
    error = "printer_error";
    message = "La impresora de la máquina fiscal está fuera de línea: revisa el papel y que la tapa esté cerrada.";
  } else if (state === STATE.ERROR) {
    error = "machine_error";
    message = "La máquina fiscal está en estado de error. Apágala, enciéndela y, si sigue igual, llama al servicio técnico.";
  } else if (zRequired) {
    error = "z_required";
    message = "La máquina fiscal pide un Reporte Z antes de facturar.";
  } else if (state === STATE.PROGRAMMING || on(init, 6)) {
    error = "not_ready";
    message = "La máquina fiscal está en modo de programación.";
  }

  return {
    state,
    ready: state === STATE.IDLE && docOpen === "none" && error === null,
    docOpen,
    cancellable: CANCELLABLE.has(state),
    paid: on(internal, 1),
    dayOpen: on(sale, 1),
    taxIncluded: on(init2, 7),
    zRequired,
    critical,
    offline,
    error,
    message,
    raw,
  };
}

// ── identity ────────────────────────────────────────────────────────────

/** '"' — [registro, printer's serial, fiscal kit's serial, audit memory's]. */
export function parseSerial(bytes) {
  const registro = (splitFields(bytes)[0] ?? "").toUpperCase();
  if (!/^[A-Z0-9]{3,16}$/.test(registro)) throw new Error(`registro ilegible (${registro || "vacío"})`);
  return { registro };
}

/** '!' — country, firmware, and the printer inside. */
export function parseFeatures(bytes) {
  const f = splitFields(bytes);
  return {
    firmware: [f[1], f[2]].filter(Boolean).join(".") || null,
    printer: [...new Set([f[3], f[4]].filter(Boolean))].join(" ") || null,
  };
}

/**
 * 'Y0' — the machine's setup, in fixed widths except the rates:
 *
 *   organismo(10) RIF(15) tasa1*tasa2*tasa3* decimales(1) moneda(10)
 *   abreviatura(3) método(1) registro(10) ddmmaaaa hhmm
 *
 * Read from both ends, so what the currency's name holds doesn't matter.
 * Tasa 1 is the general one (tabla «Tipos de tasas»: G, R, A). The tax
 * method is '0' when prices exclude IVA and '1' when they include it.
 */
export function parseInfo(bytes) {
  const s = text(bytes);
  const m = /^(.{10})(.{15})(\d{1,4})\*(\d{1,4})\*(\d{1,4})\*(\d)(.{10})(.{3})([01])(.{10})(\d{8})(\d{4})$/s.exec(s);
  if (!m) throw new Error("datos de la máquina ilegibles");
  return {
    // Unset, the machine sends filler ('?') instead of a RIF.
    rif: m[2].replace(/[^A-Za-z0-9-]/g, ""),
    rates: { general: Number(m[3]), reduced: Number(m[4]), increased: Number(m[5]) },
    decimals: Number(m[6]),
    taxIncluded: m[9] === "1",
    registro: m[10].trim().toUpperCase(),
    date: `${m[11].slice(0, 2)}/${m[11].slice(2, 4)}/${m[11].slice(4)}`,
    time: `${m[12].slice(0, 2)}:${m[12].slice(2)}`,
  };
}

/**
 * 'Y3' — [last factura, last voided factura, last NC, last voided NC].
 * Opening a document takes its number and cancelling keeps it spent («se
 * quedan incrementados»). Whether the first counter shows a voided one isn't
 * said, so the highest of each pair is the last number used.
 */
export function parseCounters(bytes) {
  const f = splitFields(bytes).map(int);
  const factura = need(f[0] ?? null, "contador de facturas");
  const credit = need(f[2] ?? null, "contador de notas de crédito");
  return { factura: Math.max(factura, f[1] ?? 0), nota_credito: Math.max(credit, f[3] ?? 0) };
}

/** 'Y1' — only its first field, the last Reporte Z's number. */
export function parseLastZ(bytes) {
  return int(splitFields(bytes)[0]);
}

// ── the document ────────────────────────────────────────────────────────

/** 'L&…' — «41*32»: the number just opened, the last voided one. */
export function parseOpenNumber(bytes) {
  return int(splitFields(bytes)[0]);
}

/** 0xC2 / 0xC3 — [items so far, subtotal]. */
export function parseItemCount(bytes) {
  return int(splitFields(bytes)[0]);
}

/**
 * 'K' — the open document: [number, items, net exento, net tasa 1, 2, 3,
 * state]. The only figures available while it can still be cancelled.
 */
export function parseDocInfo(bytes) {
  const f = splitFields(bytes).map(int);
  return {
    number: need(f[0] ?? null, "número del documento"),
    items: need(f[1] ?? null, "cantidad de ítems"),
    exemptCents: need(f[2] ?? null, "monto exento"),
    baseCents: need(f[3] ?? null, "base imponible"),
    otherCents: need(f[4] ?? null, "base reducida") + need(f[5] ?? null, "base adicional"),
    raw: splitFields(bytes),
  };
}

/** 0xC4 — [total, exento, venta 1, IVA 1, venta 2, IVA 2, venta 3, IVA 3, items]. */
export function parseSubtotal(bytes) {
  const f = splitFields(bytes).map(int);
  return {
    totalCents: need(f[0] ?? null, "total"),
    exemptCents: need(f[1] ?? null, "monto exento"),
    baseCents: need(f[2] ?? null, "base imponible"),
    taxCents: need(f[3] ?? null, "IVA"),
  };
}

/** 0xD0 — [number, total]. */
export function parseCloseNumber(bytes) {
  return int(splitFields(bytes)[0]);
}
