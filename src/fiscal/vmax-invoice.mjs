// VMAX fiscal protocol — the factura run, recovery, probe and reports, for
// Elepos' VMAX4 machines. Pure over a VMAX session: no disk, no network —
// the host journals through the hooks, exactly as for the HKA and PNP runs,
// and gets back the same InvoiceOutcome.
//
// NOT YET TRIED ON A MACHINE (2026-12-29): written from Elepos' manuals and
// run against vmax-simulator.mjs only. VMAX_MODELS keeps it from printing
// facturas until one confirms it, but for VMAX_TRIAL_REGISTROS; the checklist is in
// docs/plans/2026-12-29-fiscal-vmax-design.md.
//
// Sequence:
//   status (idle) → '"' serial → Y0 RIF, rates → Y3 counters → Y1 last Z
//   → [journal: body] → 'L' open: it must take number N+1 → 'V' address and
//     comment → 'V' + 0xC2 items (NC: 0xC3), each one counted
//   → 'K' the machine's figures must match the plan
//   → [journal: paying] → 0xC4 subtotal → 0xC8 one payment → 'V' footer
//   → 0xD0 close → status idle → the counter moved by exactly one.
//
// The subtotal is the point of no return: 'Q' cancels only before it. So
// everything that can be wrong is checked with 'K', which prints nothing,
// while the document can still be cancelled. When a command fails:
//   * before the subtotal: 'Q' ([journal: cancelling] first) — the open took
//     the number, so it is spent;
//   * from the subtotal on: the document is finished (finishDocument), never
//     cancelled. The machine's own state says what is missing.
// Never resend a command that changes the machine.
//
// Money: prices exclude IVA on a machine set up so (Y0's tax method '0'),
// and lines go net as for PNP. One set up the other way is refused: the
// manual doesn't say whether 'K' answers with or without the IVA then, and
// a check that can't tell 100 from 116 is no check.

import { netBaseFor, spread, taxOnBase, totalTolerance } from "./hka-invoice.mjs";
import {
  CANCEL_COMMAND,
  CLOSE_COMMAND,
  CMD,
  NF_CLOSE_COMMAND,
  NF_OPEN_COMMAND,
  REPORT_KINDS,
  REPORT_X_COMMAND,
  REPORT_Z_COMMAND,
  SUBTOTAL_COMMAND,
  addressCommands,
  bs,
  commentCommands,
  footerCommands,
  itemCommands,
  noFiscalLine,
  openCommand,
  payCommand,
} from "./vmax-commands.mjs";
import {
  STATE,
  normalizeRif,
  parseCloseNumber,
  parseCounters,
  parseDocInfo,
  parseFeatures,
  parseInfo,
  parseItemCount,
  parseLastZ,
  parseOpenNumber,
  parseSerial,
  parseSubtotal,
} from "./vmax-parse.mjs";

/**
 * Machines this driver knows. Only a `supported` one can be saved and print
 * facturas. VMAX4 turns true once the hardware checklist passes.
 */
export const VMAX_MODELS = Object.freeze({
  VMAX4: { code: "VMAX4", name: "VMAX (Elepos)", supported: false },
  // Refuses the commands that answer with data: there is no way to check a
  // line or the number of a factura on it the way this run does.
  VMAX2: { code: "VMAX2", name: "VMAX anterior (Elepos, VMAX2)", supported: false },
});

/**
 * The one machine the driver may be tried on in production before VMAX4 is
 * supported (the founder's call, 2026-12-29). Every other VMAX stays locked.
 * Empty this once the checklist passes, or to stop the trial.
 */
export const VMAX_TRIAL_REGISTROS = new Set(["TIU2400152"]);

export function vmaxModel(code) {
  return VMAX_MODELS[String(code ?? "").toUpperCase()] ?? { code: String(code ?? ""), name: "VMAX sin identificar", supported: false };
}

/** @typedef {import("./hka-invoice.mjs").InvoiceOutcome} InvoiceOutcome */

const MESSAGES = {
  no_response: "La máquina fiscal no responde. Revisa que esté encendida y conectada al bridge.",
  document_open: "La máquina fiscal tiene un documento abierto. Espera a que el bridge lo resuelva y reintenta.",
  rejected: "La máquina fiscal rechazó la factura.",
  open_rejected: "La máquina fiscal no aceptó abrir la factura. Revisa el papel y si pide un Reporte Z.",
  timeout: "La máquina fiscal dejó de responder mientras imprimía la factura.",
  total_mismatch: "El total de la máquina no cuadró con el cobro: la factura se anuló en la máquina.",
  number_mismatch: "La máquina abrió la factura con un número inesperado: se anuló en la máquina.",
  journal: "El bridge no pudo guardar el registro de la factura: se anuló en la máquina.",
  recovered: "La factura quedó a medias (el bridge o la máquina se reiniciaron) y se resolvió en la máquina.",
  tax_included:
    "Esta máquina fiscal está configurada con el IVA incluido en los precios y así todavía no se puede facturar en ella. Llama a soporte.",
};

/** @returns {"factura" | "nota_credito"} */
const docOf = (plan) => (plan?.doc === "nota_credito" ? "nota_credito" : "factura");

function forDoc(out, doc) {
  if (!out || doc !== "nota_credito" || typeof out.message !== "string") return out;
  return { ...out, message: out.message.replaceAll("facturas", "notas de crédito").replaceAll("factura", "nota de crédito") };
}

function blocked(error, message) {
  return { status: "blocked", error, message: message ?? MESSAGES[error] ?? "La máquina fiscal no está lista." };
}

const isOk = (r) => r !== "timeout" && r.ok;
const isRefused = (r) => r !== "timeout" && !r.ok;
const failure = (r) => (isRefused(r) ? "rejected" : "timeout");

/** A read that must have data. */
async function mustRead(session, what, cmd, data) {
  const bytes = await session.read(cmd, data);
  if (!bytes) throw new Error(`${what} no disponible`);
  return bytes;
}

const readInfo = async (session) => parseInfo(await mustRead(session, "configuración", CMD.REPORT, REPORT_KINDS.info));
const readCounters = async (session) => parseCounters(await mustRead(session, "contadores", CMD.REPORT, REPORT_KINDS.counters));

/** The registro the machine on this link says it is. */
export async function readRegistro(session) {
  return parseSerial(await mustRead(session, "registro", CMD.SERIAL)).registro;
}

/** The last Reporte Z's number, or null: no factura waits for it. */
async function readLastZ(session) {
  try {
    const bytes = await session.read(CMD.REPORT, REPORT_KINDS.memory, { attempts: 2 });
    return bytes ? parseLastZ(bytes) : null;
  } catch (e) {
    if (session.closed) throw e;
    return null;
  }
}

/**
 * The bill as the machine must receive it: each line's amount net of IVA
 * (exento lines at their own price), and the total it will compute.
 * @param {Array<{ desc: string, qty_milli: number, gross_cents: number, tax?: "G" | "E" }>} items
 * @param {number} totalCents  Σ gross_cents
 * @param {number} bp  the machine's general rate (1600 = 16 %)
 */
export function vmaxLines(items, totalCents, bp) {
  const exempt = items.map((it) => it.tax === "E");
  const exemptGross = items.reduce((s, it, i) => (exempt[i] ? s + it.gross_cents : s), 0);
  const net = spread(
    netBaseFor(totalCents - exemptGross, bp).base,
    items.map((it, i) => (exempt[i] ? 0 : it.gross_cents)),
  );
  let base = 0;
  let exemptCents = 0;
  const lines = items.map((it, i) => {
    // The machine takes no zero: a courtesy line goes at one cent.
    const amountCents = Math.max(1, exempt[i] ? it.gross_cents : net[i]);
    if (exempt[i]) exemptCents += amountCents;
    else base += amountCents;
    return { description: it.desc, qtyMilli: it.qty_milli, amountCents, exempt: exempt[i] };
  });
  return { lines, base, exemptCents, expectedTotal: base + taxOnBase(base, bp) + exemptCents };
}

/** Wait for idle; a documento no fiscal left open (ours, cut short) is
 *  closed first — it has no fiscal effect and would block every factura. */
async function idleClosingNoFiscal(session, maxMs) {
  let st = await session.waitIdle({ maxMs });
  if (st?.docOpen === "nonfiscal") {
    await closeNoFiscal(session);
    st = await session.waitIdle({ maxMs });
  }
  return st;
}

/** The machine closes one only after a line («sólo después de Imprimir una
 *  línea»): refused, it gets one. */
async function closeNoFiscal(session) {
  const r = await session.command(NF_CLOSE_COMMAND);
  if (!isRefused(r)) return r;
  await session.command({ cmd: CMD.TEXT, data: "-", kind: "print" });
  return session.command(NF_CLOSE_COMMAND);
}

// ── the run ─────────────────────────────────────────────────────────────

/**
 * @param {ReturnType<typeof import("./vmax-session.mjs").createVmaxSession>} session
 * @param {any} plan  the same plan the HKA run takes (fiscal-plan.mjs)
 * @param {{ onStep?: (step: "body" | "paying" | "cancelling", data: object) => Promise<void> | void,
 *   log?: (...a: unknown[]) => void }} [hooks]
 * @returns {Promise<InvoiceOutcome>}
 */
export async function runInvoice(session, plan, hooks = {}) {
  const doc = docOf(plan);
  return forDoc(await runDocument(session, plan, doc, hooks), doc);
}

async function runDocument(session, plan, doc, hooks) {
  const onStep = hooks.onStep ?? (() => {});
  const log = hooks.log ?? (() => {});

  // 1. Preflight — nothing reaches a document until all of it passes.
  const st = await idleClosingNoFiscal(session, 15_000);
  if (!st) return blocked("no_response");
  if (st.docOpen !== "none") return blocked("document_open");
  if (!st.ready) return blocked(st.error ?? "not_ready", st.message ?? undefined);

  let registro;
  let info;
  let N;
  let z;
  try {
    registro = await readRegistro(session);
    info = await readInfo(session);
    N = (await readCounters(session))[doc];
    z = await readLastZ(session);
  } catch (e) {
    if (session.closed) throw e;
    return blocked("no_response", `La máquina fiscal no respondió sus datos (${e.message}).`);
  }
  if (registro !== String(plan.registro).trim().toUpperCase()) {
    return blocked("wrong_machine", `La máquina conectada es ${registro}, no ${plan.registro}.`);
  }
  if (normalizeRif(info.rif) !== normalizeRif(plan.rif)) {
    return blocked("wrong_rif", `El RIF de la máquina (${info.rif || "sin fiscalizar"}) no es el del restaurante (${plan.rif}).`);
  }
  if (info.taxIncluded || st.taxIncluded) return blocked("tax_included");
  if (info.decimals !== 2) return blocked("not_ready", `La máquina fiscal trabaja con ${info.decimals} decimales y debe ser con 2. Llama a soporte.`);
  const bp = info.rates.general;
  if (bp <= 0) return blocked("not_ready", "La máquina fiscal no tiene la tasa general de IVA. Llama al servicio técnico.");

  let bill;
  let open;
  let header;
  let items;
  let footer;
  let pay;
  try {
    bill = vmaxLines(plan.items, plan.total_cents, bp);
    open = openCommand(plan.customer, doc === "nota_credito" ? plan.credit : null);
    header = [...addressCommands(plan.customer), ...(doc === "factura" ? commentCommands(plan.comments) : [])];
    items = bill.lines.map((l) => itemCommands({ ...l, refund: doc === "nota_credito" }));
    footer = footerCommands(plan.footer);
    pay = (cents) => payCommand(plan.payments, cents);
    pay(bill.expectedTotal);
  } catch (e) {
    return blocked("invalid_plan", `No se pudo preparar la factura: ${e.message}`);
  }

  const ctx = { doc, N, zNumber: z === null ? null : z + 1, totals: null, onStep, pay };
  try {
    await onStep("body", {
      doc,
      lastNumber: N,
      lastFactura: N,
      zCounter: z ?? 0,
      flag21: null,
      flag50: 0,
      // Type 2 = prices without IVA, in the HKA journal's terms.
      rate: { type: 2, bp },
    });
  } catch {
    return blocked("journal", "El bridge no pudo guardar el registro de la factura. Revisa el disco de la PC.");
  }

  // 2. Open: the number it takes must be the next one.
  const opened = await session.command(open);
  if (!isOk(opened)) return abortBeforeSubtotal(session, ctx, isRefused(opened) ? "open_rejected" : "timeout");
  const number = opened.data ? parseOpenNumber(opened.data) : null;
  if (number !== null && number !== N + 1) {
    log(`fiscal: la máquina abrió el número ${number}, se esperaba ${N + 1}`);
    return abortBeforeSubtotal(session, ctx, "number_mismatch");
  }

  // 3. Body. A refused text line didn't print: the document goes on without
  // the rest of them, and the items say the name instead.
  let textRefused = false;
  const printText = async (cmds) => {
    for (const c of cmds) {
      if (textRefused) return true;
      const r = await session.command(c);
      if (r === "timeout") return false;
      if (!r.ok) textRefused = true;
    }
    return true;
  };
  if (!(await printText(header))) return abortBeforeSubtotal(session, ctx, "timeout");
  for (let i = 0; i < items.length; i++) {
    if (!(await printText(items[i].text))) return abortBeforeSubtotal(session, ctx, "timeout");
    const r = await session.command(textRefused && items[i].text.length > 0 ? items[i].nameOnly : items[i].item);
    if (!isOk(r)) return abortBeforeSubtotal(session, ctx, failure(r));
    const count = r.data ? parseItemCount(r.data) : null;
    if (count !== null && count !== i + 1) {
      log(`fiscal: la máquina cuenta ${count} ítems, van ${i + 1}`);
      return abortBeforeSubtotal(session, ctx, "rejected");
    }
  }

  // 4. The machine's own figures, while the document can still be cancelled.
  let fig;
  try {
    fig = parseDocInfo(await mustRead(session, "totales", CMD.INFO));
  } catch (e) {
    if (session.closed) throw e;
    log(`fiscal: ${e.message}`);
    return abortBeforeSubtotal(session, ctx, "timeout");
  }
  if (fig.number !== N + 1) {
    log(`fiscal: el documento abierto es el ${fig.number}, se esperaba ${N + 1}`);
    return abortBeforeSubtotal(session, ctx, "number_mismatch");
  }
  const machineTotal = fig.baseCents + taxOnBase(fig.baseCents, bp) + fig.exemptCents;
  const agrees =
    fig.items === items.length && fig.otherCents === 0 && Math.abs(machineTotal - plan.total_cents) <= totalTolerance(plan.total_cents);
  if (!agrees) {
    log(`fiscal: la máquina lleva ${machineTotal} en ${fig.items} ítems ≠ plan ${plan.total_cents} en ${items.length} [${fig.raw.join("|")}]`);
    const out = await abortBeforeSubtotal(session, ctx, "total_mismatch");
    return {
      ...out,
      mismatch: {
        machine_due_cents: machineTotal,
        machine_base_cents: fig.baseCents,
        machine_tax_cents: machineTotal - fig.baseCents - fig.exemptCents,
        plan_total_cents: plan.total_cents,
        expected_cents: bill.expectedTotal,
        tax_type: 2,
        rate_bp: bp,
        raw: fig.raw,
      },
      ...(out.error === "total_mismatch"
        ? { message: `${out.message} (máquina Bs ${bs(machineTotal)}, cobro Bs ${bs(plan.total_cents)})` }
        : {}),
    };
  }
  ctx.totals = {
    total_cents: machineTotal,
    base_cents: fig.baseCents,
    tax_cents: machineTotal - fig.baseCents - fig.exemptCents,
    exempt_cents: fig.exemptCents,
    rate_bp: bp,
  };

  // 5. The point of no return.
  try {
    await onStep("paying", { totals: ctx.totals });
  } catch {
    return abortBeforeSubtotal(session, ctx, "journal");
  }
  const sub = await session.command(SUBTOTAL_COMMAND);
  if (!isOk(sub)) return finishDocument(session, ctx, "close_failed");
  let review = null;
  if (sub.data) {
    try {
      const s = parseSubtotal(sub.data);
      ctx.totals = { total_cents: s.totalCents, base_cents: s.baseCents, tax_cents: s.taxCents, exempt_cents: s.exemptCents, rate_bp: bp };
    } catch (e) {
      log(`fiscal: subtotal ilegible (${e.message})`);
    }
    // Too late to cancel: it prints, and someone looks at it.
    if (Math.abs(ctx.totals.total_cents - plan.total_cents) > totalTolerance(plan.total_cents)) {
      log(`fiscal: subtotal ${ctx.totals.total_cents} ≠ plan ${plan.total_cents}`);
      review = "direct_total_mismatch";
    }
  }
  if (!isOk(await session.command(pay(ctx.totals.total_cents)))) return finishDocument(session, ctx, "payment_failed");
  for (const c of footer) {
    const r = await session.command(c);
    if (isOk(r)) continue;
    log("fiscal: línea de pie no impresa");
    break;
  }
  const close = await session.command(CLOSE_COMMAND);
  if (!isOk(close)) return finishDocument(session, ctx, "close_failed");
  const closedAs = close.data ? parseCloseNumber(close.data) : null;

  // 6. Confirm: idle again, and the counter moved by exactly one.
  const idle = await session.waitIdle({ maxMs: 90_000, stopOnOpenDocument: false });
  if (!idle || idle.docOpen !== "none") return finishDocument(session, ctx, "close_failed");
  try {
    return confirmIssued((await readCounters(session))[doc], ctx, review);
  } catch (e) {
    if (session.closed) throw e;
    // Closed and answered with its number: trust that over a failed read.
    if (closedAs === N + 1) return confirmIssued(closedAs, ctx, review);
    return { status: "interrupted", error: "no_response", message: MESSAGES.timeout, totals: ctx.totals };
  }
}

/** After the close: what the counter says happened. */
function confirmIssued(n, ctx, reviewReason) {
  const base = { zNumber: ctx.zNumber, totals: ctx.totals };
  if (n === ctx.N + 1) {
    return reviewReason ? { status: "needs_review", docNumber: n, ...base, reviewReason } : { status: "printed", docNumber: n, ...base };
  }
  if (n > ctx.N + 1) {
    return {
      status: "needs_review",
      docNumber: n,
      ...base,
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

/** A command failed before the subtotal: cancel the document. */
async function abortBeforeSubtotal(session, ctx, reason) {
  const message = MESSAGES[reason] ?? MESSAGES.rejected;
  try {
    const st = await session.waitIdle({ maxMs: 20_000 });
    if (!st) return { status: "interrupted", error: "no_response", message: MESSAGES.timeout };
    if (st.docOpen === "fiscal") {
      // Past the subtotal already (a lost answer): only finishing is left.
      if (!st.cancellable) return finishDocument(session, ctx, reason);
      await ctx.onStep("cancelling", { reason });
      const r = await session.command(CANCEL_COMMAND);
      const after = await session.waitIdle({ maxMs: 30_000, stopOnOpenDocument: !isOk(r) });
      if (!after || after.docOpen === "fiscal") {
        return { status: "interrupted", error: "cancel_failed", message: "No se pudo anular el documento abierto en la máquina." };
      }
    }
    const n = (await readCounters(session))[ctx.doc];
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

/**
 * The document is past the check: bring it to its end, one missing step at
 * a time, as the machine's state tells. Each step goes out once; a machine
 * that doesn't move on is left for recovery.
 */
async function finishDocument(session, ctx, reason) {
  const interrupted = (error, detail = "") => ({
    status: "interrupted",
    error,
    message: detail ? `${MESSAGES.timeout} (${detail})` : MESSAGES.timeout,
    totals: ctx.totals,
  });
  try {
    const done = new Set();
    for (;;) {
      const st = await session.waitIdle({ maxMs: 20_000 });
      if (!st) return interrupted("no_response");
      if (st.docOpen !== "fiscal") break;
      const step = st.cancellable ? "subtotal" : st.state === STATE.SUBTOTAL || (st.state === STATE.PAYMENT && !st.paid) ? "pay" : "close";
      if (done.has(step)) return interrupted(reason);
      done.add(step);
      if (step === "pay" && !ctx.totals) return interrupted("no_totals");
      const command = step === "subtotal" ? SUBTOTAL_COMMAND : step === "pay" ? ctx.pay(ctx.totals.total_cents) : CLOSE_COMMAND;
      const r = await session.command(command);
      if (step === "subtotal" && isOk(r) && r.data) {
        const s = parseSubtotal(r.data);
        ctx.totals = { ...ctx.totals, total_cents: s.totalCents, base_cents: s.baseCents, tax_cents: s.taxCents, exempt_cents: s.exemptCents };
      }
      if (step === "close" && isOk(r)) await session.waitIdle({ maxMs: 90_000, stopOnOpenDocument: false });
    }
    return confirmIssued((await readCounters(session))[ctx.doc], ctx, reason);
  } catch (e) {
    return interrupted("no_response", e.message);
  }
}

/**
 * Resolve a job whose run never finished (bridge restart, link lost).
 * @param {ReturnType<typeof import("./vmax-session.mjs").createVmaxSession>} session
 * @param {{ step: "body" | "paying" | "cancelling", lastNumber?: number, lastFactura: number,
 *   zCounter: number, totals: any, doc?: "factura" | "nota_credito", finalCode?: string }} rec
 * @returns {Promise<InvoiceOutcome | null>} null while the machine doesn't answer
 */
export async function recoverInvoice(session, rec) {
  const doc = docOf(rec);
  const st = await session.waitIdle({ maxMs: 15_000 });
  if (!st) return null;
  const ctx = {
    doc,
    N: Number.isSafeInteger(rec.lastNumber) ? rec.lastNumber : rec.lastFactura,
    zNumber: rec.zCounter ? rec.zCounter + 1 : null,
    totals: rec.totals ?? null,
    onStep: async () => {},
    pay: (cents) => payCommand(rec.finalCode ? [{ code: rec.finalCode }] : [], cents),
  };
  if (st.docOpen === "fiscal") {
    // Checked already ("paying"): finish it. Before that: cancel it.
    return forDoc(await (rec.step === "paying" ? finishDocument : abortBeforeSubtotal)(session, ctx, "recovered"), doc);
  }
  let n;
  try {
    n = (await readCounters(session))[doc];
  } catch {
    return null;
  }
  if (n === ctx.N) return forDoc({ status: "not_printed", error: "recovered", message: "La factura no llegó a imprimirse." }, doc);
  if (n === ctx.N + 1) {
    return forDoc(
      rec.step === "paying"
        ? { status: "needs_review", docNumber: n, zNumber: ctx.zNumber, totals: ctx.totals, reviewReason: "recovered" }
        : { status: "voided", docNumber: n, zNumber: ctx.zNumber, error: "recovered", message: "El documento quedó anulado en la máquina." },
      doc,
    );
  }
  return {
    status: "needs_review",
    docNumber: null,
    totals: ctx.totals,
    reviewReason: "number_jumped",
    message: `La máquina avanzó de ${ctx.N} a ${n} mientras el bridge estaba fuera.`,
  };
}

// ── safe operations (fine on a fiscalized unit) ─────────────────────────

/** Reads only. A machine that has a VMAX's status but refuses '"' is the
 *  older VMAX2: Y0 still says which one it is. */
export async function probeVmax(session) {
  const status = await session.status({ attempts: 2 });
  if (!status) return { ok: false, error: "no_response", message: MESSAGES.no_response };
  try {
    const serial = await session.read(CMD.SERIAL);
    const info = await readInfo(session);
    const optional = async (read) => {
      try {
        return await read();
      } catch (e) {
        if (session.closed) throw e;
        return null;
      }
    };
    const features = await optional(async () => {
      const bytes = await session.read(CMD.FEATURES, "", { attempts: 1 });
      return bytes ? parseFeatures(bytes) : null;
    });
    const counters = await optional(() => readCounters(session));
    return {
      ok: true,
      status,
      model: serial ? "VMAX4" : "VMAX2",
      registro: serial ? parseSerial(serial).registro : info.registro,
      info,
      features,
      counters,
      lastZ: await readLastZ(session),
    };
  } catch (e) {
    return { ok: false, error: "no_response", message: `La máquina no respondió sus datos (${e.message}).`, status };
  }
}

function notReady(st) {
  if (!st) return { ok: false, error: "no_response", message: MESSAGES.no_response };
  if (!st.ready) return { ok: false, error: st.error ?? "not_ready", message: st.message ?? MESSAGES.document_open };
  return null;
}

/** Documento no fiscal (the machine adds its own header and marks). */
export async function printNoFiscal(session, lines) {
  const problem = notReady(await idleClosingNoFiscal(session, 15_000));
  if (problem) return problem;
  const refused = (r) => ({ ok: false, error: failure(r), message: "La máquina rechazó el documento de prueba." });
  const opened = await session.command(NF_OPEN_COMMAND);
  if (!isOk(opened)) return refused(opened);
  for (const l of lines ?? []) {
    const c = noFiscalLine(l);
    const r = c ? await session.command(c) : null;
    if (r && !isOk(r)) {
      await closeNoFiscal(session);
      return refused(r);
    }
  }
  const closed = await closeNoFiscal(session);
  if (!isOk(closed)) return refused(closed);
  await session.waitIdle({ maxMs: 30_000, stopOnOpenDocument: false });
  return { ok: true };
}

/** Reporte X (current day, changes nothing). */
export async function printReportX(session) {
  const st = await idleClosingNoFiscal(session, 15_000);
  const problem = notReady(st);
  if (problem) return problem;
  const r = await session.command(REPORT_X_COMMAND);
  if (!isOk(r)) {
    // «Debe haber iniciado la jornada fiscal»: the first sale opens it.
    const message = st.dayOpen
      ? "La máquina rechazó el Reporte X."
      : "La máquina rechazó el Reporte X: todavía no hay ventas desde el último Reporte Z.";
    return { ok: false, error: failure(r), message };
  }
  await session.waitIdle({ maxMs: 60_000, stopOnOpenDocument: false });
  return { ok: true };
}

// ── Reporte Z (closes the fiscal day: never on a test unit) ─────────────

const Z_DOCUMENT_OPEN = "La máquina fiscal tiene un documento abierto. Ciérralo antes de sacar el Reporte Z.";
/** The Z went out and its end is unknown: it may be on paper. */
const Z_UNCONFIRMED = "La máquina no confirmó el Reporte Z. Revisa si lo imprimió antes de repetirlo.";

/**
 * Reporte Z: closes the fiscal day, for good. A machine that demands one
 * accepts it although it refuses every other document. The one place that
 * passes `reportZ`, and the command goes out ONCE: an answer that never came
 * is waited out and read from the last Z's number, never retried. (A machine
 * switched off halfway prints it again by itself when it comes back.)
 * @returns {Promise<{ ok: true, zNumber: number | null } | { ok: false, error: string, message: string }>}
 */
export async function printReportZ(session) {
  const st = await idleClosingNoFiscal(session, 15_000);
  if (!st) return { ok: false, error: "no_response", message: MESSAGES.no_response };
  if (st.docOpen !== "none") return { ok: false, error: "document_open", message: Z_DOCUMENT_OPEN };
  if (!st.ready && st.error !== "z_required") {
    return { ok: false, error: st.error ?? "not_ready", message: st.message ?? "La máquina fiscal no está lista." };
  }
  const before = await readLastZ(session);
  const r = await session.command(REPORT_Z_COMMAND, { reportZ: true });
  if (isRefused(r)) {
    // «Debe haber iniciado la jornada fiscal», and never two on one date.
    const message = st.dayOpen
      ? "La máquina rechazó el Reporte Z. No acepta dos en la misma fecha: revisa si el de hoy ya salió."
      : "La máquina rechazó el Reporte Z: todavía no hay ventas desde el último.";
    return { ok: false, error: "nak", message };
  }
  // The answer comes once it is done, with its number. None at all can still
  // mean it is printing: wait it out and look at the number.
  const idle = await session.waitIdle({ maxMs: 120_000, stopOnOpenDocument: false });
  if (r !== "timeout") {
    const number = r.data ? parseLastZ(r.data) : null;
    return { ok: true, zNumber: number ?? (await readLastZ(session)) };
  }
  const after = idle ? await readLastZ(session) : null;
  if (before === null || after === null) return { ok: false, error: "timeout", message: Z_UNCONFIRMED };
  if (after === before) return { ok: false, error: "timeout", message: "La máquina no imprimió el Reporte Z." };
  return { ok: true, zNumber: after };
}
