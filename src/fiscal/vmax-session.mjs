// VMAX fiscal protocol — one conversation with one machine.
//
// Same rules as the HKA and PNP sessions: one exchange at a time, a timeout
// per exchange (each BEL extends it), and NO automatic resend of a command
// that changes the machine — one that timed out may still have run, so
// callers reconcile with the status instead of retrying.
//
// The protocol numbers nothing: an ACK that arrives late looks exactly like
// the answer to the next command. So a conversation starts, and starts over
// after anything that went unanswered, by reading the status until one comes
// back whole, and then letting the line go quiet. Only then does another
// command go out. The status is unmistakable (parseStatus), so this is also
// what keeps every other command away from a machine that isn't a VMAX.

import { buildVmaxFrame, createVmaxReader } from "./vmax-frame.mjs";
import { CMD, READ_COMMANDS, assertAllowed } from "./vmax-commands.mjs";
import { STATE, parseStatus } from "./vmax-parse.mjs";

export const VMAX_TIMEOUTS = {
  /** Status and other reads. */
  read: 2_000,
  /** Text and item lines. */
  entry: 6_000,
  /** Commands that print a lot or close a document. */
  print: 60_000,
  /** Wait after each BEL (the machine sends one every 500 ms). */
  busy: 5_000,
  /** Silence that ends a resynchronization. */
  quiet: 150,
  /** Pause between status polls while waiting for idle. */
  poll: 400,
};

/** However many BELs come, an exchange ends here. */
const MAX_EXCHANGE_MS = 5 * 60_000;

export class VmaxLinkClosedError extends Error {
  constructor() {
    super("vmax: se cerró la conexión con la máquina fiscal");
    this.name = "VmaxLinkClosedError";
  }
}

/** `ok` false: NAK, the command did not run. `data` null: a bare ACK.
 * @typedef {{ ok: boolean, data: Uint8Array | null }} VmaxReply */

/**
 * @param {import("./hka-session.mjs").SerialLink} link
 * @param {{ log?: (...a: unknown[]) => void, timeouts?: Partial<typeof VMAX_TIMEOUTS>,
 *   sleep?: (ms: number) => Promise<void>, maxWaitMs?: number }} [opts]
 */
export function createVmaxSession(link, opts = {}) {
  const log = opts.log ?? (() => {});
  const t = { ...VMAX_TIMEOUTS, ...(opts.timeouts ?? {}) };
  const maxWaitCap = opts.maxWaitMs ?? Infinity;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let closed = false;
  /** Nothing unanswered: the next answer belongs to the next command. */
  let synced = false;

  /** @type {null | { status: boolean, done: (v: any) => void, extend: () => void }} */
  let waiter = null;

  const reader = createVmaxReader((ev) => {
    const w = waiter;
    if (ev.type === "noise") return;
    if (!w) {
      if (ev.type !== "busy") log(`fiscal: respuesta tardía ignorada (${ev.type})`);
      return;
    }
    if (ev.type === "busy") w.extend();
    else if (ev.type === "reply") w.done({ ok: true, data: ev.bytes });
    // The status always answers with data: a lone ACK or NAK while waiting
    // for it is an older command's.
    else if (!w.status) w.done({ ok: ev.type === "ack", data: null });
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

  /** One frame out, one answer in.
   * @returns {Promise<VmaxReply | "timeout" | "closed">} */
  function send(cmd, data, timeoutMs) {
    if (closed) return Promise.resolve(/** @type {const} */ ("closed"));
    const frame = buildVmaxFrame(cmd, data);
    return new Promise((resolve) => {
      reader.reset();
      const started = Date.now();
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
        status: cmd === CMD.STATUS,
        done,
        extend() {
          if (settled || Date.now() - started > MAX_EXCHANGE_MS) return;
          clearTimeout(timer);
          timer = setTimeout(() => done("timeout"), Math.max(t.busy, timeoutMs));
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
    if (v === "closed") throw new VmaxLinkClosedError();
    return v;
  }

  /** The status, or null. Runs inside exclusive(). */
  async function readStatus() {
    const r = throwIfClosed(await send(CMD.STATUS, "", t.read));
    if (r === "timeout" || !r.data) {
      synced = false;
      return null;
    }
    let st;
    try {
      st = parseStatus(r.data);
    } catch (e) {
      log(`fiscal: ${e.message}`);
      synced = false;
      return null;
    }
    if (!synced) {
      await sleep(t.quiet);
      synced = true;
    }
    return st;
  }

  /** @returns {Promise<VmaxReply | "timeout">} */
  function exchange(cmd, data, timeoutMs) {
    return exclusive(async () => {
      if (!synced && !(await readStatus())) return "timeout";
      const r = throwIfClosed(await send(cmd, data, timeoutMs));
      if (r === "timeout") synced = false;
      return r;
    });
  }

  /** '_' → decoded, or null when nothing that is a VMAX answers. */
  async function status({ attempts = 3 } = {}) {
    for (let i = 0; i < attempts; i++) {
      const st = await exclusive(readStatus);
      if (st) return st;
    }
    return null;
  }

  return {
    get closed() {
      return closed;
    },

    status,

    /**
     * A read (changes nothing): retried. Resolves with the answer's bytes,
     * or null when the machine refuses it (NAK); throws when it never answers.
     * @param {number} cmd
     * @param {string} [data]
     * @param {{ attempts?: number }} [o]
     * @returns {Promise<Uint8Array | null>}
     */
    async read(cmd, data = "", { attempts = 3 } = {}) {
      if (!READ_COMMANDS.has(cmd) || cmd === CMD.STATUS) throw new Error(`vmax: 0x${cmd.toString(16)} no va por read()`);
      assertAllowed(cmd, data);
      for (let i = 0; i < attempts; i++) {
        const r = await exchange(cmd, data, t.read);
        if (r !== "timeout") return r.ok ? r.data : null;
      }
      throw new Error("la máquina no respondió");
    },

    /**
     * A command that changes the machine. Sent ONCE.
     * @param {import("./vmax-commands.mjs").VmaxCommand} c
     * @param {{ reportZ?: boolean }} [allow] see assertAllowed: only
     *   printReportZ passes it
     * @returns {Promise<VmaxReply | "timeout">}
     */
    async command(c, allow = {}) {
      assertAllowed(c.cmd, c.data, allow);
      if (READ_COMMANDS.has(c.cmd)) throw new Error("vmax: las lecturas van por read()");
      return exchange(c.cmd, c.data, c.kind === "print" ? t.print : t.entry);
    },

    /**
     * Poll the status until the machine is idle and ready, a fault shows, or
     * `maxMs` passes. No answer counts as busy. An open document ends the
     * wait at once (`stopOnOpenDocument`, the default) or is waited out.
     * @returns {Promise<import("./vmax-parse.mjs").VmaxStatus | null>} the last status seen
     */
    async waitIdle({ maxMs = 30_000, stopOnOpenDocument = true } = {}) {
      const deadline = Date.now() + Math.min(maxMs, maxWaitCap);
      let last = null;
      for (;;) {
        const s = await status({ attempts: 1 });
        if (s) {
          last = s;
          if (s.ready || s.critical) return s;
          if (s.docOpen === "none" && s.state === STATE.IDLE) return s; // a fault that waiting won't clear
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
