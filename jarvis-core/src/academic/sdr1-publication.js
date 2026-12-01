// SDR-1 entry of the published generation (#181). Off unless a publication root is configured.
// With a publisher, SDR-1 is a publication-coupled writer: every granted source must be bound in
// the publication authorization (one verified source set for the attempt and every SDR-1 stage;
// a grant reaching outside the binding refuses the start). begin() records the attempt after the
// grant and single-flight checks and BEFORE any credential read or provider contact; a run whose
// attempt could not be recorded contacts no source. complete() closes the attempt on every exit,
// and after SDR-1's own post-run check builds a verified candidate (World State write slot held
// while copying) and commits it with per-source results in one lock hold. Publication failures
// keep the previously admitted generation and are reported as a bounded status.
import { randomUUID } from "node:crypto";
import { createPublicationCandidate } from "../publication/publication-candidate.js";
import {
  PUBLICATION_CANONICAL_SCOPES,
  PUBLICATION_SOURCES,
  commitPublicationAttempt,
  recordWriterRecoveryObservation,
  startPublicationAttempt,
} from "../publication/publication-store.js";

const SAFE_CODE = /^[a-z0-9][a-z0-9_.-]{0,95}$/;
const COMMIT_DEADLINE_MS = 15_000;

function safeCode(error, fallback) {
  const code = error?.code;
  return typeof code === "string" && SAFE_CODE.test(code) ? code : fallback;
}

function statusForCode(code) {
  if (code === "publication_lock_contended" || code === "publication_write_slot_busy") return "deferred";
  if (["publication_not_enabled", "publication_revoked", "publication_binding_mismatch", "publication_epoch_mismatch",
    "publication_metadata_invalid", "attempt_finish_rejected", "publication_writer_recovery_required",
    "publication_attempt_sources_invalid", "publication_grant_outside_binding"].includes(code)) return "refused";
  return "failed";
}

export function createSdr1Publisher({
  root,
  dbPath,
  lockWaitMs = 2_000,
  createCandidate = createPublicationCandidate,
  ownerId = randomUUID().replaceAll("-", "").slice(0, 16),
  faults = null,
} = {}) {
  if (typeof root !== "string" || typeof dbPath !== "string") throw new TypeError("publisher root and dbPath are required");
  return Object.freeze({
    async begin({ sources, nowUnix }) {
      try {
        const identity = await startPublicationAttempt(root, {
          boundSources: sources, requireAllBound: true, nowUnix, waitMs: lockWaitMs,
        });
        return Object.freeze({ status: "started", code: null, identity });
      } catch (error) {
        const code = safeCode(error, "publication_failed");
        return Object.freeze({ status: statusForCode(code), code, identity: null });
      }
    },

    /** Latch / residue observed: recorded without a sequence number and without provider access. */
    async observeRecovery({ nowUnix }) {
      try {
        await recordWriterRecoveryObservation(root, { nowUnix, waitMs: lockWaitMs });
        return summary("recovery_observed", null);
      } catch (error) {
        const code = safeCode(error, "publication_failed");
        return summary(statusForCode(code), code);
      }
    },

    async complete({ attempt, outcome, sources, failureScopes = {}, publishCopy, nowUnix }) {
      if (!attempt || attempt.status !== "started") return attempt ? summary(attempt.status, attempt.code) : null;
      const identity = attempt.identity;
      const results = Object.fromEntries(identity.boundSources.map((source) => [source, sources[source] ?? "unknown"]));
      let candidate = null;
      let candidateCode = null;
      if (publishCopy) {
        try {
          candidate = await createCandidate({ root, dbPath, binding: identity.binding, ownerId });
        } catch (error) {
          candidateCode = safeCode(error, "publication_candidate_failed");
        }
      }
      try {
        const committed = await commitPublicationAttempt(root, identity, {
          // Absolute bound of the whole commit (precheck, file verification, commit hold); each lock
          // wait stays bounded by lockWaitMs.
          outcome, sources: results, failureScopes, candidate, nowUnix, waitMs: lockWaitMs,
          deadlineAt: Date.now() + COMMIT_DEADLINE_MS, faults,
        });
        const status = candidateCode !== null ? statusForCode(candidateCode)
          : committed.publication === "published" ? "published"
            : committed.publication === "unchanged" ? "unchanged" : "restrictions_only";
        return summary(status, candidateCode, committed);
      } catch (error) {
        const code = safeCode(error, "publication_failed");
        return summary(statusForCode(code), code);
      }
    },
  });
}

export function sdr1PublicationSummary(attempt) {
  return attempt ? summary(attempt.status, attempt.code) : null;
}

function summary(status, code, committed = null) {
  return Object.freeze({
    status,
    code,
    generationChanged: committed?.publication === "published",
    restrictedSources: Object.freeze(committed ? [...committed.restrictedSources] : []),
    retentionSkipped: committed?.retention?.skipped ?? null,
  });
}

/**
 * The writer must run under the binding the publication is authorized for: every bound, attempted
 * source's resolved account must equal the authorization's account. Excluded sources are skipped.
 */
export function sdr1PublicationBindingMatches(identity, accounts, excludedSources = []) {
  return identity.boundSources.every((source) => excludedSources.includes(source)
    || accounts[source] === identity.binding[source].account);
}

/**
 * Per-source result of one SDR-1 run for the publication manifest. Without a plan (stopped before
 * planning) every non-excluded source is `blocked`; `override` forces one result for all sources.
 */
export function sdr1PublicationSourceResults({ plan, excluded = [], cycle = null, outcome, override = null }) {
  const out = {};
  for (const source of PUBLICATION_SOURCES) {
    if (override) {
      out[source] = override;
      continue;
    }
    if (excluded.some((entry) => entry.source === source)) {
      out[source] = "excluded_error";
      continue;
    }
    if (!plan) {
      out[source] = "blocked";
      continue;
    }
    const step = plan.sources?.find((entry) => entry.source === source);
    if (!step || step.decision !== "refresh") {
      out[source] = "not_due";
      continue;
    }
    if (outcome === "recovery_required") {
      out[source] = "blocked";
      continue;
    }
    const result = cycle?.outcomes?.find((entry) => entry.source === source);
    out[source] = result?.status === "verified" ? "verified"
      : result?.status === "skipped" ? "blocked"
        : cycle === null ? "failed"
          : "failed";
  }
  return out;
}

/**
 * The known coverage of a failure: the canonical scopes the plan had due for that source. Unknown
 * coverage (no refresh step) restricts the whole canonical set.
 */
export function sdr1PublicationFailureScopes(plan) {
  const out = {};
  for (const source of PUBLICATION_SOURCES) {
    const step = plan?.sources?.find((entry) => entry.source === source);
    if (!step || step.decision !== "refresh" || !Array.isArray(step.scopes)) continue;
    const canonical = PUBLICATION_CANONICAL_SCOPES[source].scopes;
    const scopes = step.scopes.filter((scope) => canonical.includes(scope));
    if (scopes.length > 0) out[source] = scopes;
  }
  return out;
}
