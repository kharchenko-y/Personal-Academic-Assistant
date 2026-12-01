import { buildEmailSemanticCandidateProvenanceReadModel } from "../academic/email-semantic-candidate-provenance-read-model.js";
import { buildEmailSemanticReviewAuthorityReadModel } from "../academic/email-semantic-review-authority-read-model.js";
import { buildEmailSemanticReviewReadModel } from "../academic/email-semantic-review-read-model.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { openReadOnlyStore } from "../read-only-store.js";

let store;
try {
  const config = loadConfig();
  if (config.allowNetwork !== false) {
    throw new ConfigurationError("Email semantic review status requires JARVIS_ALLOW_NETWORK=false");
  }
  const args = parseArgs(process.argv.slice(2));
  const account = args.account || config.instanceId;
  store = openReadOnlyStore(config.dbPath);

  const review = buildEmailSemanticReviewReadModel({ store, account });
  const candidateProvenance = buildEmailSemanticCandidateProvenanceReadModel({ store, account });
  const authority = buildEmailSemanticReviewAuthorityReadModel({ store, account });
  const correlationAuthorityAvailable = review.status === "verified"
    && review.decisionIntegrityAvailable === true
    && candidateProvenance.status === "verified"
    && candidateProvenance.candidateProvenanceAvailable === true
    && authority.status === "verified"
    && authority.correlationAuthorityAvailable === true;

  process.stdout.write(`${JSON.stringify({
    version: "email-semantic-review-status-cli-v2",
    correlationAuthorityAvailable,
    review: {
      status: review.status,
      decisionCount: review.decisionCount,
      durableStateValid: review.durableStateValid,
      decisionIntegrityAvailable: review.decisionIntegrityAvailable,
      contractFailureCodes: review.contractFailureCodes,
      projectionStatus: review.projection.status,
      limitations: review.limitations,
    },
    candidateProvenance: {
      status: candidateProvenance.status,
      provenanceCount: candidateProvenance.provenanceCount,
      durableStateValid: candidateProvenance.durableStateValid,
      candidateProvenanceAvailable: candidateProvenance.candidateProvenanceAvailable,
      provenanceTrust: candidateProvenance.provenanceTrust,
      contractFailureCodes: candidateProvenance.contractFailureCodes,
      projectionStatus: candidateProvenance.projection.status,
      limitations: candidateProvenance.limitations,
    },
    operatorAuthority: {
      status: authority.status,
      authorityCount: authority.authorityCount,
      durableStateValid: authority.durableStateValid,
      correlationAuthorityAvailable: authority.correlationAuthorityAvailable,
      authorityTrust: authority.authorityTrust,
      candidateProvenanceTrust: authority.candidateProvenanceTrust,
      orderingAuthority: authority.orderingAuthority,
      contractFailureCodes: authority.contractFailureCodes,
      projectionStatus: authority.projection.status,
      limitations: authority.limitations,
    },
    databaseReadOnly: store.databaseReadOnly === true,
    providerReadPerformed: false,
    networkUsed: false,
    credentialsLoaded: false,
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_email_semantic_review_status_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function parseArgs(args) {
  let account = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--account") {
      account = args[++index] || null;
      if (!account || account.length > 256) throw new RangeError("--account requires a bounded value");
      continue;
    }
    throw new RangeError(`Unknown email semantic review status argument: ${arg}`);
  }
  return { account };
}
