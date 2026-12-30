// VMAX fiscal protocol — framing and the incoming byte reader.
//
// Elepos' VMAX machines (VMAX-221…224, 280, 300, 580) at 9600 8N1:
//
//   command   STX | COMMAND | data | ETX              (no checksum, no sequence)
//   answers   ACK                                     done, nothing to say
//             STX | data | ETX | ACK                  done, with data
//             NAK                                     refused: it did not run
//             BEL, every 500 ms                       still working
//
//   STX 0x02, ETX 0x03, ACK 0x06, BEL 0x07, NAK 0x15, FS 0x1C between the
//   fields of some answers ('*' in others). Data bytes are 0x20–0xFF.
//
// The status answer ('_') is the exception: its flags travel as raw bytes
// with bit 0 always on, so any of them can be 0x03 (ETX), 0x07 (BEL) or
// 0x15 (NAK), as in the manual's own example <2><1><3><1>…. None can be
// 0x06, so a frame ends at an ETX followed by an ACK and nowhere else.
//
// The manual asks for Xon/Xoff. The port stays without flow control on
// purpose: those flags can be 0x11 or 0x13 too, and a driver doing software
// flow control would swallow them. Our frames are short and each one waits
// for its answer, so nothing overruns.
//
// Sources: Elepos «Manual de Programación, Impresora Fiscal con tecnología
// VMAX» v3.00 (Venezuela, 2018), and «Manual DLL Usuario» v1.3 (2006) where
// the first is silent. Design: docs/plans/2026-12-29-fiscal-vmax-design.md

import { sanitizeText } from "./hka-frame.mjs";

export const STX = 0x02;
export const ETX = 0x03;
export const ACK = 0x06;
/** "Still working" — the host extends its wait. */
export const BEL = 0x07;
export const NAK = 0x15;
export const FS = "\x1c";

/** The manual's limit for a whole command. */
const MAX_COMMAND = 2048;
/** Longest answer we accept before calling it noise. */
const MAX_DATA = 4096;

/**
 * Text safe inside a command: one line, plain ASCII. The machine's code
 * page is unknown (the manual prints 0xC2 as «┬», which is not Latin-1), so
 * an accent or an ñ would come out as another symbol: they lose the mark.
 * @param {unknown} text
 * @param {number} max
 */
export function vmaxText(text, max) {
  const plain = sanitizeText(text, 400)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "?");
  return plain.replace(/ {2,}/g, " ").trim().slice(0, Math.max(0, max)).trimEnd();
}

/**
 * A command frame.
 * @param {number} cmd   command byte
 * @param {string} [data]  already laid out (fixed widths, FS where it goes)
 * @returns {Uint8Array}
 */
export function buildVmaxFrame(cmd, data = "") {
  if (!Number.isInteger(cmd) || cmd < 0x20 || cmd > 0xff) throw new Error(`vmax: comando inválido ${cmd}`);
  const body = [STX, cmd];
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    if (data[i] !== FS && (code < 0x20 || code > 0x7e)) throw new Error(`vmax: byte 0x${code.toString(16)} cannot go in a command`);
    body.push(code);
  }
  body.push(ETX);
  if (body.length > MAX_COMMAND) throw new Error("vmax: comando demasiado largo");
  return Uint8Array.from(body);
}

/**
 * @typedef {{ type: "ack" } | { type: "nak" } | { type: "busy" }
 *   | { type: "reply", bytes: Uint8Array }
 *   | { type: "noise", byte: number }} VmaxReaderEvent
 */

/**
 * Incoming bytes → events.
 * @param {(ev: VmaxReaderEvent) => void} onEvent
 */
export function createVmaxReader(onEvent) {
  let inData = false;
  /** An ETX came: the end if an ACK follows, a status flag otherwise. */
  let heldEtx = false;
  /** @type {number[]} */
  let buf = [];

  function reset() {
    inData = false;
    heldEtx = false;
    buf = [];
  }

  return {
    /** @param {Uint8Array | number[]} bytes */
    push(bytes) {
      for (const b of bytes) {
        if (!inData) {
          if (b === STX) {
            reset();
            inData = true;
          } else if (b === ACK) onEvent({ type: "ack" });
          else if (b === NAK) onEvent({ type: "nak" });
          else if (b === BEL) onEvent({ type: "busy" });
          else onEvent({ type: "noise", byte: b });
          continue;
        }
        if (heldEtx && b === ACK) {
          const data = Uint8Array.from(buf);
          reset();
          onEvent({ type: "reply", bytes: data });
          continue;
        }
        if (heldEtx) buf.push(ETX);
        heldEtx = b === ETX;
        if (!heldEtx) buf.push(b);
        if (buf.length > MAX_DATA) {
          reset();
          onEvent({ type: "noise", byte: b });
        }
      }
    },
    /** Drop a half-received answer. */
    reset,
  };
}
