import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { executeAcademicRefreshRuntimeV3, executePublishedAcademicRefreshV3 } from "./academic-refresh-runtime.js";
import { buildAdapterFailureWireObjectV3, buildRuntimeBoundary } from "./academic-refresh-contract.js";

export function runAcademicRefreshWorker(data = workerData) {
  const config = data?.config;
  const nowUnix = data?.nowUnix;
  if (!config || !Number.isSafeInteger(nowUnix) || nowUnix < 0) {
    return transportFailure(config);
  }
  return executeAcademicRefreshRuntimeV3({
    config,
    nowUnix,
    testLifecycleControl: data?.testLifecycleControl ?? null,
  });
}

export async function runPublishedAcademicRefreshWorker(data, post) {
  const config = data?.config;
  const nowUnix = data?.nowUnix;
  const published = data?.published;
  if (!config || config.readSource !== "published_generation" || !Number.isSafeInteger(nowUnix) || nowUnix < 0
    || !published || published.root !== config.publicationRoot || !Number.isFinite(published.deadlineAt)
    || !Array.isArray(published.confirmed)) {
    post({ type: "own_pin_clear" });
    return transportFailure(config);
  }
  // Loaded only in published mode: the default live path keeps its exact module graph.
  const store = await import("../publication/publication-store.js");
  const overlay = await import("../publication/publication-overlay.js");
  return executePublishedAcademicRefreshV3({
    config,
    nowUnix,
    published,
    post,
    testLifecycleControl: data?.testLifecycleControl ?? null,
    publication: {
      admitPublishedRead: store.admitPublishedRead,
      verifyPinnedGeneration: store.verifyPinnedGeneration,
      releaseOwnPin: store.releaseOwnPin,
      publicationSourceView: store.publicationSourceView,
      applyPublicationOverlayV3: overlay.applyPublicationOverlayV3,
    },
  });
}

function transportFailure(config) {
  return buildAdapterFailureWireObjectV3({
    runtimeBoundary: buildRuntimeBoundary(config || {
      storeRole: "test", calendarMode: "disabled", gmailMode: "disabled",
    }),
    stage: "transport",
    code: "internal_transport_error",
    domainCode: null,
  });
}

if (!isMainThread) {
  if (workerData?.published) {
    const post = (message) => parentPort?.postMessage(message);
    let result;
    try {
      result = await runPublishedAcademicRefreshWorker(workerData, post);
    } catch {
      result = transportFailure(workerData?.config);
    }
    post({ type: "result", result });
  } else {
    let result;
    try {
      result = runAcademicRefreshWorker(workerData);
    } catch {
      result = transportFailure(workerData?.config);
    }
    parentPort?.postMessage(result);
  }
}
