// PNP fiscal protocol — framing and the incoming byte reader.
//
// The Desarrollos PNP family (PNP's own PF220A/PF300A/… and NetSoft
// Technology's RIGAZSA, which speaks the same protocol) frames every command
// and every reply the same way:
//
//   STX | SEQ | CMD | (FS | field)* | ETX | BCC
//
//   STX 0x02, ETX 0x03, FS 0x1C (field separator)
//   SEQ 0x20–0x7F, different from the previous command's (the machine keeps
//       the last one; a reply carries the command's own SEQ)
//   CMD 0x30–0xAF (0x80 too: the serial query)
//   BCC the plain sum of every byte from STX through ETX, as 4 ASCII hex
//       digits ("036C")
//
// 9600 baud, 8 data bits, NO parity, 1 stop bit — not the HKA 8E1. While a
// long command runs the machine may send a lone 0x12 ("still working"): the
// host waits 800 ms more for each one.
//
// An empty field is either nothing between two separators or the single
// byte 0x7F (DEL), as the manuals' own examples send the buyer's name and
// RIF of a factura with no customer.
//
// Sources: NetSoft «Manual Técnico Descriptivo Protocolo de Comunicación
// RIGAZSA» v1.1 (2021), Anexo F (a whole factura, byte by byte); Desarrollos
// PNP «Manual Técnico Protocolo de Comunicación Fiscal PNP» v5.4 (2022).
// Design: docs/plans/2026-12-03-fiscal-pnp-rigazsa-design.md

import { sanitizeText } from "./hka-frame.mjs";

export const STX = 0x02;
export const ETX = 0x03;
export const FS = 0x1c;
/** "Still working" — the host extends its wait. */
export const BUSY = 0x12;
/** An empty field's marker. */
export const EMPTY = "\x7f";

export const SEQ_MIN = 0x20;
export const SEQ_MAX = 0x7f;
/** Extra wait per BUSY byte (both manuals: 800 ms). */
export const BUSY_EXTENSION_MS = 800;

/** The next sequence number: +1, wrapping 0x7F → 0x20. */
export function nextSeq(seq) {
  return seq >= SEQ_MAX || seq < SEQ_MIN ? SEQ_MIN : seq + 1;
}

/**
 * The sequence numbers a machine is greeted with, before anything says it
 * speaks PNP. A VMAX (Elepos) frames its commands as STX | COMMAND | … | ETX
 * with no checksum, also at 9600 8N1, so it takes our SEQ for the command:
 * 0x5A 'Z' would close its fiscal day, 'X' print a report, 'S' open a
 * document. These are queries it documents as valid in any state, with no
 * input and nothing printed: '_' status, '!' firmware features, '&' fiscal
 * data, 'J' line width, 'c' firmware version, 'e' print mechanism status.
 * Source: Elepos «Manual de Programación, Impresora Fiscal con tecnología
 * VMAX» v3.00 (Venezuela, 2018).
 */
export const GREETING_SEQS = Object.freeze([0x5f, 0x21, 0x26, 0x4a, 0x63, 0x65]);

/** A random starting sequence number (a new conversation). */
export function randomSeq() {
  return SEQ_MIN + Math.floor(Math.random() * (SEQ_MAX - SEQ_MIN + 1));
}

/**
 * The 4-hex BCC of `bytes` (STX … ETX inclusive).
 * @param {Uint8Array | number[]} bytes
 */
export function bcc(bytes) {
  let sum = 0;
  for (const b of bytes) sum += b;
  return (sum & 0xffff).toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Text safe inside a field: Latin-1, one line, no control bytes (which
 * would end or split the frame) and no DEL, cut to `max` characters.
 * The same cleaning the HKA driver uses (accents kept, «·» → «-»).
 * @param {unknown} text
 * @param {number} max
 */
export function fieldText(text, max) {
  return sanitizeText(text, max);
}

/** Latin-1 bytes of one field. EMPTY passes; anything that could break the
 *  frame throws (a builder bug: every field goes through fieldText first). */
function fieldBytes(field) {
  if (field === EMPTY) return [0x7f];
  const s = String(field);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code > 0xff || code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0)) {
      throw new Error(`pnp: byte 0x${code.toString(16)} cannot go in a field`);
    }
    out.push(code);
  }
  return out;
}

/**
 * A command frame.
 * @param {number} seq   0x20–0x7F
 * @param {number} cmd   command byte
 * @param {ReadonlyArray<string>} [fields]
 * @returns {Uint8Array}
 */
export function buildPnpFrame(seq, cmd, fields = []) {
  if (!Number.isInteger(seq) || seq < SEQ_MIN || seq > SEQ_MAX) throw new Error(`pnp: secuencia inválida ${seq}`);
  if (!Number.isInteger(cmd) || cmd < 0x01 || cmd > 0xff || cmd === STX || cmd === ETX || cmd === FS) {
    throw new Error(`pnp: comando inválido ${cmd}`);
  }
  const body = [STX, seq, cmd];
  for (const f of fields) body.push(FS, ...fieldBytes(f));
  body.push(ETX);
  const check = bcc(body);
  for (const ch of check) body.push(ch.charCodeAt(0));
  return Uint8Array.from(body);
}

/** Latin-1 decode. */
export function latin1(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

/** Longest reply we accept before calling it noise (the subtotal and the
 *  accumulator reads are a few hundred bytes). */
const MAX_DATA = 4096;

/**
 * @typedef {{ type: "busy" }
 *   | { type: "frame", seq: number, cmd: number, fields: string[], bccOk: boolean }
 *   | { type: "noise", byte: number }} PnpReaderEvent
 */

/**
 * Incoming bytes → events.
 *
 *   IDLE ──0x12──▶ busy
 *   IDLE ──STX──▶ DATA ──ETX──▶ BCC (4 bytes) ──▶ frame ──▶ IDLE
 *
 * @param {(ev: PnpReaderEvent) => void} onEvent
 */
export function createPnpReader(onEvent) {
  /** @type {"idle" | "data" | "bcc"} */
  let state = "idle";
  /** @type {number[]} */
  let buf = [];
  /** @type {number[]} */
  let check = [];

  function emitFrame() {
    const data = buf;
    const expected = bcc([STX, ...data, ETX]);
    const got = String.fromCharCode(...check).toUpperCase();
    if (data.length < 2) {
      onEvent({ type: "noise", byte: data[0] ?? STX });
      return;
    }
    const seq = data[0];
    const cmd = data[1];
    /** @type {string[]} */
    const fields = [];
    if (data.length > 2) {
      // data[2] is the first FS; split the rest on FS.
      let cur = [];
      for (let i = 3; i < data.length; i++) {
        if (data[i] === FS) {
          fields.push(latin1(cur));
          cur = [];
        } else cur.push(data[i]);
      }
      fields.push(latin1(cur));
    }
    onEvent({ type: "frame", seq, cmd, fields, bccOk: expected === got });
  }

  return {
    /** @param {Uint8Array | number[]} bytes */
    push(bytes) {
      for (const b of bytes) {
        if (state === "idle") {
          if (b === STX) {
            state = "data";
            buf = [];
          } else if (b === BUSY) onEvent({ type: "busy" });
          else onEvent({ type: "noise", byte: b });
        } else if (state === "data") {
          if (b === ETX) {
            state = "bcc";
            check = [];
          } else if (b === STX) {
            // A new frame started before this one ended: the first was lost.
            onEvent({ type: "noise", byte: b });
            buf = [];
          } else if (buf.length >= MAX_DATA) {
            onEvent({ type: "noise", byte: b });
            state = "idle";
            buf = [];
          } else {
            buf.push(b);
          }
        } else {
          check.push(b);
          if (check.length === 4) {
            emitFrame();
            state = "idle";
            buf = [];
            check = [];
          }
        }
      }
    },
    /** Drop a half-received frame (e.g. after the link reopened). */
    reset() {
      state = "idle";
      buf = [];
      check = [];
    },
    get state() {
      return state;
    },
  };
}
