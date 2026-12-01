import { buildLocalManualCommitmentsReadModel } from "../academic/manual-commitments-read-model.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Manual commitment view requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }
  const nowUnix = Math.floor(Date.now() / 1000);
  store = openStore(config.dbPath);
  const model = buildLocalManualCommitmentsReadModel({
    store,
    account: config.instanceId,
    nowUnix,
  });
  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    externalWriteAuthorized: false,
    generatedAt: iso(nowUnix),
    status: model.status,
    summary: {
      total: model.commitments.length,
      active: model.active.length,
      required: model.required.length,
      optional: model.optional.length,
      unknownObligation: model.unknownObligation.length,
    },
    active: model.active.map(formatCommitment),
    limitations: model.limitations,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_manual_commitments_view_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function formatCommitment(item) {
  return {
    ...item,
    startsAt: iso(item.startsUnix),
    endsAt: iso(item.endsUnix),
    confirmedAt: iso(item.confirmedAtUnix),
  };
}

function iso(unix) {
  return Number.isInteger(unix) && unix >= 0 ? new Date(unix * 1000).toISOString() : null;
}
