// PNP fiscal protocol — the commands this driver may send, and how each is
// built. Anything not listed here can't reach the machine: assertAllowed
// runs on every exchange (pnp-session.mjs), like hka-commands.mjs does for
// the HKA family.
//
// Never: set date/time (0x58), headers/footers (0x5D/0x5E), Wi-Fi and
// transmission settings (0x08 0x09 0x13 0x14 0x15 0xBB…), fiscal/audit
// memory reports (0x3A–0x3D), line voids ('m' items), payments ('T') and
// discounts ('D'/'P') — none is needed for a factura and each one changes
// what the machine records or prints. 0x38 'S' (turns the auto-cutter off)
// and 0x4D 'S' (prints the configuration) are refused too. The Reporte Z
// (0x39 'Z') passes only with `allow.reportZ`, which only the app's direct
// connection sets, from a dialog a person confirmed (as for the HKA family).

import { EMPTY, fieldText } from "./pnp-frame.mjs";

export const CMD = Object.freeze({
  STATUS: 0x38,
  REPORT: 0x39,
  OPEN: 0x40,
  TEXT: 0x41,
  ITEM: 0x42,
  SUBTOTAL: 0x43,
  CANCEL: 0x44,
  CLOSE: 0x45,
  NF_OPEN: 0x48,
  NF_TEXT: 0x49,
  NF_CLOSE: 0x4a,
  CONFIG: 0x4d,
  CLOCK: 0x59,
  FIRMWARE: 0x17,
  SERIAL: 0x80,
});

/** 0x38 parameters that only read. 'S' (cutter off) is not one. */
const STATUS_READS = new Set(["N", "T", "E", "A", "B", "C", "D", "G", "H", "O", "P", "Q", "R", "U", "V", "W"]);

/** Commands that change nothing on the machine (safe to retry). */
export const READ_COMMANDS = new Set([CMD.STATUS, CMD.CONFIG, CMD.CLOCK, CMD.FIRMWARE, CMD.SERIAL, CMD.SUBTOTAL]);

export class PnpForbiddenCommandError extends Error {
  constructor(cmd, why) {
    super(`pnp: comando 0x${cmd.toString(16)} no permitido${why ? ` (${why})` : ""}`);
    this.name = "PnpForbiddenCommandError";
  }
}

/**
 * @param {number} cmd
 * @param {ReadonlyArray<string>} fields
 * @param {{ reportZ?: boolean }} [allow]
 */
export function assertAllowed(cmd, fields, allow = {}) {
  const f0 = fields[0];
  switch (cmd) {
    case CMD.STATUS:
      if (!STATUS_READS.has(f0)) throw new PnpForbiddenCommandError(cmd, `parámetro ${f0}`);
      return;
    case CMD.CONFIG:
      if (f0 !== "N") throw new PnpForbiddenCommandError(cmd, "solo consulta sin imprimir");
      return;
    case CMD.CLOCK:
    case CMD.FIRMWARE:
    case CMD.SERIAL:
    case CMD.SUBTOTAL:
    case CMD.OPEN:
    case CMD.TEXT:
    case CMD.NF_OPEN:
    case CMD.NF_TEXT:
      return;
    case CMD.NF_CLOSE:
      if (f0 !== "E") throw new PnpForbiddenCommandError(cmd, "cierre sin calificador");
      return;
    case CMD.ITEM:
      if (fields[4] !== "M") throw new PnpForbiddenCommandError(cmd, "solo ítems que suman");
      return;
    case CMD.CANCEL:
      if (fields[2] !== "C") throw new PnpForbiddenCommandError(cmd, "solo anular");
      return;
    case CMD.CLOSE:
      if (f0 !== "A" && f0 !== "E") throw new PnpForbiddenCommandError(cmd, `calificador ${f0}`);
      return;
    case CMD.REPORT:
      if (f0 === "X") return;
      if (f0 === "Z" && allow.reportZ === true) return;
      throw new PnpForbiddenCommandError(cmd, f0 === "Z" ? "Reporte Z" : `reporte ${f0}`);
    default:
      throw new PnpForbiddenCommandError(cmd);
  }
}

// ── widths (RIGAZSA, 80 mm roll, large font: the narrowest of its 80 mm
// settings; the PNP manual's own limits are wider or equal) ──────────────

export const PNP_WIDTHS = Object.freeze({
  /** 0x40 field 1 — razón social. */
  name: 34,
  /** 0x40 field 2 — RIF / C.I. */
  taxId: 12,
  /** 0x42 field 1 — item description (the rest goes on 0x41 lines first). */
  description: 19,
  /** 0x41 between items. */
  textBetweenItems: 19,
  /** 0x41 after the partial close (the total is printed). */
  textAfterTotal: 48,
  /** 0x49 — documento no fiscal line. */
  noFiscal: 48,
  /** Most 0x41 lines in a row (RIGAZSA: 10; PNP: 3 per item — kept at 3
   *  for an item's description, see itemCommands). */
  consecutiveText: 10,
});

/** Description lines for one item: at most this many 0x41 lines before it. */
const MAX_DESC_EXTRA_LINES = 2;

/**
 * Word-wrap `text` into lines of at most `width` characters.
 * @param {string} text  already clean
 * @param {number} width
 * @param {number} maxLines
 */
export function wrapWords(text, width, maxLines) {
  const words = text.split(" ").filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const w = word.length > width ? word.slice(0, width) : word;
    const next = line ? `${line} ${w}` : w;
    if (next.length <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = w;
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines.slice(0, maxLines);
}

/** @typedef {{ cmd: number, fields: string[], kind: "entry" | "print" }} PnpCommand */

/** "dd/mm/yyyy" → "AAMMDD"; null when malformed. */
export function creditDate(date) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(date ?? ""));
  return m ? `${m[3].slice(2)}${m[2]}${m[1]}` : null;
}

/** "HH:MM" → "HHMM"; "0000" when absent or malformed. */
export function creditTime(time) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(time ?? ""));
  return m ? `${m[1]}${m[2]}` : "0000";
}

/**
 * 0x40 — open a factura, or (credit given) a nota de crédito.
 * Factura with no buyer: the manual's Anexo F layout exactly.
 * @param {{ tax_id?: string, name?: string } | null | undefined} customer
 * @param {{ number: number, registro: string, date: string, time?: string | null } | null} [credit]
 * @returns {PnpCommand}
 */
export function openCommand(customer, credit = null) {
  const name = fieldText(customer?.name ?? "", PNP_WIDTHS.name);
  const taxId = fieldText(String(customer?.tax_id ?? "").replace(/\s+/g, ""), PNP_WIDTHS.taxId);
  if (credit) {
    const date = creditDate(credit.date);
    if (!date) throw new Error("fecha de la factura inválida");
    if (!name || !taxId) throw new Error("la nota de crédito necesita RIF y nombre del cliente");
    return {
      cmd: 0x40,
      fields: [
        name,
        taxId,
        String(Math.trunc(credit.number)),
        fieldText(credit.registro, 16).toUpperCase(),
        date,
        creditTime(credit.time),
        "D",
        EMPTY,
        " ",
      ],
      kind: "print",
    };
  }
  return {
    cmd: 0x40,
    fields: [name || EMPTY, taxId || EMPTY, " ", "", "", "", "N", EMPTY, " "],
    kind: "print",
  };
}

/** 0x41 lines for a comment (before the first item). */
export function commentCommands(text) {
  const clean = fieldText(text, 80);
  return wrapWords(clean, PNP_WIDTHS.textBetweenItems, 2).map((line) => ({ cmd: 0x41, fields: [line], kind: "entry" }));
}

/**
 * 0x41 + 0x42 for one item line: a long description goes first on text
 * lines (word-wrapped), its last part rides on the item itself.
 * @param {{ description: string, qtyMilli: number, priceCents: number, tax: string }} line
 *   tax: "1600" (the general rate as the machine has it) or "E" (exento)
 * @returns {PnpCommand[]}
 */
export function itemCommands(line) {
  const clean = fieldText(line.description, 120) || "Producto";
  const parts = wrapWords(clean, PNP_WIDTHS.description, MAX_DESC_EXTRA_LINES + 1);
  const last = parts.pop() ?? "Producto";
  if (!Number.isSafeInteger(line.qtyMilli) || line.qtyMilli <= 0 || line.qtyMilli > 99_999_999) {
    throw new Error(`cantidad inválida (${line.qtyMilli})`);
  }
  if (!Number.isSafeInteger(line.priceCents) || line.priceCents <= 0 || line.priceCents > 9_999_999_999_999_99) {
    throw new Error(`precio inválido (${line.priceCents})`);
  }
  if (!/^(?:\d{1,4}|E)$/.test(line.tax)) throw new Error(`tasa inválida (${line.tax})`);
  return [
    ...parts.map((p) => ({ cmd: 0x41, fields: [p], kind: "entry" })),
    { cmd: 0x42, fields: [last, String(line.qtyMilli), String(line.priceCents), line.tax, "M"], kind: "entry" },
  ];
}

/** 0x41 lines after the partial close (rate footer, motivo of an NC). */
export function footerCommands(lines) {
  return (lines ?? [])
    .map((l) => fieldText(l, PNP_WIDTHS.textAfterTotal))
    .filter(Boolean)
    .slice(0, 6)
    .map((l) => ({ cmd: 0x41, fields: [l], kind: "entry" }));
}

/** 0x44 'C' — cancel the open factura / NC (prints «… ANULADA»). The
 *  DLL's PFCancelaDoc("C", "0"). */
export const CANCEL_COMMAND = Object.freeze({ cmd: 0x44, fields: [EMPTY, "0", "C", EMPTY], kind: "print" });
/** 0x45 'A' — partial close: total printed, text lines may follow. */
export const PARTIAL_CLOSE = Object.freeze({ cmd: 0x45, fields: ["A"], kind: "print" });
/** 0x45 'E' — close: totals, fiscal logo, cut. */
export const FINAL_CLOSE = Object.freeze({ cmd: 0x45, fields: ["E"], kind: "print" });
/** 0x39 — field 2 'S' would skip printing the X; it goes empty. Sushi
 *  Koi's RIGAZSA refuses a command missing a documented field (0x4A,
 *  2026-12-03), so the report sends both; reportVariants() lists the
 *  one-field form as the fallback after an ERROR (nothing ran). */
export const REPORT_X = Object.freeze({ cmd: 0x39, fields: ["X", EMPTY], kind: "print" });
export const REPORT_Z = Object.freeze({ cmd: 0x39, fields: ["Z", EMPTY], kind: "print" });

/** The report command, then its one-field form. */
export function reportVariants(report) {
  return [report, { ...report, fields: [report.fields[0]] }];
}

/** 0x4A — close the documento no fiscal. Field 1 'E' ("print the next
 *  document's header") is required: without it the RIGAZSA answers
 *  ERROR 01 and the document stays open (Sushi Koi, 2026-12-03). */
export const NF_CLOSE_COMMAND = Object.freeze({ cmd: 0x4a, fields: ["E"], kind: "print" });

/** Documento no fiscal: open, lines, close. */
export function noFiscalCommands(lines) {
  const out = [{ cmd: 0x48, fields: [], kind: "print" }];
  for (const l of lines ?? []) {
    const t = fieldText(l, PNP_WIDTHS.noFiscal);
    if (t) out.push({ cmd: 0x49, fields: [t], kind: "print" });
  }
  out.push(NF_CLOSE_COMMAND);
  return out;
}
