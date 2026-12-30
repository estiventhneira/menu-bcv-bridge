// The máquina fiscal protocols this bridge (and the app's direct
// connection) speaks, behind one interface the host uses:
//
//   hka  The Factory HKA family (ACLAS PP9-PLUS) — 9600 8E1
//   pnp  The Desarrollos PNP family — 9600 8N1: the NetSoft RIGAZSA, and
//        PNP's own machines (PF220A, PF300A, PFT88A…), a dialect of it
//   vmax The Elepos VMAX family — 9600 8N1. Identified, but it prints no
//        facturas until one passes the hardware checklist (needsHardwareTest)
//
// A saved machine carries its protocol (`fiscal_machines[].protocol`;
// absent = "hka", every machine saved before 2026-12) and its model, which
// picks the PNP dialect ("PNP" → pnp, else rigazsa). «Probar» on a new port
// tries HKA first, then PNP, then VMAX, each with its own line settings.

import { createHkaSession } from "./hka-session.mjs";
import {
  PP9_PLUS_MODEL,
  printCopy as hkaCopy,
  printNoFiscal as hkaNoFiscal,
  printReportX as hkaReportX,
  printReportZ as hkaReportZ,
  probeMachine,
  recoverInvoice as hkaRecover,
  runInvoice as hkaRun,
} from "./hka-invoice.mjs";
import { parseS1 } from "./hka-parse.mjs";
import { createPnpSession } from "./pnp-session.mjs";
import { dialectOf } from "./pnp-commands.mjs";
import { parseSerial } from "./pnp-parse.mjs";
import {
  pnpModel,
  printNoFiscal as pnpNoFiscal,
  printReportX as pnpReportX,
  printReportZ as pnpReportZ,
  probePnp,
  recoverInvoice as pnpRecover,
  runInvoice as pnpRun,
} from "./pnp-invoice.mjs";
import { createVmaxSession } from "./vmax-session.mjs";
import {
  printNoFiscal as vmaxNoFiscal,
  printReportX as vmaxReportX,
  printReportZ as vmaxReportZ,
  probeVmax,
  readRegistro as vmaxRegistro,
  recoverInvoice as vmaxRecover,
  runInvoice as vmaxRun,
  VMAX_TRIAL_REGISTROS,
  vmaxModel,
} from "./vmax-invoice.mjs";

/** @typedef {"hka" | "pnp" | "vmax"} FiscalProtocol */

export const PROTOCOLS = /** @type {const} */ (["hka", "pnp", "vmax"]);

/** @returns {FiscalProtocol} */
export function protocolOf(value) {
  return value === "pnp" || value === "vmax" ? value : "hka";
}

/** Serial line settings per protocol (both 9600 baud, 8 data bits, 1 stop). */
export const LINE_SETTINGS = Object.freeze({
  hka: Object.freeze({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "even" }),
  pnp: Object.freeze({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none" }),
  vmax: Object.freeze({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none" }),
});

/** "ACLAS PP9-PLUS", "NetSoft RIGAZSA", or the bare code. */
export function modelName(protocol, model) {
  if (protocolOf(protocol) === "pnp") return pnpModel(model).name;
  if (protocolOf(protocol) === "vmax") return vmaxModel(model).name;
  return model === PP9_PLUS_MODEL ? "ACLAS PP9-PLUS" : String(model || "desconocido");
}

/** Whether this driver prints facturas on that model. */
export function modelSupported(protocol, model) {
  if (protocolOf(protocol) === "pnp") return pnpModel(model).supported;
  if (protocolOf(protocol) === "vmax") return vmaxModel(model).supported;
  return model === PP9_PLUS_MODEL;
}

/** A driver written from the manual that no machine has confirmed yet: the
 *  host saves and prints on one only where allowUnverified says so (the
 *  simulator, a development build), or on the trial machine. */
export function needsHardwareTest(protocol, model) {
  return protocolOf(protocol) === "vmax" && !vmaxModel(model).supported;
}

/** The real machine that test is being run on, by its registro. */
export function isTrialMachine(protocol, model, registro) {
  return protocolOf(protocol) === "vmax" && model === "VMAX4" && VMAX_TRIAL_REGISTROS.has(String(registro ?? "").trim().toUpperCase());
}

const HKA = {
  protocol: "hka",
  createSession: createHkaSession,
  runInvoice: hkaRun,
  recoverInvoice: hkaRecover,
  printNoFiscal: hkaNoFiscal,
  printReportX: hkaReportX,
  /** 0.9.12: closes the fiscal day. Only the host's reportZ calls it. */
  printReportZ: hkaReportZ,
  /** 0.9.13: prints one factura again. The other drivers have none yet. */
  printCopy: hkaCopy,
  /** Reads only → { ok, identity } in the shape the settings screens show. */
  async probe(session) {
    const r = await probeMachine(session);
    if (!r.ok) return r;
    return {
      ok: true,
      identity: {
        protocol: "hka",
        model: r.model,
        modelName: modelName("hka", r.model),
        modelSupported: modelSupported("hka", r.model),
        country: r.country,
        registro: r.s1.registro,
        rif: r.s1.rif,
        lastFactura: r.s1.lastFactura,
        lastNotaCredito: r.s1.lastNotaCredito,
        lastNoFiscal: r.s1.lastNoFiscal,
        zCounter: r.s1.zCounter,
        fmReportCounter: r.s1.fmReportCounter,
        date: r.s1.date,
        time: r.s1.time,
        mode: r.status.mode,
        ready: r.status.ready,
        statusMessage: r.status.message,
        flags: { 21: r.s3.flags[21], 50: r.s3.flags[50], 63: r.s3.flags[63] },
        rates: r.s3.rates,
        igtf: r.s3.igtf,
      },
    };
  },
  /** ENQ + S1 for the status card; null when the machine doesn't answer. */
  async liveStatus(session) {
    const st = await session.enq();
    if (!st) return null;
    const out = {
      ok: st.ready,
      sts: st,
      error: st.ready ? null : st.error ?? (st.docOpen !== "none" ? "document_open" : "not_ready"),
      message: st.message,
    };
    try {
      const s1 = parseS1(await session.read("S1"));
      out.lastFactura = s1.lastFactura;
      out.zCounter = s1.zCounter;
    } catch {}
    return out;
  },
  /** The registro the machine on this link says it is (port matching). */
  async registro(session) {
    // ENQ first: it is a lone byte, while a framed S1 is «open a document»
    // to a VMAX. Whatever doesn't answer it isn't an HKA machine.
    if (!(await session.enq())) throw new Error("hka: la máquina no responde");
    return parseS1(await session.read("S1", { attempts: 1 })).registro.trim().toUpperCase();
  },
};

/** AAMMDD → "dd/mm/aaaa"; HHMMSS → "hh:mm". */
const dmy = (d) => (d ? `${d.slice(4, 6)}/${d.slice(2, 4)}/20${d.slice(0, 2)}` : "");
const hm = (t) => (t ? `${t.slice(0, 2)}:${t.slice(2, 4)}` : "");

/** The PNP driver for one dialect ("rigazsa" | "pnp"). The probe is the
 *  same for both: it is what tells them apart. */
function pnpDriver(dialect) {
  return {
    protocol: "pnp",
    dialect,
    // The status words mean different things per dialect (pnp-parse.mjs).
    createSession: (link, opts = {}) => createPnpSession(link, { ...opts, dialect }),
    runInvoice: (session, plan, hooks = {}) => pnpRun(session, plan, { ...hooks, dialect }),
    recoverInvoice: (session, rec) => pnpRecover(session, rec, { dialect }),
    printNoFiscal: (session, lines) => pnpNoFiscal(session, lines, { dialect }),
    printReportX: (session) => pnpReportX(session, { dialect }),
    printReportZ: (session) => pnpReportZ(session, { dialect }),
    async probe(session) {
      const r = await probePnp(session);
      if (!r.ok) return r;
      const rates = r.rates
        ? [
            { type: 2, bp: r.rates.general },
            ...(r.rates.reduced ? [{ type: 2, bp: r.rates.reduced }] : []),
            ...(r.rates.increased ? [{ type: 2, bp: r.rates.increased }] : []),
          ]
        : [];
      return {
        ok: true,
        identity: {
          protocol: "pnp",
          model: r.model,
          modelName: modelName("pnp", r.model),
          modelSupported: modelSupported("pnp", r.model),
          firmware: r.firmware?.version ?? null,
          country: "VE",
          registro: r.serial.registro,
          rif: r.serial.rif,
          lastFactura: r.status.lastFactura ?? 0,
          lastNotaCredito: r.lastNotaCredito ?? 0,
          lastNoFiscal: r.status.lastNoFiscal ?? 0,
          zCounter: r.status.zCounter ?? 0,
          fmReportCounter: 0,
          date: dmy(r.status.date),
          time: hm(r.status.time),
          mode: r.serial.rif ? "fiscal" : "training",
          ready: r.status.ready,
          statusMessage: r.status.message,
          flags: {},
          rates,
          igtf: null,
        },
      };
    },
    async liveStatus(session) {
      const st = await session.status();
      if (!st) return null;
      return {
        ok: st.ready,
        sts: st,
        error: st.ready ? null : st.error ?? (st.docOpen !== "none" ? "document_open" : "not_ready"),
        message: st.message ?? (st.docOpen !== "none" ? "La máquina fiscal tiene un documento abierto." : null),
        ...(Number.isSafeInteger(st.lastFactura) ? { lastFactura: st.lastFactura } : {}),
        ...(Number.isSafeInteger(st.zCounter) ? { zCounter: st.zCounter } : {}),
      };
    },
    async registro(session) {
      const r = await session.read(0x80, [], { attempts: 1 });
      if (!r.ok) throw new Error(r.error?.text ?? "ERROR");
      return parseSerial(r.fields).registro;
    },
  };
}

const PNP_RIGAZSA = pnpDriver("rigazsa");
const PNP_BRAND = pnpDriver("pnp");

const VMAX = {
  protocol: "vmax",
  createSession: createVmaxSession,
  runInvoice: vmaxRun,
  recoverInvoice: vmaxRecover,
  printNoFiscal: vmaxNoFiscal,
  printReportX: vmaxReportX,
  /** The founder's OK: 2026-12-29. Locked with the rest of the driver. */
  printReportZ: vmaxReportZ,
  async probe(session) {
    const r = await probeVmax(session);
    if (!r.ok) return r;
    const { general, reduced, increased } = r.info.rates;
    const type = r.info.taxIncluded ? 1 : 2;
    return {
      ok: true,
      identity: {
        protocol: "vmax",
        model: r.model,
        modelName: modelName("vmax", r.model),
        modelSupported: modelSupported("vmax", r.model),
        firmware: r.features?.firmware ?? null,
        country: "VE",
        registro: r.registro,
        rif: r.info.rif,
        lastFactura: r.counters?.factura ?? 0,
        lastNotaCredito: r.counters?.nota_credito ?? 0,
        lastNoFiscal: 0,
        zCounter: r.lastZ ?? 0,
        fmReportCounter: 0,
        date: r.info.date,
        time: r.info.time,
        mode: r.info.rif ? "fiscal" : "training",
        ready: r.status.ready,
        statusMessage: r.status.message,
        flags: {},
        rates: [general, reduced, increased].filter((bp) => bp > 0).map((bp) => ({ type, bp })),
        igtf: null,
      },
    };
  },
  async liveStatus(session) {
    const st = await session.status();
    if (!st) return null;
    return {
      ok: st.ready,
      sts: st,
      error: st.ready ? null : st.error ?? (st.docOpen !== "none" ? "document_open" : "not_ready"),
      message: st.message ?? (st.docOpen !== "none" ? "La máquina fiscal tiene un documento abierto." : null),
    };
  },
  registro: vmaxRegistro,
};

/**
 * @param {unknown} protocol
 * @param {unknown} [model]  the saved machine's model: "PNP" speaks the
 *   PNP-brand dialect; anything else on the pnp protocol, the RIGAZSA's.
 */
export function driverFor(protocol, model) {
  if (protocolOf(protocol) === "vmax") return VMAX;
  if (protocolOf(protocol) !== "pnp") return HKA;
  return dialectOf(model) === "pnp" ? PNP_BRAND : PNP_RIGAZSA;
}
