import { captureAcademicShadowSnapshot } from "../academic/shadow-snapshot.js";
import { ConfigurationError, loadConfig } from "../config.js";

try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Shadow evidence snapshot requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }

  const account = new URL(config.moodleBaseUrl).host;
  const nowUnix = Math.floor(Date.now() / 1000);
  const horizonDays = parseHorizon(process.argv.slice(2));
  const snapshot = captureAcademicShadowSnapshot({
    dbPath: config.dbPath,
    account,
    nowUnix,
    horizonDays,
  });
  const { evidence } = snapshot;

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    generatedAt: iso(evidence.generatedAtUnix),
    version: evidence.version,
    semanticFingerprint: evidence.semanticFingerprint,
    evidenceFingerprint: evidence.evidenceFingerprint,
    worldStateDigest: evidence.worldStateDigest,
    replayMatched: evidence.replayMatched,
    semantic: evidence.semantic,
    audit: evidence.audit,
  }, null, 2)}\n`);

  if (!evidence.replayMatched) process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_shadow_evidence_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
}

function parseHorizon(args) {
  if (args.length === 0) return 14;
  if (args.length > 1) throw new RangeError("Shadow evidence accepts at most one horizon argument");
  const parsed = Number(args[0]);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
    throw new RangeError("Shadow evidence horizon must be an integer between 1 and 90 days");
  }
  return parsed;
}

function iso(unix) {
  return Number.isInteger(unix) && unix >= 0 ? new Date(unix * 1000).toISOString() : null;
}
