// `print-bridge fiscal-probe [PORT] [--pnp | --vmax]` (bridge 0.9.0) — read a
// máquina fiscal's identity for the hardware checklist (design 2026-10-07).
// Reads only, safe on a fiscalized unit (spec §11): HKA sends ENQ, SV, S1
// and S3; if nothing answers (or with --pnp) the port reopens at 8N1 and
// the PNP reads go out (status, serial + RIF, firmware, configuration, NC
// counter) — 0.9.8, NetSoft RIGAZSA; then, or with --vmax, the reads of an
// Elepos VMAX. Without a port it lists the serial ports it can see.

import { createHkaSession } from "./hka-session.mjs";
import { probeMachine } from "./hka-invoice.mjs";
import { createPnpSession } from "./pnp-session.mjs";
import { probePnp, pnpModel } from "./pnp-invoice.mjs";
import { createVmaxSession } from "./vmax-session.mjs";
import { probeVmax, vmaxModel } from "./vmax-invoice.mjs";
import { listSerialPorts, openSerialLink } from "./serial-link.mjs";

/**
 * @param {string[]} args
 * @param {{ out?: (line: string) => void }} [opts]
 * @returns {Promise<number>} exit code
 */
export async function runFiscalProbe(args, opts = {}) {
  const out = opts.out ?? ((line) => console.log(line));
  const port = args.find((a) => !a.startsWith("-"));
  const onlyPnp = args.includes("--pnp");
  const onlyVmax = args.includes("--vmax");
  if (!port) {
    const ports = await listSerialPorts();
    out(ports.length ? "Puertos seriales:" : "No se encontraron puertos seriales.");
    for (const p of ports) out(`  ${p.path}  ${p.name}${p.vid ? `  (USB ${p.vid}:${p.pid})` : ""}`);
    out("Uso: print-bridge fiscal-probe <PUERTO> [--pnp | --vmax]   (solo lee)");
    return ports.length ? 0 : 1;
  }

  if (onlyVmax) return probeVmaxPort(port, out);
  if (!onlyPnp) {
    const code = await probeHka(port, out);
    if (code !== 2) return code;
    out("Sin respuesta como HKA; probando el protocolo PNP (RIGAZSA)…");
  }
  const code = await probePnpPort(port, out);
  if (onlyPnp || code !== 2) return code === 0 ? 0 : 1;
  out("Sin respuesta como PNP; probando el protocolo VMAX (Elepos)…");
  return probeVmaxPort(port, out);
}

async function probeVmaxPort(port, out) {
  let link;
  try {
    link = await openSerialLink(port, { protocol: "vmax" });
  } catch (e) {
    out(`No se pudo abrir ${port}: ${e.message}`);
    return 1;
  }
  const session = createVmaxSession(link, { log: out });
  try {
    const r = await probeVmax(session);
    if (!r.ok) {
      out(`VMAX: ${r.message}`);
      return 1;
    }
    const s = r.status;
    const { info } = r;
    out(`Modelo: ${vmaxModel(r.model).name} [${r.model}]${r.features?.printer ? `  Impresora: ${r.features.printer}` : ""}${r.features?.firmware ? `  Firmware: ${r.features.firmware}` : ""}`);
    out(`Registro: ${r.registro}   RIF: ${info.rif || "(sin fiscalizar)"}`);
    out(`Estado: ${s.state}  banderas ${s.raw.map((b) => b.toString(16).padStart(2, "0")).join(" ")}${s.message ? ` (${s.message})` : ""}`);
    out(`Última factura: ${r.counters?.factura ?? "?"}   Última NC: ${r.counters?.nota_credito ?? "?"}   Último Z: ${r.lastZ ?? "?"}`);
    out(`Fecha/hora: ${info.date} ${info.time}`);
    out(`Tasas: ${[info.rates.general, info.rates.reduced, info.rates.increased].map((bp) => `${bp / 100}%`).join("  ")}   IVA ${info.taxIncluded ? "incluido en" : "aparte de"} los precios   Decimales: ${info.decimals}`);
    return 0;
  } finally {
    await session.close();
  }
}

/** 0 = read, 1 = port error, 2 = no answer (try PNP). */
async function probeHka(port, out) {
  let link;
  try {
    link = await openSerialLink(port, { protocol: "hka" });
  } catch (e) {
    out(`No se pudo abrir ${port}: ${e.message}`);
    return 1;
  }
  const session = createHkaSession(link);
  try {
    const r = await probeMachine(session);
    if (!r.ok) {
      out(`HKA: ${r.message}`);
      return 2;
    }
    const s = r.status;
    out(`Modelo: ${r.model} (${r.model === "ZZP" ? "ACLAS PP9-PLUS" : "no es PP9-PLUS"})  País: ${r.country}`);
    out(`Registro: ${r.s1.registro}   RIF: ${r.s1.rif}`);
    out(`Modo: ${s.mode === "fiscal" ? "fiscal" : "entrenamiento"}   Estado: STS1=0x${s.sts1.toString(16)} STS2=0x${s.sts2.toString(16)}${s.message ? ` (${s.message})` : ""}`);
    out(`Última factura: ${r.s1.lastFactura}   Última NC: ${r.s1.lastNotaCredito}   Último DNF: ${r.s1.lastNoFiscal}`);
    out(`Contadores S1 campo 10 / 11: ${r.s1.fmReportCounter} / ${r.s1.zCounter}  (el bridge lee el 11 como contador de Z)`);
    out(`Fecha/hora: ${r.s1.date} ${r.s1.time}`);
    out(`Tasas: ${r.s3.rates.map((x, i) => `T${i + 1} ${x.bp / 100}% tipo ${x.type}`).join("  ")}${r.s3.igtf ? `  IGTF ${r.s3.igtf.bp / 100}%` : ""}`);
    out(`Banderas: 21=${r.s3.flags[21]}  50=${r.s3.flags[50]}  63=${r.s3.flags[63]}`);
    return 0;
  } finally {
    await session.close();
  }
}

/** 0 = read, 1 = error, 2 = no answer (try VMAX). */
async function probePnpPort(port, out) {
  let link;
  try {
    link = await openSerialLink(port, { protocol: "pnp" });
  } catch (e) {
    out(`No se pudo abrir ${port}: ${e.message}`);
    return 1;
  }
  const session = createPnpSession(link);
  try {
    const r = await probePnp(session);
    if (!r.ok) {
      out(`PNP: ${r.message}`);
      return r.error === "no_response" && !r.status ? 2 : 1;
    }
    const s = r.status;
    const m = pnpModel(r.model);
    out(`Modelo: ${m.name}${m.supported ? "" : " (aún no imprime facturas con el bridge)"}${r.firmware ? `  Firmware: ${r.firmware.version}${r.firmware.date ? ` (${r.firmware.date})` : ""}` : ""}`);
    out(`Registro: ${r.serial.registro}   RIF: ${r.serial.rif || "(sin fiscalizar)"}`);
    out(`Estado: código ${s.code || "?"}  impresora 0x${(s.printer ?? 0).toString(16)}  fiscal 0x${(s.fiscal ?? 0).toString(16)}${s.message ? ` (${s.message})` : ""}`);
    out(`Última factura: ${s.lastFactura ?? "?"}   Última NC: ${r.lastNotaCredito ?? "?"}   Último DNF: ${s.lastNoFiscal ?? "?"}   Último Z: ${s.zCounter ?? "?"}`);
    out(`Fecha/hora: ${s.date ?? "?"} ${s.time ?? "?"}`);
    out(`Tasas: ${r.rates ? `general ${r.rates.general / 100}%  reducida ${(r.rates.reduced ?? 0) / 100}%  adicional ${(r.rates.increased ?? 0) / 100}%` : "no informadas"}`);
    return 0;
  } finally {
    await session.close();
  }
}
