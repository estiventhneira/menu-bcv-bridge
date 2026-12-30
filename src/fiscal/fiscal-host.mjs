// Máquina fiscal host (bridge 0.9.0) — what the /lan/v1/fiscal/* routes do.
//
// The bridge PC holds the machine's COM port; every staff device on the
// restaurant WiFi issues facturas through it (design 2026-10-07). This
// module owns:
//   * machines: COM port ↔ registro ↔ restaurant, persisted in config.json
//     (`fiscal_machines`) through the injected save callback
//   * one queue per machine (one conversation at a time, TFHKA's rule); the
//     port opens on demand and closes after a minute idle so other software
//     can use it in between
//   * factura jobs: verified plans (index.mjs checks the signature) run
//     through hka-invoice.mjs, journaled at every step, deduplicated by job
//     key AND by order — two tablets can't invoice one order twice
//   * recovery of jobs cut short (boot, before the next job, every 2 min)
//   * probe / connect / test DNF / Reporte X for the settings screen
//   * 0.9.12: Reporte Z (reportZ) — closes the machine's fiscal day. One
//     run per machine answers every request for it, and a request is never
//     run twice (see reportZ)
//   * 0.9.13: a copy of one factura (copy), from the machine's own memory —
//     HKA machines only for now
//   * 0.9.6: notas de crédito (creditNote) — the same job machinery, held
//     per factura instead of per order; a printed NC releases the factura's
//     job so the order can be invoiced again
//   * 0.9.8: two protocols (fiscal-drivers.mjs) — HKA (ACLAS PP9-PLUS) and
//     PNP (NetSoft RIGAZSA). Each machine keeps its `protocol`; a probe of a
//     new port tries HKA, then PNP, with each one's line settings
//   * a third protocol, VMAX (Elepos), written from its manual: «Probar»
//     names the machine, but it is neither saved nor printed on until one
//     passes the hardware checklist (needsHardwareTest, isTrialMachine)
//
// Plans are trusted here (index.mjs verified them). Results are signed with
// the injected signer so the app can tell a real machine number from a
// typed one.

import { PROTOCOLS, driverFor, isTrialMachine, needsHardwareTest, protocolOf } from "./fiscal-drivers.mjs";
import { normalizeRif } from "./hka-parse.mjs";

const IDLE_CLOSE_MS = 60_000;
const RECOVERY_INTERVAL_MS = 2 * 60_000;
/** How long an invoice request waits for the machine before answering
 *  in_progress (the device then polls /lan/v1/fiscal/job). */
export const INVOICE_WAIT_MS = 25_000;

/** After a Reporte Z printed, another one on the same machine is refused
 *  for this long: a second device closing the same day would burn a Z of
 *  the fiscal memory on an empty day. */
export const Z_REPEAT_GUARD_MS = 2 * 60_000;

/** What a locked machine answers (needsHardwareTest). */
const MODEL_LOCKED = "Todavía no se puede usar este modelo de máquina fiscal desde aquí.";

const REGISTRO_RE = /^[A-Za-z0-9]{3,16}$/;

/**
 * @param {unknown} list raw `fiscal_machines` from config.json
 * @returns {Array<{ restaurant_id: string, port: string, registro: string, rif: string, model: string,
 *   protocol: "hka" | "pnp" | "vmax", connected_at: string | null }>}
 */
export function parseFiscalMachines(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list) {
    if (!m || typeof m.restaurant_id !== "string" || typeof m.port !== "string" || !m.port) continue;
    if (typeof m.registro !== "string" || !REGISTRO_RE.test(m.registro)) continue;
    out.push({
      restaurant_id: m.restaurant_id,
      port: m.port,
      registro: m.registro.toUpperCase(),
      rif: typeof m.rif === "string" ? m.rif : "",
      model: typeof m.model === "string" ? m.model : "",
      protocol: protocolOf(m.protocol),
      connected_at: typeof m.connected_at === "string" ? m.connected_at : null,
    });
  }
  return out;
}

function within(promise, ms) {
  return Promise.race([promise, new Promise((r) => setTimeout(() => r(undefined), ms))]);
}

/**
 * @param {{
 *   machines: ReturnType<typeof parseFiscalMachines>,
 *   saveMachines: (list: ReturnType<typeof parseFiscalMachines>) => void,
 *   openLink: (port: string, opts: { protocol: "hka" | "pnp" | "vmax" }) => Promise<import("./hka-session.mjs").SerialLink>,
 *   listPorts: () => Promise<Array<{ path: string, name: string, vid: string | null, pid: string | null }>>,
 *   journal: ReturnType<typeof import("./fiscal-journal.mjs").createFiscalJournal>,
 *   signResult: (bridgeTokenId: string, payload: object) => string | null,
 *   log?: (...a: unknown[]) => void,
 *   now?: () => number,
 *   sessionOptions?: object,
 *   invoiceWaitMs?: number,
 *   idleCloseMs?: number,
 *   recoveryIntervalMs?: number,
 *   allowUnverified?: (port: string) => boolean,
 * }} deps
 *   allowUnverified: may a machine whose driver no real unit has confirmed
 *   be saved and printed on at this port? Default: never.
 *   journal.flush (optional): awaited after every save a recovery depends on.
 *   The bridge's journal fsyncs inside save and has none; a journal that
 *   persists asynchronously (the app's direct connection, IndexedDB) returns
 *   the pending write, so no command goes out before its record is durable.
 *   recoveryIntervalMs: 0 = no timer, the caller runs recover() itself.
 */
export function createFiscalHost(deps) {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => Date.now());
  const journal = deps.journal;
  const invoiceWaitMs = deps.invoiceWaitMs ?? INVOICE_WAIT_MS;
  const idleCloseMs = deps.idleCloseMs ?? IDLE_CLOSE_MS;
  const recoveryIntervalMs = deps.recoveryIntervalMs ?? RECOVERY_INTERVAL_MS;
  const locked = (m) =>
    needsHardwareTest(m.protocol, m.model) && !isTrialMachine(m.protocol, m.model, m.registro) && deps.allowUnverified?.(m.port) !== true;
  const flush = async () => {
    await journal.flush?.();
  };

  /** registro → runtime */
  const runtimes = new Map();
  let machines = deps.machines.slice();

  function runtimeFor(m) {
    let rt = runtimes.get(m.registro);
    if (!rt) {
      rt = { queue: Promise.resolve(), session: null, port: m.port, protocol: null, dialect: null, idleTimer: null, last: null, busy: false };
      runtimes.set(m.registro, rt);
    }
    return rt;
  }

  function findMachine(restaurantId, registro) {
    const reg = String(registro ?? "").toUpperCase();
    return machines.find((m) => m.restaurant_id === restaurantId && m.registro === reg) ?? null;
  }

  async function closeSession(rt) {
    clearTimeout(rt.idleTimer);
    rt.idleTimer = null;
    const s = rt.session;
    rt.session = null;
    if (s) {
      try {
        await s.close();
      } catch {}
    }
  }

  async function ensureSession(m, rt) {
    const protocol = protocolOf(m.protocol);
    // The saved model picks the PNP dialect, and with it how the session
    // reads the status words.
    const driver = driverFor(protocol, m.model);
    const dialect = driver.dialect ?? null;
    if (rt.session && !rt.session.closed && rt.port === m.port && rt.protocol === protocol && rt.dialect === dialect) {
      return rt.session;
    }
    if (rt.session) await closeSession(rt);
    rt.port = m.port;
    rt.protocol = protocol;
    rt.dialect = dialect;
    // Each protocol has its own line settings: the port opens for one.
    const link = await deps.openLink(m.port, { protocol });
    rt.session = driver.createSession(link, { log, ...(deps.sessionOptions ?? {}) });
    return rt.session;
  }

  /**
   * Run `fn(session, driver)` alone on the machine. A port that won't open
   * becomes { portError } instead of a throw.
   */
  function withMachine(m, fn) {
    const rt = runtimeFor(m);
    const run = rt.queue.then(async () => {
      clearTimeout(rt.idleTimer);
      rt.busy = true;
      let session;
      try {
        session = await ensureSession(m, rt);
      } catch (e) {
        rt.busy = false;
        rt.last = { at: now(), ok: false, error: "port_unavailable", message: `No se pudo abrir ${m.port}: ${e.message}` };
        return { portError: rt.last.message };
      }
      try {
        return await fn(session, driverFor(m.protocol, m.model));
      } catch (e) {
        // A link that died mid-conversation: drop it, the next run reopens.
        if (session.closed) await closeSession(rt);
        throw e;
      } finally {
        rt.busy = false;
        clearTimeout(rt.idleTimer);
        rt.idleTimer = setTimeout(() => void closeSession(rt), idleCloseMs);
        rt.idleTimer.unref?.();
      }
    });
    rt.queue = run.then(() => {}, () => {});
    return run;
  }

  // ── results ─────────────────────────────────────────────────────────

  const isCredit = (rec) => rec.doc === "nota_credito";

  function resultPayload(rec) {
    const o = rec.outcome;
    return {
      // v 2 for an NC: an app that only knows facturas refuses it.
      v: isCredit(rec) ? 2 : 1,
      ...(isCredit(rec)
        ? { doc: "nota_credito", credit: { document_id: rec.plan.credit.document_id, reason: rec.plan.credit.reason ?? null } }
        : {}),
      t: rec.t,
      r: rec.r,
      u: rec.u,
      job: rec.job,
      order_id: rec.order_id,
      series_id: rec.series_id,
      registro: rec.registro,
      src: rec.src,
      status: o.status,
      doc_number: o.docNumber,
      z_number: o.zNumber ?? null,
      totals: o.totals ?? null,
      review_reason: o.reviewReason ?? null,
      error: o.error ?? null,
      customer: rec.plan?.customer ?? {},
      at: now(),
      // 0.9.6: when the run started on the machine (epoch ms, this PC's
      // clock) — the document's date, which `at` isn't after a recovery.
      printed_at: rec.started_at ?? rec.created_at ?? null,
    };
  }

  function finish(rec, outcome) {
    rec.outcome = outcome;
    if (outcome.status === "interrupted") {
      rec.state = "started"; // recovery owns it
    } else {
      rec.state = "done";
      const recordable =
        (outcome.status === "printed" || outcome.status === "voided" || outcome.status === "needs_review") &&
        Number.isSafeInteger(outcome.docNumber) &&
        outcome.docNumber > 0;
      rec.result_token = recordable ? deps.signResult(rec.t, resultPayload(rec)) : null;
      if (isCredit(rec) && recordable && outcome.status !== "voided") releaseCredited(rec);
    }
    journal.save(rec);
    const noun = isCredit(rec) ? "nota de crédito" : "factura";
    log(
      `fiscal: ${rec.registro} orden ${rec.plan?.order_number ?? rec.order_id.slice(0, 8)} → ${outcome.status}` +
        `${outcome.docNumber ? ` (${noun} ${outcome.docNumber})` : ""}${outcome.error ? ` [${outcome.error}]` : ""}`,
    );
    return rec;
  }

  /** The NC `ncRec` printed: the factura job it reverses stops holding the order. */
  function releaseCredited(ncRec) {
    const credit = ncRec.plan?.credit ?? {};
    let target = credit.job ? journal.get(credit.job) : null;
    if (target && (target.r !== ncRec.r || isCredit(target))) target = null;
    if (!target) {
      // A factura job without a recorded job key: the order's holder, if it
      // printed exactly the affected number.
      const holder = journal.holderFor(ncRec.r, ncRec.order_id);
      if (
        holder &&
        !isCredit(holder) &&
        holder.outcome?.docNumber === credit.number &&
        holder.registro === String(credit.registro ?? "").toUpperCase()
      ) {
        target = holder;
      }
    }
    if (target && journal.release(target, ncRec.job)) {
      log(`fiscal: la factura ${target.outcome?.docNumber ?? "?"} quedó revertida por la nota de crédito ${ncRec.outcome?.docNumber}`);
    }
  }

  /** What a device sees for a job. */
  function view(rec) {
    if (!rec) return { ok: false, error: "unknown_job" };
    const o = rec.outcome;
    const base = { ok: true, job: rec.job, order_id: rec.order_id, doc: rec.doc ?? "factura" };
    if (rec.state === "accepted") return { ...base, status: "queued" };
    if (rec.state === "started" && (!o || o.status !== "interrupted")) return { ...base, status: "in_progress" };
    return {
      ...base,
      status: o.status,
      doc_number: o.docNumber ?? null,
      z_number: o.zNumber ?? null,
      totals: o.totals ?? null,
      error: o.error ?? null,
      message: o.message ?? null,
      review_reason: o.reviewReason ?? null,
      result: rec.result_token ?? null,
      recorded: !!rec.recorded_at,
    };
  }

  // ── recovery ────────────────────────────────────────────────────────

  async function recoverOn(session, m) {
    const driver = driverFor(m.protocol, m.model);
    for (const rec of journal.inFlight()) {
      if (rec.registro !== m.registro || rec.r !== m.restaurant_id) continue;
      if (rec.state === "accepted") {
        // Queued but never started (restart before its turn): nothing was
        // sent, so it simply never happened.
        finish(rec, { status: "not_printed", error: "restarted", message: "El bridge se reinició antes de imprimir la factura." });
        continue;
      }
      if (!rec.started) {
        // Cut short before the "body" step was journaled, and that record is
        // written before the first command that opens a document: the
        // machine got reads only, so there is nothing to look for on it.
        finish(rec, { status: "not_printed", error: "restarted", message: "La factura no llegó a enviarse a la máquina." });
        continue;
      }
      const started = rec.started;
      const out = await driver.recoverInvoice(session, {
        step: rec.step ?? "body",
        doc: rec.doc ?? "factura",
        lastFactura: started.lastFactura,
        lastNumber: started.lastNumber ?? started.lastFactura,
        zCounter: started.zCounter ?? 0,
        flag50: started.flag50 ?? 0,
        finalCode: rec.plan.payments[rec.plan.payments.length - 1].code,
        totals: rec.totals ?? null,
      });
      if (out) finish(rec, out);
    }
    await flush();
  }

  function pendingFor(m) {
    return journal.inFlight().some((rec) => rec.registro === m.registro && rec.r === m.restaurant_id && rec.state !== "accepted");
  }

  /** Resolve every interrupted job whose machine answers. Never throws. */
  async function recover() {
    for (const m of machines) {
      if (!pendingFor(m)) continue;
      try {
        await withMachine(m, (session) => recoverOn(session, m));
      } catch (e) {
        log(`fiscal: recuperación en ${m.registro} falló: ${e.message}`);
      }
    }
  }

  // ── the factura ─────────────────────────────────────────────────────

  /**
   * A factura (doc "factura", /lan/v1/fiscal/invoice) or a nota de crédito
   * (0.9.6, doc "nota_credito", /lan/v1/fiscal/credit-note).
   * @param {{ t: string, r: string, u: string }} claims  the LAN token's
   * @param {object} plan  verified + validated (validatePlan / validateCreditPlan)
   * @param {"factura" | "nota_credito"} doc
   * @returns {Promise<{ status: number, body: object }>}
   */
  async function submit(claims, plan, doc) {
    const same = journal.get(plan.job);
    if (same) {
      if (same.r !== claims.r || (same.doc ?? "factura") !== doc) return { status: 404, body: { ok: false, error: "unknown_job" } };
      return { status: 200, body: await waitView(same) };
    }
    const m = findMachine(claims.r, plan.registro);
    if (!m) return { status: 404, body: { ok: false, error: "unknown_machine" } };
    if (locked(m)) return { status: 409, body: { ok: false, error: "model_unverified", message: MODEL_LOCKED } };
    // Check and claim in the same tick: no await between them, so two
    // devices racing on one order (or one factura's NC) can't both get through.
    const hold = doc === "nota_credito" ? `nc:${plan.credit.document_id}` : plan.order_id;
    const holder = journal.holderFor(claims.r, hold);
    if (holder) {
      const v = view(holder);
      const inFlight = holder.state !== "done";
      return { status: inFlight ? 200 : 409, body: inFlight ? v : { ...v, ok: false, error: "already_printed" } };
    }
    const rec = journal.save({
      job: plan.job,
      r: claims.r,
      t: plan.t,
      u: plan.u,
      order_id: plan.order_id,
      series_id: plan.series_id,
      registro: m.registro,
      src: plan.src,
      ...(doc === "nota_credito" ? { doc, hold } : {}),
      plan,
      state: "accepted",
      step: null,
      started: null,
      totals: null,
      outcome: null,
      result_token: null,
      recorded_at: null,
      created_at: now(),
    });
    const run = withMachine(m, async (session, driver) => {
      if (pendingFor(m)) await recoverOn(session, m);
      rec.state = "started";
      rec.started_at = now();
      journal.save(rec);
      await flush();
      const outcome = await driver.runInvoice(session, plan, {
        log,
        onStep: async (step, data) => {
          rec.step = step;
          if (step === "body") {
            rec.started = {
              lastFactura: data.lastFactura,
              lastNumber: data.lastNumber ?? data.lastFactura,
              zCounter: data.zCounter,
              flag21: data.flag21,
              flag50: data.flag50,
              taxType: data.rate?.type ?? null,
              rateBp: data.rate?.bp ?? null,
            };
          }
          if (step === "paying") rec.totals = data.totals;
          journal.save(rec); // durable before the next command goes out
          await flush();
        },
      });
      const done = finish(rec, outcome);
      await flush();
      return done;
    }).then(
      async (r) => {
        if (!(r && r.portError)) return r;
        const done = finish(rec, { status: "blocked", error: "port_unavailable", message: r.portError });
        await flush();
        return done;
      },
      async (e) => {
        const done = finish(rec, { status: "interrupted", error: "link", message: `Se perdió la conexión con la máquina (${e.message}).` });
        await flush();
        return done;
      },
    );
    void run;
    return { status: 200, body: await waitView(rec, run) };
  }

  async function waitView(rec, run) {
    if (rec.state === "done") return view(rec);
    await within(run ?? Promise.resolve(), run ? invoiceWaitMs : 0);
    return view(journal.get(rec.job));
  }

  // ── status / setup ──────────────────────────────────────────────────

  function machineSummary(m) {
    const rt = runtimes.get(m.registro);
    return {
      registro: m.registro,
      model: m.model,
      protocol: protocolOf(m.protocol),
      port: m.port,
      busy: !!rt?.busy,
      last: rt?.last ?? null,
    };
  }

  /** Light summary for /lan/v1/hello. */
  function summary(restaurantId) {
    return {
      machines: machines
        .filter((m) => m.restaurant_id === restaurantId)
        .map((m) => ({ registro: m.registro, model: m.model, protocol: protocolOf(m.protocol) })),
      unrecorded: journal.unrecorded(restaurantId).length,
    };
  }

  /**
   * Machines of the restaurant; `live` asks each one (HKA: ENQ + S1; PNP:
   * the status read) unless it's busy printing, in which case the cached
   * status stands.
   */
  async function status(restaurantId, { live = false } = {}) {
    const mine = machines.filter((m) => m.restaurant_id === restaurantId);
    if (live) {
      await Promise.all(
        mine.map(async (m) => {
          const rt = runtimeFor(m);
          if (rt.busy) return;
          await within(
            withMachine(m, async (session, driver) => {
              const live = await driver.liveStatus(session);
              rt.last = live
                ? { at: now(), ...live }
                : { at: now(), ok: false, error: "no_response", message: "La máquina fiscal no responde." };
            }),
            8_000,
          );
        }),
      );
    }
    return {
      machines: mine.map(machineSummary),
      unrecorded: journal.unrecorded(restaurantId).map((rec) => ({ job: rec.job, order_id: rec.order_id, result: rec.result_token })),
      in_flight: journal.inFlight().filter((rec) => rec.r === restaurantId).map((rec) => view(rec)),
    };
  }

  async function ports() {
    const list = await deps.listPorts();
    return list.map((p) => {
      const m = machines.find((x) => x.port === p.path);
      return { ...p, registro: m?.registro ?? null };
    });
  }

  /**
   * Probe a port (reads only) and, when asked and everything matches, save
   * it as this restaurant's machine for `registro`. The protocol is the
   * saved machine's, the one asked for, or found: HKA first (the machines
   * already in the field), then PNP, then VMAX — each probe opens the port with
   * its own line settings, and a machine of another family stays silent.
   * @param {string} restaurantId
   * @param {{ port: string, registro: string, rif: string, save: boolean, protocol?: "hka" | "pnp" | "vmax" }} req
   */
  async function connect(restaurantId, req) {
    const { port, registro, rif, save, protocol } = req;
    const existing = machines.find((m) => m.port === port);
    if (existing && existing.restaurant_id !== restaurantId) {
      return { ok: false, error: "port_taken", message: "Ese puerto ya está conectado a la máquina de otro restaurante." };
    }
    const placeholder = `PROBE${port.replace(/[^A-Za-z0-9]/g, "")}`.slice(0, 16);
    const asked = PROTOCOLS.includes(protocol) ? [protocol] : null;
    const order = asked ?? (existing ? [protocolOf(existing.protocol), ...PROTOCOLS.filter((p) => p !== protocolOf(existing.protocol))] : [...PROTOCOLS]);
    let r = null;
    let found = null;
    for (const proto of order) {
      const target = existing
        ? { ...existing, protocol: proto }
        : { restaurant_id: restaurantId, port, registro: placeholder, protocol: proto };
      r = await withMachine(target, (session, driver) => driver.probe(session));
      if (r.portError) break;
      if (r.ok) {
        found = proto;
        break;
      }
      log(`fiscal: ${port} no respondió como ${proto.toUpperCase()}`);
    }
    // The probes ran under a placeholder (a new port) or with another
    // protocol than the saved one: release the port now; the machine
    // reopens it under its own queue and settings.
    const rt = runtimes.get(existing ? existing.registro : placeholder);
    if (rt && (!existing || rt.protocol !== protocolOf(existing.protocol))) await closeSession(rt);
    if (!existing) runtimes.delete(placeholder);
    if (r?.portError) return { ok: false, error: "port_unavailable", message: r.portError };
    if (!found) return { ok: false, error: r?.error ?? "no_response", message: r?.message ?? "La máquina fiscal no responde." };

    const identity = r.identity;
    const match = {
      model:
        identity.modelSupported === true ||
        (needsHardwareTest(found, identity.model) && !locked({ protocol: found, model: identity.model, registro: identity.registro, port })),
      registro: identity.registro.toUpperCase() === String(registro ?? "").toUpperCase(),
      rif: normalizeRif(identity.rif) === normalizeRif(rif),
    };
    let saved = false;
    if (save && match.model && match.registro && match.rif) {
      const entry = {
        restaurant_id: restaurantId,
        port,
        registro: identity.registro.toUpperCase(),
        rif: identity.rif,
        model: identity.model,
        protocol: found,
        connected_at: new Date(now()).toISOString(),
      };
      machines = [...machines.filter((m) => m.registro !== entry.registro && m.port !== port), entry];
      deps.saveMachines(machines);
      saved = true;
      log(`fiscal: máquina ${entry.registro} (${identity.modelName ?? identity.model}) conectada en ${port}`);
    }
    return { ok: true, identity, match, saved };
  }

  async function disconnect(restaurantId, registro) {
    const m = findMachine(restaurantId, registro);
    if (!m) return { ok: false, error: "unknown_machine" };
    machines = machines.filter((x) => x !== m);
    const rt = runtimes.get(m.registro);
    if (rt) {
      await rt.queue;
      await closeSession(rt);
      runtimes.delete(m.registro);
    }
    deps.saveMachines(machines);
    log(`fiscal: máquina ${m.registro} desconectada`);
    return { ok: true };
  }

  async function safeOp(restaurantId, registro, fn) {
    const m = findMachine(restaurantId, registro);
    if (!m) return { ok: false, error: "unknown_machine" };
    if (locked(m)) return { ok: false, error: "model_unverified", message: MODEL_LOCKED };
    const r = await withMachine(m, async (session, driver) => {
      if (pendingFor(m)) await recoverOn(session, m);
      return fn(session, driver);
    });
    if (r.portError) return { ok: false, error: "port_unavailable", message: r.portError };
    return r;
  }

  // ── Reporte Z ───────────────────────────────────────────────────────

  /** registro → the last Reporte Z asked of that machine:
   *  { key, at, result (null while it runs), run } */
  const zRuns = new Map();

  /**
   * Reporte Z: closes the machine's fiscal day, for good. Never sent twice
   * for one request:
   *   * while one runs, every request for that machine gets that run's answer
   *   * the same `key` again (its answer was lost on the way) gets the answer
   *     that run had, whatever it was
   *   * `resume` never starts one: a device that lost the answer asks with
   *     it, and a host that doesn't know the key (it restarted) says so
   *     instead of printing a second Z
   *   * another request within Z_REPEAT_GUARD_MS of a printed Z is refused
   * @param {string} restaurantId
   * @param {string} registro
   * @param {{ key?: string | null, resume?: boolean }} [opts]
   * @returns {Promise<{ ok: true, zNumber: number | null } | { ok: false, error: string, message?: string }>}
   */
  function reportZ(restaurantId, registro, opts = {}) {
    const key = typeof opts.key === "string" && opts.key ? opts.key : null;
    const m = findMachine(restaurantId, registro);
    if (!m) return Promise.resolve({ ok: false, error: "unknown_machine" });
    const last = zRuns.get(m.registro);
    if (last && (!last.result || (key !== null && last.key === key))) return last.run;
    if (opts.resume === true) {
      return Promise.resolve({
        ok: false,
        error: "unknown_run",
        message: "No se pudo confirmar el Reporte Z. Revisa si la máquina lo imprimió antes de repetirlo.",
      });
    }
    if (last?.result?.ok && now() - last.at < Z_REPEAT_GUARD_MS) {
      const n = last.result.zNumber;
      return Promise.resolve({
        ok: false,
        error: "z_just_printed",
        message: `Esta máquina acaba de sacar su Reporte Z${n != null ? ` Nº ${n}` : ""}. El día fiscal ya está cerrado.`,
      });
    }
    const entry = { key, at: now(), result: null, run: null };
    entry.run = safeOp(restaurantId, registro, (s, d) => d.printReportZ(s))
      .catch((e) => ({
        // The link died mid-conversation: the Z may be on paper.
        ok: false,
        error: "link",
        message: `Se perdió la conexión con la máquina durante el Reporte Z (${e.message}). Revisa si lo imprimió antes de repetirlo.`,
      }))
      .then((r) => {
        entry.result = r;
        entry.at = now();
        log(`fiscal: Reporte Z en ${m.registro} → ${r.ok ? `impreso${r.zNumber != null ? ` (Z ${r.zNumber})` : ""}` : `no confirmado [${r.error}]`}`);
        return r;
      });
    zRuns.set(m.registro, entry);
    return entry.run;
  }

  /**
   * 0.9.13: factura `number` printed again by the machine that issued it.
   * It issues nothing, so nothing is journaled; the machine's own checks
   * are in the driver's printCopy.
   * @param {string} restaurantId
   * @param {string} registro
   * @param {number} number
   * @returns {Promise<{ ok: true } | { ok: false, error: string, message?: string }>}
   */
  async function copy(restaurantId, registro, number) {
    let r;
    try {
      r = await safeOp(restaurantId, registro, (session, driver) =>
        driver.printCopy
          ? driver.printCopy(session, { registro: String(registro).toUpperCase(), number })
          : {
              ok: false,
              error: "copy_unsupported",
              message: "Todavía no se puede sacar la copia de una factura en este modelo de máquina fiscal.",
            },
      );
    } catch (e) {
      r = {
        ok: false,
        error: "link",
        message: `Se perdió la conexión con la máquina durante la copia (${e.message}). Revisa si salió antes de pedirla otra vez.`,
      };
    }
    log(`fiscal: copia de la factura ${number} en ${String(registro).toUpperCase()} → ${r.ok ? "impresa" : `no impresa [${r.error}]`}`);
    return r;
  }

  const recoveryTimer =
    recoveryIntervalMs > 0
      ? setInterval(() => {
          if (machines.some(pendingFor)) void recover();
        }, recoveryIntervalMs)
      : null;
  recoveryTimer?.unref?.();

  return {
    get machines() {
      return machines.slice();
    },
    /** A factura printing or queued: self-update must wait. */
    busy() {
      return [...runtimes.values()].some((rt) => rt.busy) || journal.inFlight().some((rec) => rec.state === "accepted");
    },
    summary,
    status,
    ports,
    connect,
    disconnect,
    invoice: (claims, plan) => submit(claims, plan, "factura"),
    creditNote: (claims, plan) => submit(claims, plan, "nota_credito"),
    job: (restaurantId, jobKey) => {
      const rec = journal.get(jobKey);
      return rec && rec.r === restaurantId ? view(rec) : { ok: false, error: "unknown_job" };
    },
    ack: (restaurantId, jobKeys) => journal.markRecorded(restaurantId, jobKeys),
    test: (restaurantId, registro, lines) => safeOp(restaurantId, registro, (s, d) => d.printNoFiscal(s, lines)),
    reportX: (restaurantId, registro) => safeOp(restaurantId, registro, (s, d) => d.printReportX(s)),
    reportZ,
    copy,
    recover,
    async close() {
      if (recoveryTimer) clearInterval(recoveryTimer);
      for (const rt of runtimes.values()) await closeSession(rt);
    },
  };
}
