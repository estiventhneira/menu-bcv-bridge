// Every request the bridge sends to Supabase gets a deadline (0.9.8).
//
// supabase-js has no timeout of its own, and neither has fetch. A request on
// a connection that died without a reset (Wi-Fi reconnect, a VPN adapter
// coming up after logon, a router reboot) waits forever, and supabase-js
// queues auth work behind it. GIN's bridge went silent twice right after
// starting in the morning (2026-11-23 for 10 h, 2026-11-29 for 37 min) while
// the browser on the same PC was online; a restart was the only way back.
//
// The wrapper also keeps the clock the watchdog reads (watchdog.mjs): when
// the network last ANSWERED. A response of any status, or an error that
// arrived before the deadline (no DNS, connection refused: the network is
// down, not wedged), counts. Only our own timeouts don't — that is the
// "requests hang" state a restart fixes, and an outage a restart can't.

export const CLOUD_TIMEOUT_MS = 30_000;

/**
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} [opts]
 */
export function createCloudFetch({
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = CLOUD_TIMEOUT_MS,
  now = () => performance.now(),
} = {}) {
  const state = {
    /** Last time a request settled on its own (monotonic ms), or null. */
    lastAnswerAt: null,
    /** Last time the cloud itself answered, with any status (monotonic ms),
     *  or null. A failure that came back fast (no DNS, refused) moves
     *  lastAnswerAt but not this: the status page reads it as "online". */
    lastResponseAt: null,
    /** Requests this wrapper aborted. */
    timeouts: 0,
  };

  /** @type {typeof fetch} */
  async function cloudFetch(input, init = {}) {
    const ctrl = new AbortController();
    let timedOut = false;
    // Not cleared when the headers arrive: the body is read after this
    // returns, and a connection can die mid-body too. Aborting a request
    // whose body was already read does nothing.
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    const outer = init?.signal;
    const forward = () => ctrl.abort(outer.reason);
    if (outer) {
      if (outer.aborted) ctrl.abort(outer.reason);
      else outer.addEventListener("abort", forward, { once: true });
    }
    try {
      const res = await fetchImpl(input, { ...init, signal: ctrl.signal });
      state.lastAnswerAt = now();
      state.lastResponseAt = state.lastAnswerAt;
      return res;
    } catch (e) {
      if (timedOut) {
        state.timeouts += 1;
        clearTimeout(timer);
        throw Object.assign(new Error(`Sin respuesta de la nube en ${Math.round(timeoutMs / 1000)} s`), {
          name: "TimeoutError",
          cause: e,
        });
      }
      // The caller's own abort says nothing about the network.
      if (!outer?.aborted) state.lastAnswerAt = now();
      clearTimeout(timer);
      throw e;
    } finally {
      outer?.removeEventListener?.("abort", forward);
    }
  }

  return { fetch: cloudFetch, state };
}
