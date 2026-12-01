export function decideAcademicShadowDelivery({
  currentEvidence,
  evaluation,
  previousDeliveredEvidence = null,
} = {}) {
  if (!currentEvidence || typeof currentEvidence !== "object") {
    throw new TypeError("currentEvidence is required");
  }
  if (!evaluation || typeof evaluation !== "object") {
    throw new TypeError("evaluation is required");
  }

  const base = {
    policy: "shadow-delivery-v1",
    externalWriteAuthorized: false,
    semanticFingerprint: currentEvidence.semanticFingerprint || null,
    evidenceFingerprint: currentEvidence.evidenceFingerprint || null,
    previousSemanticFingerprint: previousDeliveredEvidence?.semanticFingerprint || null,
  };

  if (currentEvidence.replayMatched !== true) {
    return Object.freeze({
      ...base,
      decision: "suppress",
      reason: "replay_mismatch",
    });
  }

  if (evaluation.hardPass !== true || Number(evaluation.hardFailureCount || 0) > 0) {
    return Object.freeze({
      ...base,
      decision: "suppress",
      reason: "shadow_evaluation_failed",
    });
  }

  if (!currentEvidence.semanticFingerprint) {
    return Object.freeze({
      ...base,
      decision: "suppress",
      reason: "missing_semantic_fingerprint",
    });
  }

  if (previousDeliveredEvidence?.semanticFingerprint
    && previousDeliveredEvidence.semanticFingerprint === currentEvidence.semanticFingerprint) {
    return Object.freeze({
      ...base,
      decision: "suppress_duplicate",
      reason: "semantic_duplicate",
    });
  }

  return Object.freeze({
    ...base,
    decision: "candidate",
    reason: previousDeliveredEvidence ? "semantic_change" : "first_shadow_candidate",
  });
}

export function compareAcademicShadowEvidence(previousEvidence, currentEvidence) {
  if (!previousEvidence || typeof previousEvidence !== "object") throw new TypeError("previousEvidence is required");
  if (!currentEvidence || typeof currentEvidence !== "object") throw new TypeError("currentEvidence is required");

  return Object.freeze({
    semanticChanged: previousEvidence.semanticFingerprint !== currentEvidence.semanticFingerprint,
    evidenceChanged: previousEvidence.evidenceFingerprint !== currentEvidence.evidenceFingerprint,
    worldStateChanged: previousEvidence.worldStateDigest !== currentEvidence.worldStateDigest,
    replayHealthChanged: previousEvidence.replayMatched !== currentEvidence.replayMatched,
  });
}
