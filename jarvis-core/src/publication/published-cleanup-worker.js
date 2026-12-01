// Cleanup-only worker (#181): exact-path removal of pins of confirmed exits, holding the lock.
// It opens no SQLite database and writes no pin.
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { PUBLICATION_LIMITS, cleanConfirmedPins, withPublicationLock } from "./publication-store.js";

export async function runPublishedCleanup({ root, sid, confirmed, deadlineAt }) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return { type: "cleanup_report", removed: [], absent: [], incomplete: true };
  try {
    const report = await withPublicationLock(root, {
      deadlineAt, waitMs: Math.min(PUBLICATION_LIMITS.defaultLockWaitMs, remaining),
    }, () => cleanConfirmedPins(root, sid, confirmed.slice(0, PUBLICATION_LIMITS.maxConfirmedPerRequest)));
    return {
      type: "cleanup_report",
      removed: report.removed,
      absent: report.absent,
      incomplete: report.deferred > 0 || report.errors > 0,
    };
  } catch {
    return { type: "cleanup_report", removed: [], absent: [], incomplete: true };
  }
}

if (!isMainThread) {
  parentPort?.postMessage(await runPublishedCleanup(workerData));
}
