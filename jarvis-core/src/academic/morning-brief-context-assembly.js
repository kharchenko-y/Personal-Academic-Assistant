import { canonicalJson } from "../canonical.js";
import { buildContextPack } from "../context/context-pack.js";
import {
  MORNING_BRIEF_CONTEXT_CANDIDATES_VERSION,
  buildMorningBriefContextCandidates,
} from "../context/morning-brief-context-candidates.js";
import { buildMorningBriefSourceHealthDiagnostics } from "../diagnostics/morning-brief-source-health-adapter.js";

export const MORNING_BRIEF_CONTEXT_ASSEMBLY_VERSION = "morning-brief-context-assembly-v1";

const READ_MODEL_VERSION = "morning-shadow-read-model-v5";
const BRIEF_VERSION = "morning-shadow-v5";
const SOURCE_HEALTH_VERSION = "morning-source-health-v1";
const SOURCE_HEALTH_ADAPTER_VERSION = "morning-brief-source-health-adapter-v1";

const AUTHORITY_BOUNDARY = Object.freeze({
  sourceOfTruth: false,
  providerCallsAllowed: false,
  worldStateMutationAllowed: false,
  authorityMutationAllowed: false,
  conflictResolutionAllowed: false,
  llmCallsAllowed: false,
  livePromptCreationAllowed: false,
  notificationAllowed: false,
  schedulingAllowed: false,
  externalWritesAllowed: false,
});

export class MorningBriefContextAssemblyError extends Error {
  constructor(message, code = "morning_brief_context_assembly_error", details = null) {
    super(message);
    this.name = "MorningBriefContextAssemblyError";
    this.code = code;
    this.details = details === null ? null : Object.freeze({ ...details });
  }
}

export function buildMorningBriefContextAssembly({ morningShadowReadModel, budget } = {}) {
  const model = plain(morningShadowReadModel, "morningShadowReadModel");
  if (model.version !== READ_MODEL_VERSION) {
    throw invalid("unsupported Morning Shadow read-model version", "unsupported_morning_shadow_read_model_version", {
      expected: READ_MODEL_VERSION,
      actual: textOrNull(model.version),
    });
  }
  if (!Number.isSafeInteger(model.generatedAtUnix) || model.generatedAtUnix < 0) {
    throw invalid("morningShadowReadModel.generatedAtUnix must be a non-negative safe integer", "invalid_morning_brief_context_snapshot");
  }

  const morning = plain(model.morning, "morningShadowReadModel.morning");
  if (morning.version !== BRIEF_VERSION) {
    throw invalid("unsupported Morning Shadow brief version", "unsupported_morning_shadow_brief_version", {
      expected: BRIEF_VERSION,
      actual: textOrNull(morning.version),
    });
  }
  if (morning.generatedAtUnix !== model.generatedAtUnix) {
    throw invalid("Morning brief and read-model timestamps disagree", "inconsistent_morning_brief_context_snapshot");
  }

  const sourceHealth = plain(model.sourceHealth, "morningShadowReadModel.sourceHealth");
  if (sourceHealth.version !== SOURCE_HEALTH_VERSION) {
    throw invalid("unsupported Morning source-health version", "unsupported_morning_source_health_version", {
      expected: SOURCE_HEALTH_VERSION,
      actual: textOrNull(sourceHealth.version),
    });
  }
  if (sourceHealth.generatedAtUnix !== model.generatedAtUnix) {
    throw invalid("Morning source health and read-model timestamps disagree", "inconsistent_morning_brief_context_snapshot");
  }
  if (morning.sourceHealthVersion !== sourceHealth.version) {
    throw invalid("Morning brief sourceHealthVersion disagrees with top-level source health", "inconsistent_morning_brief_context_snapshot");
  }
  if (!isPlainObject(morning.sourceHealth) || !isPlainObject(sourceHealth.sources)) {
    throw invalid("Morning source-health projections must be plain objects", "invalid_morning_brief_context_snapshot");
  }
  if (canonicalJson(morning.sourceHealth) !== canonicalJson(sourceHealth.sources)) {
    throw invalid("Morning brief source-health projection disagrees with top-level source health", "inconsistent_morning_brief_context_snapshot");
  }

  const adaptedCandidates = buildMorningBriefContextCandidates({ morningShadowReadModel: model });
  if (adaptedCandidates.version !== MORNING_BRIEF_CONTEXT_CANDIDATES_VERSION
    || adaptedCandidates.generatedAtUnix !== model.generatedAtUnix) {
    throw invalid("Context candidate adapter returned an incompatible snapshot", "inconsistent_morning_brief_context_snapshot");
  }

  const contextPack = buildContextPack({
    candidates: adaptedCandidates.candidates,
    budget,
  });

  const adaptedHealth = buildMorningBriefSourceHealthDiagnostics({ sourceHealth });
  if (adaptedHealth.version !== SOURCE_HEALTH_ADAPTER_VERSION
    || adaptedHealth.generatedAtUnix !== model.generatedAtUnix) {
    throw invalid("Source-health adapter returned an incompatible snapshot", "inconsistent_morning_brief_context_snapshot");
  }

  return Object.freeze({
    version: MORNING_BRIEF_CONTEXT_ASSEMBLY_VERSION,
    generatedAtUnix: model.generatedAtUnix,
    sourceReadModelVersion: READ_MODEL_VERSION,
    sourceBriefVersion: BRIEF_VERSION,
    contextCandidatesVersion: adaptedCandidates.version,
    contextPack,
    sourceHealthAdapterVersion: adaptedHealth.version,
    sourceHealthDiagnostics: adaptedHealth.diagnostics,
    authorityBoundary: AUTHORITY_BOUNDARY,
  });
}

function plain(value, path) {
  if (!isPlainObject(value)) {
    throw invalid(`${path} must be a plain object`, "invalid_morning_brief_context_snapshot", { path });
  }
  return value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function textOrNull(value) {
  return typeof value === "string" ? value : null;
}

function invalid(message, code, details = null) {
  return new MorningBriefContextAssemblyError(message, code, details);
}
