// Two bridges in one restaurant (0.9.8): one prints, the other stands by.
//
// Up to 0.9.7 every bridge printed every wifi/usb_bridge printer of its
// restaurants, whoever held the claim. The claim only fed the app's status,
// so a second PC running the bridge (La panadería: CAJA-01 + CAJA-02) raced
// the first for every ticket and could send two tickets to one printer at the
// same moment — the interleaving behind El Wok's garbled tickets.
//
// Now a bridge leaves alone the cloud jobs of a printer ANOTHER BRIDGE holds:
//   - Takeover: the server's claim rule (bridge_claim_printers, 200/389)
//     hands the printer over once its holder has gone 3 min without a beat.
//     index.mjs asks every minute while another bridge holds one of ours.
//   - Rescue: the holder is alive (still heartbeating) but its oldest pending
//     job on that printer has not moved for RESCUE_AFTER_MS — its path to the
//     printer is broken (IP conflict on that PC, flaky Wi-Fi adapter) or it is
//     stuck. Then this bridge prints that oldest job, one at a time: the next
//     one waits for a fresh sweep that still shows no progress by the holder.
//     Taking the whole queue at once put two senders on the printer the
//     moment the holder recovered (smoke test, 2026-11-30). A job must also
//     have been pending for RESCUE_JOB_AGE_MS in this bridge's own sweeps, so
//     a holder that recovers gets new jobs first: its progress between two
//     sweeps is invisible here.
// "Moved" must not mean "pending for N seconds": the holder's queued tickets
// stay pending while they wait their turn in its per-printer chain (a burst of
// raster tickets takes ~13 s each), and printing those here would put two
// senders on one printer. Only the holder finishing the oldest job counts.
//
// Claims by a browser or by nobody are not "another bridge": those printers
// print here exactly as before, so a restaurant with one bridge sees no change.

export const RESCUE_AFTER_MS = 90_000;
/** Even while rescuing, a job this bridge first saw less than this long ago
 *  waits: a holder that just recovered takes new jobs between two sweeps,
 *  and that progress is invisible here until the next one. */
export const RESCUE_JOB_AGE_MS = 30_000;
const MINE_CAP = 500;
const SEEN_CAP = 2_000;

/** Held by a bridge other than this one. */
export function heldByOtherBridge(claimedBy, deviceId) {
  return typeof claimedBy === "string" && claimedBy.startsWith("bridge:") && claimedBy !== deviceId;
}

/**
 * Whether this PC can drive the printer, as far as it knows. A wifi printer:
 * yes (the send finds out). A USB-via-bridge printer only when this PC's OS
 * has that printer installed; `localOsPrinters` null = the list couldn't be
 * read, which counts as no.
 * @param {{ transport: string, os_printer_name?: string }} printer
 * @param {Set<string> | null} localOsPrinters
 */
export function reachableHere(printer, localOsPrinters) {
  if (printer.transport !== "usb_bridge") return true;
  return !!localOsPrinters && localOsPrinters.has(printer.os_printer_name);
}

/**
 * Whether this bridge should ask the server for the printer. Never for one it
 * holds (the claim write would echo back through realtime, see claimPrinters),
 * and never for a USB printer another PC has: a standby that took the caja's
 * USB printer would fail every ticket on it, and the PC with the printer
 * could no longer get it back. Unclaimed or browser-held printers keep the
 * 0.9.7 rule (ask), unless the OS list says the USB printer isn't here.
 * @param {{ transport: string, os_printer_name?: string, claimed_by: string | null }} printer
 * @param {string} deviceId
 * @param {Set<string> | null} localOsPrinters
 */
export function claimable(printer, deviceId, localOsPrinters) {
  if (printer.claimed_by === deviceId) return false;
  if (printer.transport !== "usb_bridge") return true;
  if (localOsPrinters) return localOsPrinters.has(printer.os_printer_name);
  return !heldByOtherBridge(printer.claimed_by, deviceId);
}

/**
 * Tracks, per printer another bridge holds, whether that bridge is making
 * progress on it. Pure bookkeeping on a monotonic clock — unit-tested from the
 * app's vitest (src/lib/printing/bridge-printer-owner.test.ts).
 */
export function createStandbyWatch({ rescueAfterMs = RESCUE_AFTER_MS, jobAgeMs = RESCUE_JOB_AGE_MS } = {}) {
  /** printer id -> { oldestId: string | null, progressAt: number, needSweep: boolean } */
  const state = new Map();
  /** job ids this bridge took off printers it didn't hold (oldest first) */
  const mine = new Set();
  /** job id -> when a sweep first showed it pending on a held printer */
  const firstSeen = new Map();

  return {
    /**
     * One pending sweep. `jobs` oldest first (pending_print_jobs order);
     * `complete` = the page was not full, so a held printer missing from it
     * has nothing pending.
     * @param {{ jobs: { id: string, printer_id: string }[], heldIds: Iterable<string>, complete: boolean, now: number }} s
     */
    observe({ jobs, heldIds, complete, now }) {
      const oldest = new Map();
      for (const j of jobs) if (!oldest.has(j.printer_id)) oldest.set(j.printer_id, j.id);
      const held = new Set(heldIds);
      for (const id of state.keys()) if (!held.has(id)) state.delete(id);
      for (const j of jobs) {
        if (!held.has(j.printer_id) || firstSeen.has(j.id)) continue;
        firstSeen.set(j.id, now);
        if (firstSeen.size > SEEN_CAP) firstSeen.delete(firstSeen.keys().next().value);
      }
      for (const pid of held) {
        const now0 = oldest.get(pid);
        const st = state.get(pid);
        if (now0 === undefined) {
          // Nothing pending (or not on this page): idle is fine, never stuck.
          if (complete || !st) state.set(pid, { oldestId: null, progressAt: now, needSweep: false });
          continue;
        }
        if (!st) {
          state.set(pid, { oldestId: now0, progressAt: now, needSweep: false });
          continue;
        }
        st.needSweep = false;
        if (st.oldestId !== now0) {
          // The oldest job left the queue. The holder finished it — unless it
          // was one this bridge took while rescuing.
          if (st.oldestId === null || !mine.has(st.oldestId)) st.progressAt = now;
          st.oldestId = now0;
        }
      }
    },
    /** Whether this bridge may print this job of a held printer now: it is
     *  the printer's oldest pending job, the queue hasn't moved for
     *  RESCUE_AFTER_MS, the job itself has waited RESCUE_JOB_AGE_MS, and a
     *  sweep has run since this bridge last took one. */
    mayRescue(printerId, jobId, now) {
      const st = state.get(printerId);
      const seenAt = firstSeen.get(jobId);
      return (
        !!st &&
        st.oldestId !== null &&
        st.oldestId === jobId &&
        !st.needSweep &&
        seenAt !== undefined &&
        now - seenAt >= jobAgeMs &&
        now - st.progressAt >= rescueAfterMs
      );
    },
    /** A job this bridge took off a held printer, printed or failed: its
     *  leaving the queue is not the holder's progress, and the next rescue
     *  waits for a fresh sweep. */
    noteHandled(printerId, jobId) {
      mine.add(jobId);
      if (mine.size > MINE_CAP) mine.delete(mine.values().next().value);
      const st = state.get(printerId);
      if (st) st.needSweep = true;
    },
    /** The printer became ours or was removed. */
    forget(printerId) {
      state.delete(printerId);
    },
  };
}
