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
// (0x39 'Z') passes only with `allow.reportZ`, which only printReportZ
// (pnp-invoice.mjs) sets, for a request a person confirmed in the app (as
// for the HKA family).
//
// Two dialects share the frames (dialectRules): the NetSoft RIGAZSA, and
// Desarrollos PNP's own machines (PF220A, PF300A, PFT88A…, manual v5.4),
// which close with 'T' instead of 'E', have no cancel command (0x44) and
// allow at most 3 consecutive text lines.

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
      // 'E' (the RIGAZSA requires it) or nothing (a PNP machine's plain close).
      if (fields.length > 0 && f0 !== "E") throw new PnpForbiddenCommandError(cmd, `calificador ${f0}`);
      return;
    case CMD.ITEM:
      if (fields[4] !== "M") throw new PnpForbiddenCommandError(cmd, "solo ítems que suman");
      // The PNP manual's 8-field form: the last three are unused.
      if (fields.length !== 5 && !(fields.length === 8 && fields.slice(5).every((f) => f === EMPTY))) {
        throw new PnpForbiddenCommandError(cmd, "campos de ítem");
      }
      return;
    case CMD.CANCEL:
      if (fields[2] !== "C") throw new PnpForbiddenCommandError(cmd, "solo anular");
      return;
    case CMD.CLOSE:
      // 'A' partial, 'E' (RIGAZSA) / 'T' (PNP) close. Never 'B'/'U' (IGTF).
      if (f0 !== "A" && f0 !== "E" && f0 !== "T") throw new PnpForbiddenCommandError(cmd, `calificador ${f0}`);
      if (fields.slice(1).some((f) => f !== EMPTY)) throw new PnpForbiddenCommandError(cmd, "monto de IGTF");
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

/** `alt`: sent instead, once, only after the machine answered ERROR to
 *  this one (an ERROR reply means it didn't run). `optional`: a line the
 *  document goes on without when the machine answers ERROR to it.
 * @typedef {{ cmd: number, fields: string[], kind: "entry" | "print", alt?: PnpCommand, optional?: boolean }} PnpCommand */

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

/** What the buyer's address reads after on the paper. No accent: the text
 *  prints among the items, and the machine's code page is its own. */
const ADDRESS_LABEL = "Direccion:";

/**
 * 0x41 lines for the buyer's address, right after the open. 0x40 has a
 * field for the razón social and one for the RIF, none for the address
 * (both manuals), so it can only go as fiscal text; until 2026-12-14 it
 * went nowhere and these machines printed name and RIF alone (Sushi Koi).
 *
 * `optional`: when the machine refuses one of them (an ERROR reply: it did
 * not print), the run leaves the rest of the address out and goes on — a
 * factura is never cancelled over its address.
 * @param {{ lines?: string[] } | null | undefined} customer
 * @returns {PnpCommand[]}
 */
export function addressCommands(customer, rules = dialectRules("rigazsa")) {
  const parts = (Array.isArray(customer?.lines) ? customer.lines : []).map((l) => fieldText(l, 120)).filter(Boolean);
  if (parts.length === 0) return [];
  return wrapWords(`${ADDRESS_LABEL} ${parts.join(" ")}`, rules.addressWidth, rules.addressLines).map((line) => ({
    cmd: 0x41,
    fields: [line],
    kind: "entry",
    optional: true,
  }));
}

/**
 * The text lines between the open and the first item: the address, then the
 * comment. On a machine that caps consecutive text lines (`maxRun`, PNP: 3)
 * the first item's own name lines keep their place, the address takes what
 * is left (cut at the end) and the comment the rest (its last lines, as
 * limitTextRuns keeps them).
 * @param {PnpCommand[]} address
 * @param {PnpCommand[]} comment
 * @param {PnpCommand[]} firstItem  itemCommands() of the first line
 * @param {number | null} maxRun
 * @returns {PnpCommand[]}
 */
export function headerTextCommands(address, comment, firstItem, maxRun) {
  if (!maxRun) return [...address, ...comment];
  const room = Math.max(0, maxRun - firstItem.filter((c) => c.cmd === 0x41).length);
  const kept = address.slice(0, room);
  const left = room - kept.length;
  return [...kept, ...(left > 0 ? comment.slice(-left) : [])];
}

/** 0x41 lines for a comment (before the first item).
 * @returns {PnpCommand[]} */
export function commentCommands(text) {
  const clean = fieldText(text, 80);
  return wrapWords(clean, PNP_WIDTHS.textBetweenItems, 2).map((line) => ({ cmd: 0x41, fields: [line], kind: /** @type {const} */ ("entry") }));
}

/**
 * 0x41 + 0x42 for one item line: a long description goes first on text
 * lines (word-wrapped), its last part rides on the item itself.
 * @param {{ description: string, qtyMilli: number, priceCents: number, tax: string, fields?: 5 | 8 }} line
 *   tax: "1600" (the general rate as the machine has it) or "E" (exento)
 *   fields: 8 sends the PNP manual's form, with the 5-field one as `alt`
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
  const fields = [last, String(line.qtyMilli), String(line.priceCents), line.tax, "M"];
  /** @type {PnpCommand} */
  const item =
    line.fields === 8
      ? // The PNP manual's form first; the 5-field one only after an ERROR
        // reply (the item didn't go in), as the RIGAZSA takes it.
        { cmd: 0x42, fields: [...fields, EMPTY, EMPTY, EMPTY], kind: "entry", alt: { cmd: 0x42, fields, kind: "entry" } }
      : { cmd: 0x42, fields, kind: "entry" };
  return [...parts.map((p) => ({ cmd: 0x41, fields: [p], kind: "entry" })), item];
}

/**
 * Drop text lines so no run of consecutive 0x41 is longer than `max` (PNP
 * machines refuse the 4th). The run's first lines go: a comment before a
 * long item name goes before the start of that name.
 * @param {PnpCommand[]} cmds
 * @param {number | null} max
 */
export function limitTextRuns(cmds, max) {
  if (!max) return cmds;
  const out = [];
  let run = [];
  const flush = () => {
    out.push(...run.slice(Math.max(0, run.length - max)));
    run = [];
  };
  for (const c of cmds) {
    if (c.cmd === 0x41) {
      run.push(c);
      continue;
    }
    flush();
    out.push(c);
  }
  flush();
  return out;
}

/** 0x41 lines after the partial close (rate footer, motivo of an NC). */
export function footerCommands(lines, rules = dialectRules("rigazsa")) {
  return (lines ?? [])
    .map((l) => fieldText(l, rules.footerWidth))
    .filter(Boolean)
    .slice(0, rules.footerLines)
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
export function noFiscalCommands(lines, rules = dialectRules("rigazsa")) {
  const out = [{ cmd: 0x48, fields: [], kind: "print" }];
  for (const l of lines ?? []) {
    const t = fieldText(l, rules.noFiscalWidth);
    if (t) out.push({ cmd: 0x49, fields: [t], kind: "print" });
  }
  out.push(rules.nfClose);
  return out;
}

// ── dialects ────────────────────────────────────────────────────────────

/** @typedef {"rigazsa" | "pnp"} PnpDialect */

/** The saved model's dialect: "PNP" is a Desarrollos PNP machine; anything
 *  else (RIGAZSA, or a machine saved before models were kept) the RIGAZSA. */
export function dialectOf(model) {
  return String(model ?? "").trim().toUpperCase() === "PNP" ? "pnp" : "rigazsa";
}

/** 0x45 'T' — a PNP machine's close (RIGAZSA: 'E'). Field 2 is the IGTF
 *  amount, only for 'B'/'U': sent empty only after an ERROR reply. */
const PNP_FINAL_CLOSE = Object.freeze({
  cmd: 0x45,
  fields: ["T"],
  kind: "print",
  alt: Object.freeze({ cmd: 0x45, fields: ["T", EMPTY], kind: "print" }),
});

/** 0x4A plain — a PNP machine's DNF close. With 'E' it would print the next
 *  factura's header and accept only a factura after it (manual v5.4), so
 *  'E' goes only after an ERROR reply. */
const PNP_NF_CLOSE = Object.freeze({ cmd: 0x4a, fields: [], kind: "print", alt: NF_CLOSE_COMMAND });

const RULES = Object.freeze({
  rigazsa: Object.freeze({
    dialect: "rigazsa",
    finalClose: FINAL_CLOSE,
    nfClose: NF_CLOSE_COMMAND,
    /** null: this machine has no cancel command. */
    cancel: CANCEL_COMMAND,
    /** 0x4D 'N' (RIGAZSA) or 0x38 'W' (PNP). */
    ratesFrom: "config",
    itemFields: /** @type {5 | 8} */ (5),
    /** Exento lines (the propina) can be sent. */
    exempt: true,
    footerWidth: PNP_WIDTHS.textAfterTotal,
    footerLines: 6,
    noFiscalWidth: PNP_WIDTHS.noFiscal,
    /** Longest run of consecutive 0x41 lines the driver trims to (null:
     *  none needed — see addressLines). */
    maxTextRun: null,
    /** The buyer's address, as text lines before the first item: the
     *  comment's width, and 6 lines so that with the comment (≤ 2) and the
     *  first item's name (≤ 2) the run stays within the 10 consecutive
     *  lines the manual allows. */
    addressWidth: PNP_WIDTHS.textBetweenItems,
    addressLines: 6,
  }),
  pnp: Object.freeze({
    dialect: "pnp",
    finalClose: PNP_FINAL_CLOSE,
    nfClose: PNP_NF_CLOSE,
    cancel: null,
    ratesFrom: "status",
    itemFields: /** @type {5 | 8} */ (8),
    // The manual doesn't say how an exento item's rate is written; a wrong
    // one leaves a factura open that only a power cycle cancels.
    exempt: false,
    footerWidth: 40,
    footerLines: 3,
    noFiscalWidth: 40,
    maxTextRun: 3,
    /** At most the whole run; headerTextCommands leaves the first item's
     *  name its lines. */
    addressWidth: 40,
    addressLines: 3,
  }),
});

/** @param {PnpDialect | string | null | undefined} dialect */
export function dialectRules(dialect) {
  return dialect === "pnp" ? RULES.pnp : RULES.rigazsa;
}
