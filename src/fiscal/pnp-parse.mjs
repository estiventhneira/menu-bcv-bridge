// PNP fiscal protocol — reading the replies.
//
// Every reply starts with two status words, 4 hex digits each: the
// printer's and the fiscal controller's (the RIGAZSA manual leaves them out
// of the tables of the commands that return data, its DLL manual says they
// are there: "OK,0000,0000"). A failed command answers
//   [printer, fiscal, <error number>, "ERROR<n>"].
// So data fields start at index 2 — but the reads whose tables show no
// status words are parsed by shape too, in case a firmware really omits
// them (withoutStatus).
//
// Amounts in replies: the manual says integers whose last two digits are
// the decimals; a value with a decimal point is read as written. Both are
// accepted (amountCents).

import { normalizeRif } from "./hka-parse.mjs";

export { normalizeRif };

const HEX4 = /^[0-9A-Fa-f]{4}$/;

/** "0004" → 4; null when not 4 hex digits. */
export function word(text) {
  return typeof text === "string" && HEX4.test(text.trim()) ? parseInt(text.trim(), 16) : null;
}

/** Status words of a reply (null when it has none). */
export function statusWords(fields) {
  const p = word(fields?.[0]);
  const f = word(fields?.[1]);
  return p === null || f === null ? null : { printer: p, fiscal: f };
}

/** The error of a negative reply, or null. */
export function replyError(fields) {
  if (!Array.isArray(fields)) return null;
  const idx = fields.findIndex((f) => /^\s*ERROR/i.test(f));
  if (idx < 0) return null;
  const num = /ERROR\s*(\d+)/i.exec(fields[idx])?.[1] ?? fields[idx - 1]?.trim() ?? "";
  const code = Number.parseInt(num, 10);
  return { code: Number.isFinite(code) ? code : null, text: fields[idx].trim() };
}

/** Data fields of a read whose manual table shows no status words. */
export function withoutStatus(fields, minDataFields = 1) {
  const f = Array.isArray(fields) ? fields : [];
  return statusWords(f) && f.length >= 2 + minDataFields ? f.slice(2) : f;
}

/** "00001234" → 1234; null when not a number. */
export function int(text) {
  const t = String(text ?? "").trim();
  return /^-?\d+$/.test(t) ? Number.parseInt(t, 10) : null;
}

/**
 * An amount in cents. "123456" → 123456 (last two digits are decimals);
 * "1234.56" / "1234,56" → 123456. null when unreadable.
 */
export function amountCents(text) {
  const t = String(text ?? "").trim();
  if (/^-?\d+$/.test(t)) return Number.parseInt(t, 10);
  const m = /^(-?)(\d+)[.,](\d{1,2})$/.exec(t);
  if (!m) return null;
  const cents = Number.parseInt(m[2], 10) * 100 + Number.parseInt(m[3].padEnd(2, "0"), 10);
  return m[1] ? -cents : cents;
}

/** "1600" → 1600 basis points (16,00 %); "16.00" → 1600. */
export function rateBp(text) {
  const t = String(text ?? "").trim();
  if (/^\d{1,4}$/.test(t)) return Number.parseInt(t, 10);
  const m = /^(\d{1,2})[.,](\d{1,2})$/.exec(t);
  return m ? Number.parseInt(m[1], 10) * 100 + Number.parseInt(m[2].padEnd(2, "0"), 10) : null;
}

// ── status ──────────────────────────────────────────────────────────────

// Fiscal word bits. The RIGAZSA (Anexo B) and PNP's own machines (manual
// v5.4, «Estado Fiscal») agree on 0, 1, 7 and 11–13 and differ on 2, 9 and
// 10: the RIGAZSA's audit memory check, RTC check and audit memory full —
// all faults — are «No utilizado» on a PNP machine, and a fiscalized one
// answers 0600 (bits 9 and 10) on every reply. Read as the RIGAZSA's, that
// made Quipao's idle machine «error crítico» (2026-12-04).
const F_FM_ERROR = 1 << 0;
const F_WORK_ERROR = 1 << 1;
const F_AUDIT_ERROR = 1 << 2;
const F_FM_FULL = 1 << 7;
const F_RTC_ERROR = 1 << 9;
const F_AUDIT_FULL = 1 << 10;
const F_Z_REQUIRED = 1 << 11;
const F_FACTURA_OPEN = 1 << 12;
const F_NF_OPEN = 1 << 13;

// Printer word bits: 2 fault, 3 offline, 14 no paper on both; 1 is the
// RIGAZSA's cover (Anexo C) and unused on a PNP machine.
const P_COVER_OPEN = 1 << 1;
const P_ERROR = 1 << 2;
const P_OFFLINE = 1 << 3;
const P_NO_PAPER = 1 << 14;

/** The status-word bits that mean a fault, per dialect (pnp-commands.mjs). */
const FAULT_BITS = Object.freeze({
  rigazsa: Object.freeze({
    fiscal: F_FM_ERROR | F_WORK_ERROR | F_AUDIT_ERROR | F_FM_FULL | F_RTC_ERROR | F_AUDIT_FULL,
    cover: P_COVER_OPEN,
  }),
  pnp: Object.freeze({ fiscal: F_FM_ERROR | F_WORK_ERROR | F_FM_FULL, cover: 0 }),
});

/**
 * @typedef {{
 *   code: string, ready: boolean, docOpen: "none" | "fiscal" | "nonfiscal",
 *   zRequired: boolean, critical: boolean, paperOut: boolean,
 *   error: string | null, message: string | null,
 *   printer: number | null, fiscal: number | null,
 *   lastFactura: number | null, lastNoFiscal: number | null, zCounter: number | null,
 *   facturasToday: number | null, date: string | null, time: string | null,
 *   raw: string[],
 * }} PnpStatus
 */

/**
 * The 0x38 'N' reply: status code, counters, clock.
 *   [printer, fiscal, lastSeq, code, lastCmd, AAMMDD, HHMMSS,
 *    facturas del periodo, DNF del periodo, última factura, último DNF, último Z]
 * The code (field 4) is the same on both dialects; the status words are not
 * (FAULT_BITS). Codes 10–14 are critical on both manuals («el byte más
 * significativo» not 0, says PNP's).
 * @param {string[]} fields
 * @param {"rigazsa" | "pnp" | string} [dialect]  the machine's (dialectOf)
 * @returns {PnpStatus}
 */
export function parseStatusN(fields, dialect = "rigazsa") {
  const faults = dialect === "pnp" ? FAULT_BITS.pnp : FAULT_BITS.rigazsa;
  const words = statusWords(fields);
  const printer = words?.printer ?? null;
  const fiscal = words?.fiscal ?? null;
  const code = String(fields?.[3] ?? "").trim().toUpperCase();
  const docOpen =
    code === "01" || code === "05" || (fiscal !== null && fiscal & F_FACTURA_OPEN)
      ? "fiscal"
      : code === "02" || (fiscal !== null && fiscal & F_NF_OPEN)
        ? "nonfiscal"
        : "none";
  const zRequired = code === "04" || code === "08" || (fiscal !== null && (fiscal & F_Z_REQUIRED) !== 0);
  const critical = /^[1-9A-F][0-9A-F]$/.test(code) || (fiscal !== null && (fiscal & faults.fiscal) !== 0);
  const paperOut = printer !== null && (printer & P_NO_PAPER) !== 0;
  const coverOpen = printer !== null && (printer & faults.cover) !== 0;
  const printerFault = printer !== null && (printer & (P_ERROR | P_OFFLINE)) !== 0;

  let error = null;
  let message = null;
  if (critical) {
    error = "machine_error";
    message = code === "14" || (fiscal !== null && fiscal & F_FM_FULL)
      ? "La memoria fiscal de la máquina está llena. Llama al servicio técnico."
      : `La máquina fiscal reporta un error crítico (código ${code || "?"}). Llama al servicio técnico.`;
  } else if (zRequired) {
    error = "z_required";
    message = "La máquina fiscal pide un Reporte Z antes de facturar.";
  } else if (paperOut) {
    error = "paper_out";
    message = "La máquina fiscal no tiene papel.";
  } else if (coverOpen) {
    error = "cover_open";
    message = "La tapa de la máquina fiscal está abierta.";
  } else if (printerFault) {
    error = "printer_error";
    message = "La impresora de la máquina fiscal reporta una falla o está fuera de línea.";
  } else if (code && code !== "00" && docOpen === "none") {
    error = "not_ready";
    message = `La máquina fiscal no está lista (estado ${code}).`;
  }

  return {
    code,
    ready: code === "00" && docOpen === "none" && error === null,
    docOpen,
    zRequired,
    critical,
    paperOut,
    error,
    message,
    printer,
    fiscal,
    facturasToday: int(fields?.[7]),
    lastFactura: int(fields?.[9]),
    lastNoFiscal: int(fields?.[10]),
    zCounter: int(fields?.[11]),
    date: /^\d{6}$/.test(String(fields?.[5] ?? "").trim()) ? String(fields[5]).trim() : null,
    time: /^\d{6}$/.test(String(fields?.[6] ?? "").trim()) ? String(fields[6]).trim() : null,
    // The probe reads the status before it knows the model, then re-reads
    // these as the model's dialect.
    raw: Array.isArray(fields) ? fields.slice() : [],
  };
}

/** 0x38 'T' reply: the last nota de crédito number (field 8). */
export function parseLastCreditNote(fields) {
  return int(fields?.[7]);
}

/**
 * 0x80 reply: the machine's serial (its SENIAT registro) and the RIF it was
 * fiscalized with (empty in training mode).
 */
export function parseSerial(fields) {
  const data = withoutStatus(fields, 1);
  const registro = String(data[0] ?? "").trim().toUpperCase();
  const rif = String(data[1] ?? "").trim();
  if (!/^[A-Z0-9]{3,16}$/.test(registro)) throw new Error(`pnp: serial ilegible (${registro || "vacío"})`);
  return { registro, rif: rif === "\x7f" ? "" : rif };
}

/** 0x17 reply (RIGAZSA): firmware version and date. */
export function parseFirmware(fields) {
  const data = withoutStatus(fields, 1);
  const version = String(data[0] ?? "").trim();
  if (!version) throw new Error("pnp: versión de firmware vacía");
  return { version, date: String(data[1] ?? "").trim() || null };
}

/**
 * 0x4D 'N' reply (RIGAZSA): the IVA rates the machine was fiscalized with.
 *   [lastCmd, page mode, 24h, last Z sent, SSID, URL, interval,
 *    reducida, general, aumentada, descriptors, currency, MAC, host…]
 * The status words are skipped when present (the table omits them).
 * @returns {{ general: number, reduced: number | null, increased: number | null }}
 */
export function parseConfigRates(fields) {
  const f = Array.isArray(fields) ? fields : [];
  // With the status words the rates sit at 9/10/11, without at 7/8/9.
  const candidates = statusWords(f) && f.length >= 12 ? [2, 0] : [0, 2];
  for (const off of candidates) {
    const reduced = rateBp(f[off + 7]);
    const general = rateBp(f[off + 8]);
    const increased = rateBp(f[off + 9]);
    if (general !== null && general > 0 && general < 10000) return { general, reduced, increased };
  }
  throw new Error("pnp: la máquina no informó la tasa general de IVA");
}

/**
 * 0x43 reply (RIGAZSA layout) → the open document's figures.
 *   [printer, fiscal, exento, percibido,
 *    base R, tasa R, IVA R, base G, tasa G, IVA G, base A, tasa A, IVA A,
 *    descuentos: exento, percibido, base R, tasa R, IVA R, base G, tasa G, IVA G, base A, tasa A, IVA A]
 * @returns {{ totalCents: number, baseCents: number, taxCents: number, exemptCents: number, raw: string[] }}
 */
export function parseSubtotal(fields) {
  const f = Array.isArray(fields) ? fields : [];
  const at = (i) => amountCents(f[i]) ?? 0;
  const exempt = at(2) + at(3);
  const base = at(4) + at(7) + at(10);
  const tax = at(6) + at(9) + at(12);
  const discExempt = at(13) + at(14);
  const discBase = at(15) + at(18) + at(21);
  const discTax = at(17) + at(20) + at(23);
  const totalCents = exempt + base + tax - discExempt - discBase - discTax;
  return {
    totalCents,
    baseCents: base - discBase,
    taxCents: tax - discTax,
    exemptCents: exempt - discExempt,
    raw: f.slice(2, 13),
  };
}

/**
 * 0x38 'W' reply (PNP manual v5.4): the rates the machine was fiscalized
 * with. [printer, fiscal, lastSeq, code, lastCmd, AAMMDD, HHMMSS, A, B, C]
 * — A is the standard (general) rate.
 * @returns {{ general: number, reduced: number | null, increased: number | null }}
 */
export function parseStatusRates(fields) {
  const f = Array.isArray(fields) ? fields : [];
  const general = rateBp(f[7]);
  if (general === null || general <= 0 || general >= 10000) throw new Error("pnp: la máquina no informó la tasa general de IVA");
  return { general, reduced: rateBp(f[8]), increased: rateBp(f[9]) };
}

/**
 * 0x43 reply of a PNP-brand machine →  the same figures as parseSubtotal.
 *   [printer, fiscal, —, —, exento, base A, tasa A, IVA A, base B, tasa B,
 *    IVA B, base C, tasa C, IVA C, percibido, valor base, total factura]
 * That is PNP's own simulator (desarrollospnp.com/sim, «C» answers
 * 0:0:0:100:1600:16:0:800:0:0:3100:0:0:100:125 after the status words).
 * The manual v5.4 table leaves out «base C», so its field 16 («Total
 * Factura») is really the valor base: the items without IVA. Reading it as
 * the total failed Quipao's first factura (2026-12-04: «máquina Bs 6979,79,
 * cobro Bs 8096,56», exactly the cobro ÷ 1,16).
 *
 * So the total is what the machine accumulated, exento + base + IVA (as
 * parseSubtotal does for the RIGAZSA), never a positional total: exento and
 * rate A sit at the same place in both readings, and only they are ever
 * sent. B, C and percibido count only in the 17-field reply.
 */
export function parsePnpSubtotal(fields) {
  const f = Array.isArray(fields) ? fields : [];
  const at = (i) => amountCents(f[i]) ?? 0;
  const full = f.length >= 17;
  const exempt = at(4);
  const base = at(5) + (full ? at(8) + at(11) : 0);
  const tax = at(7) + (full ? at(10) + at(13) + at(14) : 0);
  return {
    totalCents: exempt + base + tax,
    baseCents: base,
    taxCents: tax,
    exemptCents: exempt,
    /** The machine's own «total factura» field, for the diagnóstico only. */
    machineTotalCents: full ? amountCents(f[16]) : null,
    raw: f.slice(2),
  };
}

/** 0x45 reply: the number of the document just closed (RIGAZSA field 3;
 *  PNP field 4, after the facturas since the last Z). */
export function parseCloseNumber(fields, dialect = "rigazsa") {
  return int(fields?.[dialect === "pnp" ? 3 : 2]);
}
