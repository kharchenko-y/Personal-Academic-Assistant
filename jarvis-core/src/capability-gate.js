import { getRuntimeCapabilityEvidence } from "./runtime-capabilities.js";

export class SourceCapabilityError extends Error {
  constructor(message, code = "source_capability_error") {
    super(message);
    this.name = "SourceCapabilityError";
    this.code = code;
  }
}

export function requireVerifiedCapability({
  store,
  sourceType = "vu_moodle",
  sourceAccount,
  capability,
  useRuntimeEvidence = true,
}) {
  if (!store || typeof store.getProjectionScope !== "function" || typeof store.getCurrentEntities !== "function") {
    throw new TypeError("Jarvis store with projection reads is required");
  }
  if (!sourceAccount) throw new TypeError("Source account is required");
  if (!capability) throw new TypeError("Capability name is required");

  const identity = { sourceType, sourceAccount, scope: "source_capabilities" };
  const projection = store.getProjectionScope(identity);
  if (projection?.status !== "verified") {
    throw new SourceCapabilityError(
      `Source capability snapshot must be verified before using ${capability}`,
      "source_capability_unverified",
    );
  }

  const snapshot = store.getCurrentEntities({
    ...identity,
    entityType: "source_capability_snapshot",
  })[0];
  if (!snapshot?.payload) {
    throw new SourceCapabilityError(
      `Verified source capability snapshot is missing before using ${capability}`,
      "source_capability_missing",
    );
  }

  const state = snapshot.payload.capabilities?.[capability];
  if (state?.status !== "available") {
    const missing = Array.isArray(state?.missing_functions) && state.missing_functions.length > 0
      ? ` Missing functions: ${state.missing_functions.join(", ")}.`
      : "";
    throw new SourceCapabilityError(
      `Source capability ${capability} is ${state?.status || "unknown"}.${missing}`,
      "source_capability_unavailable",
    );
  }

  const runtime = useRuntimeEvidence && typeof store.getLatestRunForScope === "function"
    ? getRuntimeCapabilityEvidence({ store, sourceType, sourceAccount, capability })
    : null;
  if (runtime?.status === "denied") {
    throw new SourceCapabilityError(
      `Source capability ${capability} was advertised but the latest runtime probe was denied by the provider (${runtime.lastRun.errorCode}).`,
      "source_capability_runtime_denied",
    );
  }

  return Object.freeze({
    capability,
    status: state.status,
    runtimeStatus: runtime?.status || "untracked",
    runtimeScope: runtime?.scope || null,
    projection,
    snapshotLastVerifiedAt: snapshot.lastVerifiedAt,
  });
}
