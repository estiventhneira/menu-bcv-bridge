// PNP fiscal protocol — the factura run, recovery, probe and reports, for
// the NetSoft RIGAZSA (the PNP-protocol machine this driver prints on).
// Pure over a PNP session: no disk, no network — the host journals through
// the hooks, exactly as it does for the HKA run (hka-invoice.mjs), and gets
// back the same InvoiceOutcome.
//
// Sequence:
//   status (idle, counters) → 0x80 serial + RIF → 0x4D IVA rates
//   → [journal: body] → 0x40 open → 0x41 comment lines → 0x41/0x42 items
//   → 0x43 subtotal: the machine's total must match the plan's
//   → [journal: paying] → 0x45 'A' + 0x41 footer lines → 0x45 'E'
//   → status idle → the counter moved by exactly one.
//
// Never resend a command that changes the machine. When one fails:
//   * before the close: cancel with 0x44 'C' ([journal: cancelling] first)
//     — prints FACTURA ANULADA and burns the number (the open took it);
//   * once the close was sent (the subtotal already matched): finish with
//     0x45 'E' — the factura is right, it only has to come out.
// Recovery reads the journal step the same way the HKA one does.
//
// Money: item amounts EXCLUDE IVA (PNP manual, 0x42: «El campo monto del
// ítem NO incluye el monto del impuesto»; the RIGAZSA subtotal answers base
// and IVA apart). So the plan's IVA-inclusive lines (D1) go as net prices
// whose base + IVA lands on the charged total, as the HKA run does for
// machines of tax type 2 — and the 0x43 check catches any surprise before
// the factura can close.
//
// Nota de crédito: 0x40 with field 7 = 'D' plus the factura's number, the
// machine serial that printed it, its date (AAMMDD) and time (HHMM); its
// counter is read with 0x38 'T'. No comment lines; the motivo goes in the
// footer.

import { netBaseFor, spread, taxOnBase, totalTolerance } from "./hka-invoice.mjs";
import {
  CANCEL_COMMAND,
  CMD,
  FINAL_CLOSE,
  NF_CLOSE_COMMAND,
  PARTIAL_CLOSE,
  REPORT_X,
  reportVariants,
  commentCommands,
  footerCommands,
  itemCommands,
  noFiscalCommands,
  openCommand,
} from "./pnp-commands.mjs";
import {
  normalizeRif,
  parseCloseNumber,
  parseConfigRates,
  parseFirmware,
  parseLastCreditNote,
  parseSerial,
  parseSubtotal,
} from "./pnp-parse.mjs";

/** Machines this driver knows. Only a `supported` one prints facturas. */
export const PNP_MODELS = Object.freeze({
  RIGAZSA: { code: "RIGAZSA", name: "NetSoft RIGAZSA", supported: true },
  // PNP's own models (PF220A, PF220DA, PF300A, PF950A, PF675A, PFT88A)
  // answer the same frames, but their manual documents neither a cancel
  // nor the same close: identified («Probar»), never invoiced on, until
  // one is tried on real hardware.
  PNP: { code: "PNP", name: "PNP (PF220A, PF300A, PFT88A…)", supported: false },
});

export function pnpModel(code) {
  return PNP_MODELS[String(code ?? "").toUpperCase()] ?? { code: String(code ?? ""), name: String(code || "PNP"), supported: false };
}

/** @typedef {import("./hka-invoice.mjs").InvoiceOutcome} InvoiceOutcome */

const MESSAGES = {
  no_response: "La máquina fiscal no responde. Revisa que esté encendida y conectada al bridge.",
  document_open: "La máquina fiscal tiene un documento abierto. Espera a que el bridge lo resuelva y reintenta.",
  rejected: "La máquina fiscal rechazó la factura.",
  timeout: "La máquina fiscal dejó de responder mientras imprimía la factura.",
  total_mismatch: "El total de la máquina no cuadró con el cobro: la factura se anuló en la máquina.",
  journal: "El bridge no pudo guardar el registro de la factura: se anuló en la máquina.",
  recovered: "La factura quedó a medias (el bridge o la máquina se reiniciaron) y se resolvió en la máquina.",
};

/** @returns {"factura" | "nota_credito"} */
function docOf(plan) {
  return plan?.doc === "nota_credito" ? "nota_credito" : "factura";
}

function forDoc(text, doc) {
  if (doc !== "nota_credito" || typeof text !== "string") return text;
  return text.replaceAll("facturas", "notas de crédito").replaceAll("factura", "nota de crédito");
}

function blocked(error, message) {
  return { status: "blocked", error, message: message ?? MESSAGES[error] ?? "La máquina fiscal no está lista." };
}

/** 175287 → "1752,87" */
function bs(cents) {
  return (cents / 100).toFixed(2).replace(".", ",");
}

const isOk = (r) => !!r && typeof r === "object" && r.ok === true;

/** Why a command didn't go through. */
function failure(r) {
  if (r && typeof r === "object" && r.error) return { reason: "rejected", detail: r.error.text };
  return { reason: "timeout", detail: typeof r === "string" ? r : "" };
}

/** A read's fields, or throw with the machine's error. */
function okFields(r) {
  if (!r.ok) throw new Error(r.error?.text ?? "ERROR");
  return r.fields;
}

/** round(a / b), half up, bigints ≥ 0. */
function divRound(a, b) {
  return (a * 2n + b) / (b * 2n);
}

/**
 * Item lines as the machine must receive them (net of IVA), and the total
 * it will compute from them.
 * @param {Array<{ desc: string, qty_milli: number, gross_cents: number, tax?: "G" | "E" }>} items
 * @param {number} totalCents  Σ gross_cents
 * @param {number} bp  the machine's general rate (1600 = 16 %)
 */
export function pnpLines(items, totalCents, bp) {
  const exempt = items.map((it) => it.tax === "E");
  const exemptGross = items.reduce((s, it, i) => (exempt[i] ? s + it.gross_cents : s), 0);
  const net = spread(
    netBaseFor(totalCents - exemptGross, bp).base,
    items.map((it, i) => (exempt[i] ? 0 : it.gross_cents)),
  );
  let taxed = 0;
  let exemptCents = 0;
  const lines = items.map((it, i) => {
    const target = exempt[i] ? it.gross_cents : net[i];
    const qty = BigInt(it.qty_milli);
    const price = Math.max(1, Number(divRound(BigInt(target) * 1000n, qty)));
    const amount = Number(divRound(BigInt(price) * qty, 1000n));
    if (exempt[i]) exemptCents += amount;
    else taxed += amount;
    return { description: it.desc, qtyMilli: it.qty_milli, priceCents: price, exempt: exempt[i], amountCents: amount };
  });
  return { lines, expectedTotal: taxed + taxOnBase(taxed, bp) + exemptCents, exemptCents };
}

/** The general rate as the 0x42 tax field takes it ("1600"). */
function rateField(bp) {
  return String(bp).padStart(4, "0").slice(-4);
}

/** Wait for idle; a documento no fiscal left open (ours, cut short) is
 *  closed first — it has no fiscal effect and would block every factura. */
async function idleClosingNoFiscal(session, maxMs) {
  let st = await session.waitIdle({ maxMs });
  if (st?.docOpen === "nonfiscal") {
    await session.command(NF_CLOSE_COMMAND);
    st = await session.waitIdle({ maxMs });
  }
  return st;
}

/** The counter of `doc` now (factura: 0x38 'N' field 10; NC: 0x38 'T'). */
async function readNumber(session, doc, st = null) {
  if (doc === "nota_credito") {
    const n = parseLastCreditNote(okFields(await session.read(CMD.STATUS, ["T"])));
    if (!Number.isSafeInteger(n)) throw new Error("contador de notas de crédito ilegible");
    return n;
  }
  const s = st ?? (await session.status());
  if (!s || !Number.isSafeInteger(s.lastFactura)) throw new Error("contador de facturas ilegible");
  return s.lastFactura;
}

/** 0x43, with the manual's two unused fields, or none if refused. */
async function readSubtotal(session) {
  let r = await session.read(CMD.SUBTOTAL, ["\x7f", "\x7f"], { attempts: 2 });
  if (!r.ok) r = await session.read(CMD.SUBTOTAL, [], { attempts: 1 });
  return parseSubtotal(okFields(r));
}

// ── the run ─────────────────────────────────────────────────────────────

/**
 * @param {ReturnType<typeof import("./pnp-session.mjs").createPnpSession>} session
 * @param {object} plan  the same plan the HKA run takes (fiscal-plan.mjs)
 * @param {{ onStep?: (step: "body" | "paying" | "cancelling", data: object) => Promise<void> | void,
 *   log?: (...a: unknown[]) => void }} [hooks]
 * @returns {Promise<InvoiceOutcome>}
 */
export async function runInvoice(session, plan, hooks = {}) {
  const doc = docOf(plan);
  const out = await runDocument(session, plan, doc, hooks);
  return doc === "factura" || typeof out.message !== "string" || out.verbatim ? out : { ...out, message: forDoc(out.message, doc) };
}

async function runDocument(session, plan, doc, hooks) {
  const onStep = hooks.onStep ?? (() => {});
  const log = hooks.log ?? (() => {});

  // 1. Preflight — nothing reaches a document until all of it passes.
  const st = await idleClosingNoFiscal(session, 15_000);
  if (!st) return blocked("no_response");
  if (st.docOpen !== "none") return blocked("document_open");
  if (!st.ready) return blocked(st.error ?? "not_ready", st.message ?? undefined);

  let serial;
  let rates;
  let N;
  try {
    serial = parseSerial(okFields(await session.read(CMD.SERIAL)));
    rates = parseConfigRates(okFields(await session.read(CMD.CONFIG, ["N"])));
    N = await readNumber(session, doc, st);
  } catch (e) {
    return blocked("no_response", `La máquina fiscal no respondió sus datos (${e.message}).`);
  }
  if (serial.registro !== String(plan.registro).trim().toUpperCase()) {
    return blocked("wrong_machine", `La máquina conectada es ${serial.registro}, no ${plan.registro}.`);
  }
  if (normalizeRif(serial.rif) !== normalizeRif(plan.rif)) {
    return blocked("wrong_rif", `El RIF de la máquina (${serial.rif || "sin fiscalizar"}) no es el del restaurante (${plan.rif}).`);
  }
  const bp = rates.general;

  let lines;
  let body;
  let footer;
  try {
    lines = pnpLines(plan.items, plan.total_cents, bp);
    body = [
      openCommand(plan.customer, doc === "nota_credito" ? plan.credit : null),
      ...(doc === "factura" ? (plan.comments ?? []).flatMap((c) => commentCommands(c)) : []),
      ...lines.lines.flatMap((l) =>
        itemCommands({ description: l.description, qtyMilli: l.qtyMilli, priceCents: l.priceCents, tax: l.exempt ? "E" : rateField(bp) }),
      ),
    ];
    footer = footerCommands(plan.footer);
  } catch (e) {
    return blocked("invalid_plan", `No se pudo preparar la factura: ${e.message}`);
  }

  const ctx = { doc, N, zNumber: (st.zCounter ?? 0) + 1, totals: null, onStep };
  try {
    await onStep("body", {
      doc,
      lastNumber: N,
      lastFactura: st.lastFactura,
      zCounter: st.zCounter ?? 0,
      flag21: null,
      flag50: 0,
      // Type 2 = prices without IVA, in the HKA journal's terms.
      rate: { type: 2, bp },
    });
  } catch {
    return blocked("journal", "El bridge no pudo guardar el registro de la factura. Revisa el disco de la PC.");
  }

  // 2. Document body.
  for (const c of body) {
    const r = await session.command(c);
    if (!isOk(r)) {
      const f = failure(r);
      if (f.detail) log(`fiscal: 0x${c.cmd.toString(16)} → ${f.detail}`);
      return abortBeforeClose(session, ctx, f.reason);
    }
  }

  // 3. The machine's own figures before closing.
  let sub;
  try {
    sub = await readSubtotal(session);
  } catch {
    return abortBeforeClose(session, ctx, "timeout");
  }
  if (Math.abs(sub.totalCents - plan.total_cents) > totalTolerance(plan.total_cents)) {
    const mismatch = {
      machine_due_cents: sub.totalCents,
      machine_base_cents: sub.baseCents,
      machine_tax_cents: sub.taxCents,
      plan_total_cents: plan.total_cents,
      expected_cents: lines.expectedTotal,
      tax_type: 2,
      rate_bp: bp,
      raw: sub.raw,
    };
    log(
      `fiscal: total de la máquina ${sub.totalCents} (base ${sub.baseCents} + IVA ${sub.taxCents}) ≠ plan ${plan.total_cents}` +
        ` (esperado ${lines.expectedTotal}) [${sub.raw.join("|")}]`,
    );
    const out = await abortBeforeClose(session, ctx, "total_mismatch");
    const figures = ` (máquina Bs ${bs(sub.totalCents)}, cobro Bs ${bs(plan.total_cents)})`;
    return { ...out, mismatch, ...(out.error === "total_mismatch" ? { message: `${out.message}${figures}` } : {}) };
  }
  ctx.totals = {
    total_cents: sub.totalCents,
    base_cents: sub.baseCents,
    tax_cents: sub.taxCents,
    exempt_cents: sub.exemptCents,
    rate_bp: bp,
  };

  // 4. Close. From here the document is finished, never cancelled.
  try {
    await onStep("paying", { totals: ctx.totals });
  } catch {
    return abortBeforeClose(session, ctx, "journal");
  }
  if (footer.length > 0) {
    const partial = await session.command(PARTIAL_CLOSE);
    if (!isOk(partial)) return finishAfterClose(session, ctx, "close_failed");
    for (const f of footer) {
      const r = await session.command(f);
      if (!isOk(r)) {
        log(`fiscal: línea de pie no impresa (${failure(r).detail || "sin respuesta"})`);
        break;
      }
    }
  }
  const close = await session.command(FINAL_CLOSE);
  if (!isOk(close)) return finishAfterClose(session, ctx, "close_failed");
  const closedAs = parseCloseNumber(close.fields);

  // 5. Confirm: idle again, and the counter moved by exactly one.
  const idle = await session.waitIdle({ maxMs: 90_000, stopOnOpenDocument: false });
  if (!idle || idle.docOpen !== "none") return finishAfterClose(session, ctx, "close_failed");
  let n;
  try {
    n = await readNumber(session, doc, idle);
  } catch {
    // Closed and answered with its number: trust that over a failed read.
    if (doc === "factura" && closedAs === N + 1) {
      return { status: "printed", docNumber: closedAs, zNumber: ctx.zNumber, totals: ctx.totals };
    }
    return { status: "interrupted", error: "no_response", message: MESSAGES.timeout, totals: ctx.totals };
  }
  return confirmIssued(n, ctx, null);
}

/** After the close: what the counter says happened. */
function confirmIssued(n, ctx, reviewReason) {
  if (n === ctx.N + 1) {
    return reviewReason
      ? { status: "needs_review", docNumber: n, zNumber: ctx.zNumber, totals: ctx.totals, reviewReason }
      : { status: "printed", docNumber: n, zNumber: ctx.zNumber, totals: ctx.totals };
  }
  if (n > ctx.N + 1) {
    return {
      status: "needs_review",
      docNumber: n,
      zNumber: ctx.zNumber,
      totals: ctx.totals,
      reviewReason: "number_jumped",
      message: `La máquina avanzó de ${ctx.N} a ${n}: otro programa imprimió facturas.`,
    };
  }
  return {
    status: "needs_review",
    docNumber: null,
    totals: ctx.totals,
    reviewReason: "number_not_advanced",
    message: "La máquina aceptó la factura pero no avanzó su número. Revisa la máquina.",
  };
}

/** A command failed before the close: cancel the document (never resend). */
async function abortBeforeClose(session, ctx, reason) {
  const message = MESSAGES[reason] ?? MESSAGES.rejected;
  try {
    const st = await session.waitIdle({ maxMs: 20_000 });
    if (!st) return { status: "interrupted", error: "no_response", message: MESSAGES.timeout };
    if (st.docOpen === "fiscal") {
      await ctx.onStep("cancelling", { reason });
      const r = await session.command(CANCEL_COMMAND);
      const after = await session.waitIdle({ maxMs: 30_000, stopOnOpenDocument: !isOk(r) });
      if (!after || after.docOpen === "fiscal") {
        return { status: "interrupted", error: "cancel_failed", message: "No se pudo anular el documento abierto en la máquina." };
      }
    }
    const n = await readNumber(session, ctx.doc);
    if (n === ctx.N) return { status: "not_printed", error: reason, message };
    if (n === ctx.N + 1) return { status: "voided", docNumber: n, zNumber: ctx.zNumber, error: reason, message };
    return {
      status: "needs_review",
      docNumber: null,
      error: reason,
      reviewReason: "number_jumped",
      message: `La máquina avanzó de ${ctx.N} a ${n} sin factura de este cobro.`,
    };
  } catch (e) {
    return { status: "interrupted", error: "no_response", message: `${MESSAGES.timeout} (${e.message})` };
  }
}

/** The close was sent (or is due): finish the document with 0x45 'E'. */
async function finishAfterClose(session, ctx, reason) {
  try {
    const st = await session.waitIdle({ maxMs: 20_000 });
    if (!st) return { status: "interrupted", error: "no_response", message: MESSAGES.timeout, totals: ctx.totals };
    if (st.docOpen === "fiscal") {
      const r = await session.command(FINAL_CLOSE);
      if (!isOk(r)) return { status: "interrupted", error: reason, message: MESSAGES.timeout, totals: ctx.totals };
      await session.waitIdle({ maxMs: 90_000, stopOnOpenDocument: false });
    }
    return confirmIssued(await readNumber(session, ctx.doc), ctx, reason);
  } catch (e) {
    return { status: "interrupted", error: "no_response", message: `${MESSAGES.timeout} (${e.message})`, totals: ctx.totals };
  }
}

/**
 * Resolve a job whose run never finished (bridge restart, link lost).
 * @param {object} session
 * @param {{ step: "body" | "paying" | "cancelling", lastNumber?: number, lastFactura: number,
 *   zCounter: number, totals: object | null, doc?: "factura" | "nota_credito" }} rec
 * @returns {Promise<InvoiceOutcome | null>} null while the machine doesn't answer
 */
export async function recoverInvoice(session, rec) {
  const doc = rec.doc === "nota_credito" ? "nota_credito" : "factura";
  const out = await recoverDocument(session, rec, doc);
  return !out || doc === "factura" || typeof out.message !== "string" ? out : { ...out, message: forDoc(out.message, doc) };
}

async function recoverDocument(session, rec, doc) {
  const st = await session.waitIdle({ maxMs: 15_000 });
  if (!st) return null;
  const ctx = {
    doc,
    N: Number.isSafeInteger(rec.lastNumber) ? rec.lastNumber : rec.lastFactura,
    zNumber: (rec.zCounter ?? 0) + 1,
    totals: rec.totals ?? null,
    onStep: async () => {},
  };
  if (st.docOpen === "fiscal") {
    // Still open: past the close step it is finished, before it cancelled.
    return rec.step === "paying" ? finishAfterClose(session, ctx, "recovered") : abortBeforeClose(session, ctx, "recovered");
  }
  try {
    const n = await readNumber(session, doc, st);
    if (n === ctx.N) return { status: "not_printed", error: "recovered", message: "La factura no llegó a imprimirse." };
    if (n === ctx.N + 1) {
      return rec.step === "paying"
        ? { status: "needs_review", docNumber: n, zNumber: ctx.zNumber, totals: ctx.totals, reviewReason: "recovered" }
        : { status: "voided", docNumber: n, zNumber: ctx.zNumber, error: "recovered", message: "El documento quedó anulado en la máquina." };
    }
    return {
      status: "needs_review",
      docNumber: null,
      totals: ctx.totals,
      reviewReason: "number_jumped",
      message: `La máquina avanzó de ${ctx.N} a ${n} mientras el bridge estaba fuera.`,
    };
  } catch {
    return null;
  }
}

// ── safe operations (fine on a fiscalized unit) ─────────────────────────

/**
 * Reads only: status, serial + RIF, firmware, IVA rates, NC counter. The
 * firmware (0x17) and configuration (0x4D) queries exist on the RIGAZSA
 * only: either answering makes it one.
 */
export async function probePnp(session) {
  const status = await session.status();
  if (!status) return { ok: false, error: "no_response", message: MESSAGES.no_response };
  let serial;
  try {
    serial = parseSerial(okFields(await session.read(CMD.SERIAL)));
  } catch (e) {
    return { ok: false, error: "no_response", message: `La máquina no respondió sus datos (${e.message}).`, status };
  }
  let firmware = null;
  let rates = null;
  let lastNotaCredito = null;
  try {
    const r = await session.read(CMD.FIRMWARE, [], { attempts: 1 });
    if (r.ok) firmware = parseFirmware(r.fields);
  } catch {}
  try {
    const r = await session.read(CMD.CONFIG, ["N"], { attempts: 2 });
    if (r.ok) rates = parseConfigRates(r.fields);
  } catch {}
  try {
    const r = await session.read(CMD.STATUS, ["T"], { attempts: 2 });
    if (r.ok) lastNotaCredito = parseLastCreditNote(r.fields);
  } catch {}
  const model = firmware || rates ? "RIGAZSA" : "PNP";
  return { ok: true, status, model, serial, firmware, rates, lastNotaCredito };
}

/** Documento no fiscal (the machine adds its own header and marks). */
export async function printNoFiscal(session, lines) {
  const st = await idleClosingNoFiscal(session, 15_000);
  if (!st) return { ok: false, error: "no_response", message: MESSAGES.no_response };
  if (!st.ready) return { ok: false, error: st.error ?? "not_ready", message: st.message ?? MESSAGES.document_open };
  for (const c of noFiscalCommands(lines)) {
    const r = await session.command(c);
    if (!isOk(r)) {
      if (c.cmd !== CMD.NF_CLOSE) await session.command(NF_CLOSE_COMMAND);
      return { ok: false, error: failure(r).reason, message: "La máquina rechazó el documento de prueba." };
    }
  }
  await session.waitIdle({ maxMs: 30_000, stopOnOpenDocument: false });
  return { ok: true };
}

/** Reporte X (current day, changes nothing). */
export async function printReportX(session) {
  const st = await idleClosingNoFiscal(session, 15_000);
  if (!st) return { ok: false, error: "no_response", message: MESSAGES.no_response };
  if (!st.ready) return { ok: false, error: st.error ?? "not_ready", message: st.message ?? MESSAGES.document_open };
  let r;
  for (const c of reportVariants(REPORT_X)) {
    r = await session.command(c);
    // An ERROR reply means it didn't run: the other form is safe to try.
    if (isOk(r) || !(r && typeof r === "object" && r.error)) break;
  }
  if (!isOk(r)) return { ok: false, error: failure(r).reason, message: "La máquina rechazó el Reporte X." };
  await session.waitIdle({ maxMs: 60_000, stopOnOpenDocument: false });
  return { ok: true };
}
