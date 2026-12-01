// Parent-side slot accounting for published reads (#181). Imports no file-system module: the parent
// only counts. A slot is held from reservation until either the worker reported its own pin as
// proven clear and exited, or an exact-path cleanup proved the pin of a confirmed exit absent.
//
// Bounded state: one entry per slot (capacity), counters for metrics, no stored reports.
export const PUBLISHED_READER_CAPACITY = 256;

export class PublishedReaderPool {
  constructor({ capacity = PUBLISHED_READER_CAPACITY, maxConfirmedPerRequest = 64 } = {}) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4_096) throw new TypeError("capacity invalid");
    this.capacity = capacity;
    this.maxConfirmedPerRequest = maxConfirmedPerRequest;
    this.nextRequestId = 1;
    // rid -> { live: boolean, pinClear: boolean }
    this.slots = new Map();
    this.cleanupFlight = null;
    this.metrics = { reserved: 0, released: 0, cleanupStarts: 0, cleanupStartFailures: 0, cleanupReports: 0, backlogRefusals: 0 };
  }

  get used() {
    return this.slots.size;
  }

  /** Reserve before the worker starts. Returns a request id string or null when every slot is used. */
  tryReserve() {
    if (this.slots.size >= this.capacity) return null;
    const rid = String(this.nextRequestId);
    this.nextRequestId += 1;
    this.slots.set(rid, { live: true, pinClear: false });
    this.metrics.reserved += 1;
    return rid;
  }

  /** The worker never started (constructor failure): no pin can exist. */
  releaseUnstarted(rid) {
    if (this.slots.delete(rid)) this.metrics.released += 1;
  }

  /** The worker proved its own pin absent (never written, or removed by exact path). */
  onOwnPinClear(rid) {
    const slot = this.slots.get(rid);
    if (slot) slot.pinClear = true;
  }

  /** Only the worker's `exit` event counts as confirmation; it is handled even after the reply. */
  onExit(rid) {
    const slot = this.slots.get(rid);
    if (!slot) return;
    slot.live = false;
    if (slot.pinClear) {
      this.slots.delete(rid);
      this.metrics.released += 1;
    }
  }

  /** Confirmed exits whose pin is not proven absent: candidates for exact-path cleanup. */
  confirmedBatch(limit = this.maxConfirmedPerRequest) {
    const out = [];
    for (const [rid, slot] of this.slots) {
      if (out.length >= limit) break;
      if (!slot.live && !slot.pinClear) out.push(rid);
    }
    return out;
  }

  /** A cleanup report frees exactly the confirmed exits whose pin was removed or proven absent. */
  onCleanupReport(report) {
    this.metrics.cleanupReports += 1;
    const proven = [...(Array.isArray(report?.removed) ? report.removed : []), ...(Array.isArray(report?.absent) ? report.absent : [])];
    for (const rid of proven.slice(0, 2 * this.maxConfirmedPerRequest)) {
      const slot = this.slots.get(rid);
      if (slot && !slot.live) {
        this.slots.delete(rid);
        this.metrics.released += 1;
      }
    }
  }

  snapshot() {
    let live = 0;
    let pendingCleanup = 0;
    for (const slot of this.slots.values()) {
      if (slot.live) live += 1;
      else if (!slot.pinClear) pendingCleanup += 1;
    }
    return Object.freeze({ capacity: this.capacity, used: this.slots.size, live, pendingCleanup, cleanupRunning: this.cleanupFlight !== null, ...this.metrics });
  }

  /**
   * Single-flight cleanup when every slot is used. `startWorker(confirmed, deadlineAt)` returns a
   * promise resolving after the cleanup worker's exit with its report (or null). A failed start
   * never pins the flight: the state is cleared, and the next request may try again.
   */
  runCleanup(deadlineAt, startWorker) {
    if (this.cleanupFlight) return this.cleanupFlight;
    const confirmed = this.confirmedBatch();
    if (confirmed.length === 0) return Promise.resolve({ status: "nothing_to_clean" });
    this.metrics.cleanupStarts += 1;
    let flight;
    const clear = () => {
      if (this.cleanupFlight === flight) this.cleanupFlight = null;
    };
    let started;
    try {
      started = Promise.resolve(startWorker(confirmed, deadlineAt));
    } catch {
      this.metrics.cleanupStartFailures += 1;
      return Promise.resolve({ status: "cleanup_start_failed" });
    }
    flight = started.then(
      (report) => {
        if (report) this.onCleanupReport(report);
        clear();
        return { status: report ? "cleaned" : "cleanup_incomplete" };
      },
      () => {
        this.metrics.cleanupStartFailures += 1;
        clear();
        return { status: "cleanup_start_failed" };
      },
    );
    this.cleanupFlight = flight;
    return flight;
  }
}

/**
 * Wait for `promise` until the absolute deadline or the abort signal, whichever comes first. The
 * losing timer and the abort listener are always removed.
 */
export function waitBounded(promise, { deadlineAt, signal = null, now = Date.now }) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ status: "cancelled" });
    if (signal?.aborted) {
      finish({ status: "cancelled" });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish({ status: "deadline" }), Math.max(0, deadlineAt - now()));
    timer.unref?.();
    promise.then((value) => finish(value), () => finish({ status: "cleanup_start_failed" }));
  });
}
