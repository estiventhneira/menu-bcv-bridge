// PNP fiscal protocol — one conversation with one machine.
//
// Same rules as the HKA session (hka-session.mjs): one exchange at a time,
// a timeout per exchange, and NO automatic resend of a command that changes
// the machine — one that timed out may still have run, so callers reconcile
// with the status read instead of retrying. Reads are retried.
//
// Sequence numbers: every frame takes the next one (0x20–0x7F, wrapping).
// The machine remembers the last one it executed and treats a repeat as the
// same command, so a conversation starts at a random number, and a reply is
// taken only when it carries the number AND the command just sent — an
// answer to anything else (a late reply, the machine repeating its previous
// answer) is dropped.
//
// Nobody knows what is on the port until it answers: a VMAX reads our
// sequence number as its command (GREETING_SEQS). So a conversation opens
// with a greeting, a status read whose number is harmless there, and nothing
// else goes out until a valid PNP frame comes back. An exchange that times
// out asks for a new greeting (the cable may be on another machine by now).
// The greeting's content is never used: it can be the machine repeating an
// old answer, if it last heard that same number.
//
// A link is anything with write(bytes) and onData(cb): the COM-port helper
// (serial-link.mjs, opened at 9600 8N1 for this protocol), the browser's Web
// Serial port, or the simulator (pnp-simulator.mjs).

import { BUSY_EXTENSION_MS, GREETING_SEQS, buildPnpFrame, createPnpReader, nextSeq, randomSeq } from "./pnp-frame.mjs";
import { CMD, READ_COMMANDS, assertAllowed } from "./pnp-commands.mjs";
import { parseStatusN, replyError, statusWords } from "./pnp-parse.mjs";

export const PNP_TIMEOUTS = {
  /** Status and other reads. */
  read: 2_500,
  /** Text and item lines. */
  entry: 6_000,
  /** Commands that print a lot or close a document: open, close, cancel,
   *  reports, DNF lines. */
  print: 60_000,
  /** Pause between status polls while waiting for idle. */
  poll: 400,
};

export class PnpLinkClosedError extends Error {
  constructor() {
    super("pnp: se cerró la conexión con la máquina fiscal");
    this.name = "PnpLinkClosedError";
  }
}

/**
 * @typedef {{ ok: boolean, cmd: number, fields: string[],
 *   printer: number | null, fiscal: number | null,
 *   error: { code: number | null, text: string } | null }} PnpReply
 */

/**
 * @param {import("./hka-session.mjs").SerialLink} link
 * @param {{ log?: (...a: unknown[]) => void, timeouts?: Partial<typeof PNP_TIMEOUTS>,
 *   sleep?: (ms: number) => Promise<void>, maxWaitMs?: number, initialSeq?: number,
 *   dialect?: "rigazsa" | "pnp" }} [opts]
 *   dialect: how the status words read (parseStatusN) — the saved model's;
 *   a port not yet identified reads as the RIGAZSA
 */
export function createPnpSession(link, opts = {}) {
  const log = opts.log ?? (() => {});
  const dialect = opts.dialect === "pnp" ? "pnp" : "rigazsa";
  const t = { ...PNP_TIMEOUTS, ...(opts.timeouts ?? {}) };
  const maxWaitCap = opts.maxWaitMs ?? Infinity;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let closed = false;
  let seq = opts.initialSeq ?? randomSeq();
  /** The number of the last frame written: the next one must differ. */
  let lastSent = -1;
  let greeted = false;
  let greeting = Math.floor(Math.random() * GREETING_SEQS.length);

  /** @type {null | { seq: number, cmd: number, done: (v: any) => void, extend: () => void }} */
  let waiter = null;

  const reader = createPnpReader((ev) => {
    const w = waiter;
    if (ev.type === "busy") {
      w?.extend();
      return;
    }
    if (ev.type !== "frame") return;
    if (!w || ev.seq !== w.seq || ev.cmd !== w.cmd) {
      log(`fiscal: respuesta ajena ignorada (sec ${ev.seq.toString(16)}, cmd ${ev.cmd.toString(16)})`);
      return;
    }
    if (!ev.bccOk) {
      w.done("bad");
      return;
    }
    const words = statusWords(ev.fields);
    const error = replyError(ev.fields);
    w.done({ ok: !error, cmd: ev.cmd, fields: ev.fields, printer: words?.printer ?? null, fiscal: words?.fiscal ?? null, error });
  });
  link.onData((bytes) => reader.push(bytes));
  link.onClose?.(() => {
    closed = true;
    waiter?.done("closed");
  });

  let chain = Promise.resolve();
  function exclusive(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  }

  /**
   * Send one frame and wait for its reply. A machine that doesn't answer the
   * greeting gets nothing else: the exchange ends as the greeting did.
   * @returns {Promise<PnpReply | "timeout" | "bad" | "closed">}
   */
  function exchange(cmd, fields, timeoutMs) {
    return exclusive(async () => {
      if (!greeted) {
        do greeting = (greeting + 1) % GREETING_SEQS.length;
        while (GREETING_SEQS[greeting] === lastSent);
        const hello = await send(GREETING_SEQS[greeting], CMD.STATUS, ["N"], t.read);
        if (typeof hello !== "object") return hello;
        greeted = true;
      }
      do seq = nextSeq(seq);
      while (seq === lastSent);
      const reply = await send(seq, cmd, fields, timeoutMs);
      if (reply === "timeout") greeted = false;
      return reply;
    });
  }

  /** One frame out, one reply in. Only exchange() calls it. */
  async function send(mySeq, cmd, fields, timeoutMs) {
    if (closed) return "closed";
    // A malformed frame is a builder bug: it rejects, nothing is written.
    const frame = buildPnpFrame(mySeq, cmd, fields);
    lastSent = mySeq;
    return new Promise((resolve) => {
      reader.reset();
      let settled = false;
      let timer = setTimeout(() => done("timeout"), timeoutMs);
      function done(v) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (waiter === w) waiter = null;
        resolve(v);
      }
      const w = {
        seq: mySeq,
        cmd,
        done,
        extend() {
          if (settled) return;
          clearTimeout(timer);
          timer = setTimeout(() => done("timeout"), BUSY_EXTENSION_MS + Math.min(timeoutMs, 5_000));
        },
      };
      waiter = w;
      try {
        const r = link.write(frame);
        if (r && typeof r.then === "function") r.then(undefined, () => done("closed"));
      } catch {
        done("closed");
      }
    });
  }

  function throwIfClosed(v) {
    if (v === "closed") throw new PnpLinkClosedError();
    return v;
  }

  /**
   * A read (changes nothing): retried. Resolves with the reply — positive or
   * an ERROR reply — and throws when the machine never answers.
   * @param {number} cmd
   * @param {string[]} [fields]
   * @param {{ attempts?: number }} [o]
   * @returns {Promise<PnpReply>}
   */
  async function read(cmd, fields = [], { attempts = 3 } = {}) {
    if (!READ_COMMANDS.has(cmd)) throw new Error(`pnp: 0x${cmd.toString(16)} no es una lectura`);
    assertAllowed(cmd, fields);
    let last = "timeout";
    for (let i = 0; i < attempts; i++) {
      const r = throwIfClosed(await exchange(cmd, fields, t.read));
      if (r && typeof r === "object") return r;
      last = r;
    }
    throw new Error(`pnp: la máquina no respondió 0x${cmd.toString(16)} (${last})`);
  }

  /** 0x38 'N' → decoded status, or null when the machine doesn't answer. */
  async function status({ attempts = 3 } = {}) {
    try {
      const r = await read(CMD.STATUS, ["N"], { attempts });
      if (!r.ok) return null;
      return parseStatusN(r.fields, dialect);
    } catch (e) {
      if (e instanceof PnpLinkClosedError) throw e;
      return null;
    }
  }

  return {
    get closed() {
      return closed;
    },

    /** The sequence number of the last frame sent (tests, diagnostics). */
    get seq() {
      return lastSent;
    },

    status,
    read,

    /**
     * A command that changes the machine. Sent ONCE.
     * @param {{ cmd: number, fields: string[], kind?: "entry" | "print" }} c
     * @param {{ reportZ?: boolean }} [allow]
     * @returns {Promise<PnpReply | "timeout" | "bad">}
     */
    async command(c, allow = {}) {
      assertAllowed(c.cmd, c.fields, allow);
      if (READ_COMMANDS.has(c.cmd)) throw new Error("pnp: las lecturas van por read()");
      return throwIfClosed(await exchange(c.cmd, c.fields, c.kind === "print" ? t.print : t.entry));
    },

    /**
     * Poll the status until the machine is idle and ready, a fault shows,
     * or `maxMs` passes. No answer counts as busy. An open document ends the
     * wait at once (`stopOnOpenDocument`, the default) or is waited out.
     * @returns {Promise<import("./pnp-parse.mjs").PnpStatus | null>} the last status seen
     */
    async waitIdle({ maxMs = 30_000, stopOnOpenDocument = true } = {}) {
      const deadline = Date.now() + Math.min(maxMs, maxWaitCap);
      let last = null;
      for (;;) {
        const s = await status({ attempts: 1 });
        if (s) {
          last = s;
          if (s.ready || s.critical || s.zRequired || s.paperOut) return s;
          if (s.error && s.docOpen === "none") return s;
          if (stopOnOpenDocument && s.docOpen !== "none") return s;
        }
        if (Date.now() >= deadline) return last;
        await sleep(t.poll);
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      waiter?.done("closed");
      await link.close();
    },
  };
}
