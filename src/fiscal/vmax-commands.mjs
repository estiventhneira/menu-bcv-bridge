// VMAX fiscal protocol — the commands this driver may send, and how each is
// built. Anything not listed here can't reach the machine: assertAllowed
// runs on every exchange (vmax-session.mjs), as for the HKA and PNP families.
//
// Never: date and time ('C'), headers and footers ('F'), fonts (':'), the
// state reset ('b'), drawer, display and extra ports (']' 'D' '^'), memory
// reports and reprints ('W' 'x' 'y' 'z' '{' 'h' 0xA0–0xA7), voids, discounts
// and surcharges. The Reporte Z (0xD2, the one that answers with its number;
// plain 'Z' never) passes only with `allow.reportZ`, which only printReportZ
// (vmax-invoice.mjs) sets, for a request a person confirmed in the app.
//
// The commands that answer with data (0xC2…, 0xD0…) exist on the VMAX4
// architecture only, and so does '"' (the serial): a machine that refuses
// '"' is an older VMAX2, which this driver names but doesn't drive.

import { FS, vmaxText } from "./vmax-frame.mjs";

export const CMD = Object.freeze({
  // Reads, all valid in any state (INFO: only with a document open).
  STATUS: 0x5f, // _
  FEATURES: 0x21, // !
  SERIAL: 0x22, // "
  MECHANISM: 0x65, // e
  REPORT: 0x59, // Y — electronic report, prints nothing
  INFO: 0x4b, // K — the open document's figures
  // Fiscal document.
  OPEN: 0x4c, // L
  ITEM: 0xc2,
  REFUND: 0xc3,
  SUBTOTAL: 0xc4,
  PAY: 0xc8,
  CLOSE: 0xd0,
  CANCEL: 0x51, // Q
  TEXT: 0x56, // V — comment, also the line of a documento no fiscal
  // Documento no fiscal and reports.
  NF_OPEN: 0x53, // S
  NF_CLOSE: 0xd1,
  REPORT_X: 0x58, // X
  REPORT_Z: 0xd2,
});

/** Electronic reports: '0' data, '1' fiscal memory, '3' counters. */
export const REPORT_KINDS = Object.freeze({ info: "0", memory: "1", counters: "3" });

/** Commands that change nothing on the machine (safe to retry). */
export const READ_COMMANDS = new Set([CMD.STATUS, CMD.FEATURES, CMD.SERIAL, CMD.MECHANISM, CMD.REPORT, CMD.INFO]);

export class VmaxForbiddenCommandError extends Error {
  constructor(cmd, why) {
    super(`vmax: comando 0x${Number(cmd).toString(16)} no permitido${why ? ` (${why})` : ""}`);
    this.name = "VmaxForbiddenCommandError";
  }
}

/**
 * @param {number} cmd
 * @param {string} [data]
 * @param {{ reportZ?: boolean }} [allow]
 */
export function assertAllowed(cmd, data = "", allow = {}) {
  const refuse = (why) => {
    throw new VmaxForbiddenCommandError(cmd, why);
  };
  switch (cmd) {
    case CMD.STATUS:
    case CMD.FEATURES:
    case CMD.SERIAL:
    case CMD.MECHANISM:
    case CMD.INFO:
    case CMD.CLOSE:
    case CMD.CANCEL:
    case CMD.NF_OPEN:
    case CMD.NF_CLOSE:
    case CMD.REPORT_X:
      if (data !== "") refuse("sin datos");
      return;
    case CMD.REPORT_Z:
      if (allow.reportZ !== true) refuse("Reporte Z");
      if (data !== "") refuse("sin datos");
      return;
    case CMD.REPORT:
      if (!Object.values(REPORT_KINDS).includes(data)) refuse(`reporte ${data}`);
      return;
    case CMD.OPEN:
      if (!/^&[12]/.test(data)) refuse("apertura");
      return;
    case CMD.ITEM:
      if (!/^1.{20}\d{10}[01]$/.test(data)) refuse("solo ítems que suman");
      return;
    case CMD.REFUND:
      if (!/^0.{20}\d{10}[01]$/.test(data)) refuse("solo ítems que devuelven");
      return;
    case CMD.SUBTOTAL:
      if (data !== "1") refuse("subtotal");
      return;
    case CMD.PAY:
      if (!/^1.{20}\d{12}$/.test(data)) refuse("solo pagos");
      return;
    case CMD.TEXT:
      if (data === "") refuse("línea vacía");
      return;
    default:
      refuse("");
  }
}

export const VMAX_WIDTHS = Object.freeze({
  /** 'V' and the razón social: the narrowest machine's line (matricial). */
  line: 40,
  taxId: 16,
  /** Item and payment descriptions: exactly this, padded with spaces. */
  description: 20,
});

/** Name lines before an item, address and comment lines after the open.
 *  The machine caps the comments of a document (error 0x0801) and the
 *  manual doesn't say at how many. */
const MAX_NAME_LINES = 2;
const MAX_ADDRESS_LINES = 2;
const MAX_COMMENT_LINES = 2;
const MAX_FOOTER_LINES = 4;

/** `optional`: a text line the document goes on without when the machine
 *  answers NAK to it (it did not print).
 * @typedef {{ cmd: number, data: string, kind: "entry" | "print", optional?: boolean }} VmaxCommand */

/** Word-wrap clean text into at most `maxLines` lines of `width`. */
export function wrapText(text, width, maxLines) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ").filter(Boolean)) {
    const w = word.slice(0, width);
    const next = line ? `${line} ${w}` : w;
    if (next.length <= width) line = next;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, maxLines);
}

/** @returns {VmaxCommand[]} */
function textLines(text, maxLines) {
  return wrapText(vmaxText(text, 200), VMAX_WIDTHS.line, maxLines).map((data) => ({ cmd: CMD.TEXT, data, kind: "entry", optional: true }));
}

/** "19/11/2026" → "19112026"; null when malformed. */
export function creditDate(date) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(date ?? ""));
  return m ? `${m[1]}${m[2]}${m[3]}` : null;
}

/**
 * 'L' — open a factura ('1') or, credit given, a nota de crédito ('2'). '&'
 * asks for the number it just took.
 *
 * The affected factura goes as date, number, serial: the manual's example
 * and the OCX manual say so. Its table lists number before date; a machine
 * that wanted that order would answer NAK (an 8-digit date is no number of
 * its own) and nothing would print.
 * @param {{ tax_id?: string | null, name?: string | null } | null | undefined} customer
 * @param {{ number: number, registro: string, date: string } | null} [credit]
 * @returns {VmaxCommand}
 */
export function openCommand(customer, credit = null) {
  const name = vmaxText(customer?.name ?? "", VMAX_WIDTHS.line);
  const taxId = vmaxText(String(customer?.tax_id ?? "").replace(/\s+/g, ""), VMAX_WIDTHS.taxId);
  if (credit) {
    const date = creditDate(credit.date);
    if (!date) throw new Error("fecha de la factura inválida");
    if (!name || !taxId) throw new Error("la nota de crédito necesita RIF y nombre del cliente");
    const fields = [name, taxId, date, String(Math.trunc(credit.number)), vmaxText(credit.registro, 13).toUpperCase()];
    return { cmd: CMD.OPEN, data: `&2${FS}${fields.join(FS)}`, kind: "print" };
  }
  if (!name && !taxId) return { cmd: CMD.OPEN, data: "&1", kind: "print" };
  return { cmd: CMD.OPEN, data: `&1${FS}${name || "CONSUMIDOR FINAL"}${taxId ? `${FS}${taxId}` : ""}`, kind: "print" };
}

/** The buyer's address: 'L' has no field for it. @returns {VmaxCommand[]} */
export function addressCommands(customer) {
  const parts = (Array.isArray(customer?.lines) ? customer.lines : []).filter(Boolean);
  return parts.length ? textLines(`Direccion: ${parts.join(" ")}`, MAX_ADDRESS_LINES) : [];
}

/** @returns {VmaxCommand[]} */
export function commentCommands(comments) {
  return (comments ?? []).flatMap((c) => textLines(c, 1)).slice(0, MAX_COMMENT_LINES);
}

/** After the payment: rate footer, motivo of an NC. @returns {VmaxCommand[]} */
export function footerCommands(lines) {
  return (lines ?? []).flatMap((l) => textLines(l, 1)).slice(0, MAX_FOOTER_LINES);
}

/** 500 → "0,5"; 2000 → "2". */
function quantity(milli) {
  const s = (milli / 1000).toFixed(3).replace(/\.?0+$/, "");
  return s.replace(".", ",");
}

/** 175287 → "1752,87" */
export function bs(cents) {
  return `${Math.trunc(cents / 100)},${String(Math.abs(cents) % 100).padStart(2, "0")}`;
}

/**
 * One line of the bill. The item command has no quantity: it takes the
 * LINE's amount, and quantity and unit price are text, as Elepos' own
 * example does («1.000 x 5.29»). So the name goes above on text lines and
 * the item reads «2 x Bs 100,00»; one unit with a short name needs neither.
 *
 * `nameOnly`: what the item says if the machine refuses its text lines — a
 * line is never left without the name of what was sold.
 * @param {{ description: string, qtyMilli: number, amountCents: number, exempt: boolean, refund?: boolean }} line
 * @returns {{ text: VmaxCommand[], item: VmaxCommand, nameOnly: VmaxCommand }}
 */
export function itemCommands(line) {
  const { qtyMilli, amountCents } = line;
  if (!Number.isSafeInteger(qtyMilli) || qtyMilli <= 0) throw new Error(`cantidad inválida (${qtyMilli})`);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > 9_999_999_999) {
    throw new Error(`monto inválido (${amountCents})`);
  }
  const name = vmaxText(line.description, 120) || "Producto";
  const build = (desc) => ({
    cmd: line.refund ? CMD.REFUND : CMD.ITEM,
    data:
      (line.refund ? "0" : "1") +
      desc.slice(0, VMAX_WIDTHS.description).padEnd(VMAX_WIDTHS.description, " ") +
      String(amountCents).padStart(10, "0") +
      (line.exempt ? "0" : "1"),
    kind: /** @type {const} */ ("entry"),
  });
  const nameOnly = build(name);
  if (qtyMilli === 1000 && name.length <= VMAX_WIDTHS.description) return { text: [], item: nameOnly, nameOnly };
  const unit = bs(Math.round((amountCents * 1000) / qtyMilli));
  const detail = [`${quantity(qtyMilli)} x Bs ${unit}`, `${quantity(qtyMilli)} x ${unit}`].find((d) => d.length <= VMAX_WIDTHS.description);
  return { text: textLines(name, MAX_NAME_LINES), item: build(detail ?? `Cant. ${quantity(qtyMilli)}`), nameOnly };
}

/** What the ticket calls a payment. The plan only carries the HKA code the
 *  restaurant mapped its method to (payment-codes.ts), and a code names a
 *  family, not a method: 14 may be a pago móvil or a card. */
function paymentName(code) {
  const n = Number(code);
  if (n >= 1 && n <= 6) return "EFECTIVO";
  if (n >= 7 && n <= 12) return "CHEQUE";
  if (n >= 13 && n <= 18) return "TARJETA O TRANSF.";
  return n === 19 ? "CREDITO" : "PAGO";
}

/**
 * 0xC8 — the whole total in ONE payment, always. The machine won't close an
 * unpaid document, and a run cut short between two payments could not learn
 * what was still due. Different ones read «PAGO MIXTO».
 * @param {ReadonlyArray<{ code: string }>} payments
 * @param {number} totalCents
 * @returns {VmaxCommand}
 */
export function payCommand(payments, totalCents) {
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0 || totalCents > 999_999_999_999) throw new Error(`pago inválido (${totalCents})`);
  const names = new Set((payments ?? []).map((p) => paymentName(p.code)));
  const name = names.size === 1 ? [...names][0] : names.size > 1 ? "PAGO MIXTO" : "PAGO";
  return { cmd: CMD.PAY, data: `1${name.padEnd(VMAX_WIDTHS.description, " ")}${String(totalCents).padStart(12, "0")}`, kind: "print" };
}

const plain = (cmd, data = "") => Object.freeze({ cmd, data, kind: /** @type {const} */ ("print") });
export const SUBTOTAL_COMMAND = plain(CMD.SUBTOTAL, "1");
export const CLOSE_COMMAND = plain(CMD.CLOSE);
export const CANCEL_COMMAND = plain(CMD.CANCEL);
export const REPORT_X_COMMAND = plain(CMD.REPORT_X);
export const REPORT_Z_COMMAND = plain(CMD.REPORT_Z);
export const NF_OPEN_COMMAND = plain(CMD.NF_OPEN);
export const NF_CLOSE_COMMAND = plain(CMD.NF_CLOSE);

/** One line of a documento no fiscal. @returns {VmaxCommand | null} */
export function noFiscalLine(text) {
  const data = vmaxText(text, VMAX_WIDTHS.line);
  return data ? { cmd: CMD.TEXT, data, kind: "print" } : null;
}
