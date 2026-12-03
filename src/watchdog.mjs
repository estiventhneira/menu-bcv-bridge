// Restart a bridge that stopped working without crashing (0.9.8).
//
// A crash is cheap: the Windows wrapper (run-bridge.bat) and the service
// managers start the binary again 5 s later. A bridge that is alive but mute
// is not: GIN's sat silent for 10 h on 2026-11-23 and 37 min on 2026-11-29
// with its window open and the PC online, until someone restarted it. Two
// checks turn "mute" into "exit", and the wrapper does the rest:
//
//   cloud — main thread, every 30 s: the cloud hasn't answered a single
//     request in CLOUD_STALL_MS since sign-in (cloud-fetch.mjs keeps the
//     clock; fast errors like "no DNS" count as answers, so an internet
//     outage never restarts anything). Waits up to BUSY_GRACE_MS more while
//     a ticket or a factura is printing.
//   loop — a worker thread watches a counter the main thread bumps every
//     second. Frozen for LOOP_STALL_MS (a write blocked on the console, a
//     loop that never yields) → it kills the process, the one thing a frozen
//     main thread can't do for itself.
//
// Both write the reason to watchdog.json in the state dir first; the next
// start logs it, so a restart is never silent.
//
// A PC that slept is not a stall: a check that comes much later than its
// interval (the whole process was suspended) restarts the count instead.

import fs from "node:fs";
import { Worker } from "node:worker_threads";

export const CLOUD_STALL_MS = 4 * 60_000;
export const BUSY_GRACE_MS = 2 * 60_000;
export const CLOUD_CHECK_MS = 30_000;
export const LOOP_STALL_MS = 2 * 60_000;
export const LOOP_CHECK_MS = 5_000;
/** A check this late means the process was suspended (sleep, hibernate). */
export const SUSPEND_GAP_MS = 60_000;

/**
 * The cloud check. Pure — unit-tested from the app's vitest. All times on one
 * monotonic clock.
 * @param {{
 *   now: number,
 *   cloudReady: boolean,
 *   readyAt: number | null,       // when sign-in finished
 *   lastAnswerAt: number | null,  // cloud-fetch.mjs state
 *   resumedAt: number | null,     // last detected wake from suspend
 *   busy: boolean,
 * }} s
 * @returns {"ok" | "wait" | "restart"}
 */
export function cloudVerdict({ now, cloudReady, readyAt, lastAnswerAt, resumedAt, busy }) {
  if (!cloudReady || readyAt === null) return "ok";
  const since = Math.max(readyAt, lastAnswerAt ?? -Infinity, resumedAt ?? -Infinity);
  const silent = now - since;
  if (silent < CLOUD_STALL_MS) return "ok";
  if (busy && silent < CLOUD_STALL_MS + BUSY_GRACE_MS) return "wait";
  return "restart";
}

/**
 * The loop check, as the worker runs it. Pure — same tests.
 * @param {{ now: number, lastCheckAt: number, lastChangeAt: number, changed: boolean }} s
 * @returns {{ lastChangeAt: number, stalled: boolean }}
 */
export function loopStep({ now, lastCheckAt, lastChangeAt, changed }) {
  if (changed || now - lastCheckAt > SUSPEND_GAP_MS) return { lastChangeAt: now, stalled: false };
  return { lastChangeAt, stalled: now - lastChangeAt >= LOOP_STALL_MS };
}

/** Write the reason for the next start to log. Never throws. */
export function writeMarker(file, reason) {
  try {
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...reason }));
  } catch {
    // A read-only disk must not keep the restart from happening.
  }
}

/** The marker the last watchdog restart left, removed once read. */
export function takeMarker(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    fs.rmSync(file, { force: true });
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// The worker's body, eval'd so the compiled binary needs no extra entry
// file. Dynamic import() works whether the runtime treats eval'd worker code
// as CommonJS or as a module (a worker inherits the parent's
// --input-type=module). Mirrors loopStep, kept in step by the tests, which
// run both.
const LOOP_WORKER_SOURCE = `
(async () => {
  const { workerData } = await import("node:worker_threads");
  const fs = await import("node:fs");
  const { buffer, markerFile, stallMs, checkMs, suspendGapMs } = workerData;
  const beat = new Int32Array(buffer);
  let last = Atomics.load(beat, 0);
  let lastChangeAt = performance.now();
  let lastCheckAt = lastChangeAt;
  setInterval(() => {
    const now = performance.now();
    const v = Atomics.load(beat, 0);
    const changed = v !== last;
    last = v;
    if (changed || now - lastCheckAt > suspendGapMs) lastChangeAt = now;
    lastCheckAt = now;
    if (now - lastChangeAt < stallMs) return;
    try {
      fs.writeFileSync(markerFile, JSON.stringify({
        at: new Date().toISOString(),
        check: "loop",
        silent_s: Math.round((now - lastChangeAt) / 1000),
      }));
    } catch {}
    try { process.kill(process.pid, "SIGKILL"); } catch {}
    process.exit(70);
  }, checkMs);
})();
`;

/**
 * Starts the loop check. Returns a stop function. Never throws: a runtime
 * without worker threads just runs without this check.
 * @param {{ markerFile: string, log: (...a: any[]) => void, stallMs?: number, checkMs?: number }} opts
 */
export function startLoopWatchdog({ markerFile, log, stallMs = LOOP_STALL_MS, checkMs = LOOP_CHECK_MS }) {
  let worker = null;
  let tick = null;
  try {
    const buffer = new SharedArrayBuffer(4);
    const beat = new Int32Array(buffer);
    tick = setInterval(() => Atomics.add(beat, 0, 1), 1_000);
    worker = new Worker(LOOP_WORKER_SOURCE, {
      eval: true,
      workerData: { buffer, markerFile, stallMs, checkMs, suspendGapMs: SUSPEND_GAP_MS },
    });
    worker.unref?.();
    worker.on("error", (e) => log(`watchdog: el vigilante se detuvo (${e?.message ?? e})`));
  } catch (e) {
    clearInterval(tick);
    log(`watchdog: sin vigilante de bloqueos (${e?.message ?? e})`);
    return () => {};
  }
  return () => {
    clearInterval(tick);
    void worker?.terminate();
  };
}
