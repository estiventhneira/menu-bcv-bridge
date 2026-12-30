// HKA fiscal protocol — command builders and the allowlist (bridge 0.9.0).
//
// The founder's test PP9-PLUS is fiscalized with a REAL RIF, and every
// restaurant's machine is a legal record. So the bridge can only ever build
// the commands below; anything else — flag writes (PJ), tax rates (PT/Pt),
// date/time (PG/PF), static header (PH), payment names (PE), cash
// withdrawals (9…), every other reprint and audit reads — throws before a
// byte leaves the process. The session re-checks every frame it writes. The
// Reporte Z (I0Z) and the copy of one factura (RF…) pass only when the
// caller asks for them by name (see assertAllowed).
//
//   ENQ (a raw byte, not a frame)
//   S1 S2 S2E S21 S22 S23 S3 SV        reads
//   iR* iS* i00..i09                   customer and info lines
//   @                                  comment (factura only)
//   <tax><price><qty><description>     item, widths per flag 21
//   iF* iD* iI*                        0.9.6 nota de crédito header: the
//                                      affected factura's number, date and
//                                      the machine registro that printed it
//   d<rate><price><qty><description>   0.9.6 nota de crédito item (spec §6)
//   3                                  subtotal
//   2MM<amount>  1MM                   payments, MM = 01..19 only (D2: never
//                                      the divisa codes 20-24, so never IGTF)
//   199                                close (mandatory with flag 50 = 01)
//   7                                  cancel the open document
//   80<attr><text>  81<attr><text>     documento no fiscal
//   I0X                                Reporte X
//   I0Z                                Reporte Z — only with `reportZ`
//   RF<n><n>                           0.9.13 copy of factura n, from the
//                                      audit memory — only with `reprint`,
//                                      and only one number (start = end)
// The NC comment command (A<text>) is left out on purpose: nothing needs it,
// and a one-letter prefix is too wide for an allowlist.

import { sanitizeText } from "./hka-frame.mjs";

export class ForbiddenCommandError extends Error {
  constructor(command) {
    super(`hka: comando no permitido (${JSON.stringify(String(command).slice(0, 12))})`);
    this.name = "ForbiddenCommandError";
  }
}

/** Printable Latin-1 (what sanitizeText produces). */
const TEXT = "[\\x20-\\x7E\\xA0-\\xFF]";

export const READ_COMMANDS = new Set(["S1", "S2", "S2E", "S21", "S22", "S23", "S3", "SV"]);

const ALLOWED = [
  new RegExp(`^iR\\*${TEXT}{1,40}$`),
  new RegExp(`^iS\\*${TEXT}{1,40}$`),
  new RegExp(`^i0[0-9]${TEXT}{0,40}$`),
  new RegExp(`^@${TEXT}{0,40}$`),
  // Item: tax char, then price+qty digits (10+8 for flag 21 = 00/01/02/11/12,
  // 16+17 for 30), then a description.
  new RegExp(`^[ !"#$](?:[0-9]{18}|[0-9]{33})${TEXT}{1,120}$`),
  // 0.9.6 nota de crédito: header (spec §6) and items d0..d4, same widths.
  /^iF\*[0-9]{1,11}$/,
  /^iD\*(?:0[1-9]|[12][0-9]|3[01])\/(?:0[1-9]|1[0-2])\/20[0-9]{2}$/,
  /^iI\*[A-Z0-9]{3,16}$/,
  new RegExp(`^d[0-4](?:[0-9]{18}|[0-9]{33})${TEXT}{1,120}$`),
  /^3$/,
  /^2(?:0[1-9]|1[0-9])(?:[0-9]{12}|[0-9]{17})$/,
  /^1(?:0[1-9]|1[0-9])$/,
  /^199$/,
  /^7$/,
  new RegExp(`^8[01][0*!$> ]${TEXT}{0,40}$`),
  /^I0X$/,
];

/** Reporte Z: closes the fiscal day, written to fiscal memory for good. */
export const REPORT_Z = "I0Z";

/** The highest number a reprint can name: its fields are 7 digits (spec §8). */
export const REPRINT_MAX = 9_999_999;

/** RF + first + last, the same number twice: one factura, never a range. */
const REPRINT_FACTURA = /^RF(?!0{7})([0-9]{7})\1$/;

/**
 * 0.9.13: prints factura `number` again from the machine's audit memory
 * (spec §8, M85 p.49 Tabla 39). It issues nothing: no factura number, no
 * change to the day's sales. The paper is a documento no fiscal, so it may
 * advance that counter.
 */
export function reprintFacturaCommand(number) {
  if (!Number.isSafeInteger(number) || number < 1 || number > REPRINT_MAX) {
    throw new Error(`hka: número de factura fuera de rango (${number})`);
  }
  const n = String(number).padStart(7, "0");
  return `RF${n}${n}`;
}

/**
 * Throws ForbiddenCommandError unless `command` is on the allowlist.
 *
 * `opts.reportZ` lets the Reporte Z through, and nothing else. The one
 * caller is printReportZ (hka-invoice.mjs), which the host runs only for a
 * request a person confirmed in the app: /lan/v1/fiscal/report-z on the
 * bridge (0.9.12), or the app's direct connection. A factura run can never
 * send it.
 *
 * `opts.reprint` does the same for the copy of ONE factura. The one caller
 * is printCopy (hka-invoice.mjs). A range of facturas, the last document
 * (RU…), other documents, dates and RIFs stay refused.
 * @param {unknown} command
 * @param {{ reportZ?: boolean, reprint?: boolean }} [opts]
 */
export function assertAllowed(command, opts = {}) {
  if (typeof command !== "string") throw new ForbiddenCommandError(command);
  if (READ_COMMANDS.has(command)) return command;
  if (ALLOWED.some((re) => re.test(command))) return command;
  if (opts.reportZ === true && command === REPORT_Z) return command;
  if (opts.reprint === true && REPRINT_FACTURA.test(command)) return command;
  throw new ForbiddenCommandError(command);
}

// ── numeric widths (flag 21, spec §4.2) ─────────────────────────────────

/**
 * @typedef {{ flag21: number, priceInt: number, priceDec: number,
 *   qtyInt: number, qtyDec: number, payInt: number, payDec: number }} Widths
 */

const WIDTHS = {
  0: [8, 2, 5, 3, 10, 2],
  1: [7, 3, 5, 3, 10, 2],
  2: [6, 4, 5, 3, 10, 2],
  11: [9, 1, 5, 3, 10, 2],
  12: [10, 0, 5, 3, 10, 2],
  30: [14, 2, 14, 3, 15, 2],
};

/** @returns {Widths} — throws on a flag value we don't know (never guess). */
export function widthsForFlag21(flag21) {
  const w = WIDTHS[flag21];
  if (!w) throw new Error(`hka: bandera 21 = ${flag21} no soportada`);
  const [priceInt, priceDec, qtyInt, qtyDec, payInt, payDec] = w;
  return { flag21, priceInt, priceDec, qtyInt, qtyDec, payInt, payDec };
}

/**
 * Zero-padded fixed-point field. `scaled` is an integer in units of
 * 10^-dec (a bigint or a safe integer).
 */
export function fixedField(scaled, intDigits, decDigits) {
  const v = BigInt(scaled);
  if (v < 0n) throw new Error("hka: monto negativo");
  const width = intDigits + decDigits;
  const s = v.toString();
  if (s.length > width) throw new Error(`hka: monto ${s} no cabe en ${intDigits}+${decDigits} dígitos`);
  return s.padStart(width, "0");
}

/** Cents → the price field's scale (rounding half up when the field has
 *  fewer than 2 decimals). */
export function centsToScale(cents, dec) {
  const c = BigInt(cents);
  if (dec >= 2) return c * 10n ** BigInt(dec - 2);
  const div = 10n ** BigInt(2 - dec);
  return (c * 2n + div) / (div * 2n);
}

// ── builders ────────────────────────────────────────────────────────────

const TAX_CHARS = { E: " ", G: "!", R: '"', A: "#", P: "$" };
/** Nota de crédito items carry the rate as a digit after "d" (spec §6). */
const CREDIT_TAX_PREFIX = { E: "d0", G: "d1", R: "d2", A: "d3", P: "d4" };

/** Item description width: the printer wraps up to 120 chars; one line keeps
 *  facturas short (chars per line is hardware checklist item 11). */
export const ITEM_DESC_MAX = 40;

/**
 * @param {{ tax: "E" | "G" | "R" | "A" | "P", priceScaled: bigint | number,
 *   qtyMilli: number, description: string }} item  priceScaled in the
 *   price field's own scale (centsToScale)
 * @param {Widths} w
 * @param {"factura" | "nota_credito"} [doc]  0.9.6: an NC line is d<rate>…
 */
export function itemCommand(item, w, doc = "factura") {
  const prefix = doc === "nota_credito" ? CREDIT_TAX_PREFIX[item.tax] : TAX_CHARS[item.tax];
  if (prefix === undefined) throw new Error(`hka: tasa ${item.tax} desconocida`);
  if (!Number.isSafeInteger(item.qtyMilli) || item.qtyMilli <= 0) throw new Error("hka: cantidad inválida");
  const desc = sanitizeText(item.description, ITEM_DESC_MAX) || "Producto";
  const cmd =
    prefix +
    fixedField(item.priceScaled, w.priceInt, w.priceDec) +
    fixedField(item.qtyMilli, w.qtyInt, w.qtyDec) +
    desc;
  return assertAllowed(cmd);
}

/** Width the NC header gives the affected factura number (S1 prints 8;
 *  TFHKA's BIN driver pads to 8 — hardware checklist). */
export const CREDIT_FACTURA_DIGITS = 8;

/**
 * Nota de crédito header (0.9.6, spec §6): affected factura number, its
 * date and the registro of the machine that printed it. All three are
 * required (with iR* / iS*) or the machine won't open the NC.
 * @param {{ number: number, date: string, registro: string }} target
 */
export function creditHeaderCommands(target) {
  if (!Number.isSafeInteger(target?.number) || target.number < 1 || target.number > 99_999_999) {
    throw new Error("hka: número de factura afectada inválido");
  }
  return [
    assertAllowed(`iF*${String(target.number).padStart(CREDIT_FACTURA_DIGITS, "0")}`),
    assertAllowed(`iD*${target.date}`),
    assertAllowed(`iI*${String(target.registro ?? "").trim().toUpperCase()}`),
  ];
}

/** Customer header lines: RIF/CI, razón social, then up to 5 extra lines
 *  (i00-i04) — sent before the first item they print in the header. */
export function customerCommands(customer) {
  const out = [];
  const taxId = sanitizeText(customer?.tax_id, 20);
  const name = sanitizeText(customer?.name, 34);
  if (taxId) out.push(assertAllowed(`iR*${taxId}`));
  if (name) out.push(assertAllowed(`iS*${name}`));
  const lines = Array.isArray(customer?.lines) ? customer.lines : [];
  let n = 0;
  for (const line of lines) {
    const text = sanitizeText(line, 40);
    if (!text || n > 4) continue;
    out.push(assertAllowed(`i0${n}${text}`));
    n++;
  }
  return out;
}

/** Footer info lines i05-i09 — sent after the last item. */
export function footerCommands(lines) {
  const out = [];
  let n = 5;
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = sanitizeText(line, 40);
    if (!text || n > 9) continue;
    out.push(assertAllowed(`i0${n}${text}`));
    n++;
  }
  return out;
}

export function commentCommand(text) {
  const t = sanitizeText(text, 40);
  return t ? assertAllowed(`@${t}`) : null;
}

export const SUBTOTAL = "3";
export const CLOSE = "199";
export const CANCEL = "7";
export const REPORT_X = "I0X";

const PAY_CODE_RE = /^(?:0[1-9]|1[0-9])$/;

/** Partial payment `2MM<amount>` (closes the document when it covers the
 *  balance — callers keep non-final tenders under it). */
export function partialPaymentCommand(code, cents, w) {
  if (!PAY_CODE_RE.test(code)) throw new ForbiddenCommandError(`2${code}`);
  return assertAllowed(`2${code}${fixedField(centsToScale(cents, w.payDec), w.payInt, w.payDec)}`);
}

/** `1MM`: pay the whole remaining balance with method MM. */
export function fullPaymentCommand(code) {
  if (!PAY_CODE_RE.test(code)) throw new ForbiddenCommandError(`1${code}`);
  return assertAllowed(`1${code}`);
}

/** Documento no fiscal lines; the last one closes it (`81`). The SDK and the
 *  demo use "0" as the normal attribute. */
export function noFiscalCommands(lines) {
  const texts = (Array.isArray(lines) ? lines : []).map((l) => sanitizeText(l, 40)).filter(Boolean);
  if (texts.length === 0) texts.push("Documento de prueba");
  return texts.map((t, i) => assertAllowed(`${i === texts.length - 1 ? "81" : "80"}0${t}`));
}
