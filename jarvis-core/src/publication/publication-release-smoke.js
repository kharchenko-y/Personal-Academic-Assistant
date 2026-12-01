// Offline release check for the published generation (#191 runbook, step 1). Runs the release's own
// publication code end to end against an already verified COPY of the World State, in temporary
// publication roots under a work directory: owner `enable` (the MCP's binding), one SDR-1 publisher
// attempt without any source contact (`not_due` for every granted source), the published MCP read
// compared with the live MCP read of the same copy (downgrade-only), a reset and lift check,
// and `revoke` refusal without leftover pins. No provider, no network, no production database, no scheduler, no MCP
// task. The result is bounded: codes, source ids, counts and booleans, never World State content.
import fs from "node:fs";
import path from "node:path";

import { runOwnerCommand } from "../cli/publication-owner.js";
import { createSdr1Publisher } from "../academic/sdr1-publication.js";
import { computeBindingSetId, publicationBindingFromConfig } from "../mcp/academic-refresh-config.js";
import { createPublishedRequestRunner, executeAcademicRefreshTool, runRequestWorker } from "../mcp/academic-refresh-server.js";
import { publicationPaths } from "./publication-store.js";

const SOURCES = Object.freeze(["moodle", "calendar", "gmail"]);
const SOURCE_FIELDS_DOWNGRADABLE = new Set(["status", "freshnessState", "limitations"]);
const RANK = Object.freeze({ complete: 0, partial: 1, insufficient: 2 });
// Pass B enables before the copy's evidence, so the publication's lift path can be exercised on
// the real data shape; it simulates "SDR-1 refreshed after the enable" and is labelled as such.
const SIMULATED_ENABLE_UNIX = 1_000_000_000;
const MAX_VIOLATIONS = 20;

function canonical(value) {
  return JSON.stringify(value, (key, inner) => (inner && typeof inner === "object" && !Array.isArray(inner)
    ? Object.fromEntries(Object.keys(inner).sort().map((name) => [name, inner[name]]))
    : inner));
}

const same = (left, right) => canonical(left) === canonical(right);
const isPublicationCode = (code) => typeof code === "string" && code.startsWith("publication_");

/**
 * Compare a published answer with the live answer of the same World State and evaluation time.
 * Allowed differences are the overlay's downgrades only: fresh_verified -> stale_verified,
 * fresh -> stale, appended `publication_*` limitations and warnings, a narrower coverage, and a
 * Gmail content assessment lowered to unknown/null. Anything else is a violation.
 */
export function publicationDowngradeDifferences(live, published) {
  const violations = [];
  const add = (code) => { if (violations.length < MAX_VIOLATIONS && !violations.includes(code)) violations.push(code); };
  if (live?.kind !== "academic_refresh" || live.academicRefresh?.outcome !== "success") add("live_not_success");
  if (published?.kind !== "academic_refresh" || published.academicRefresh?.outcome !== "success") add("published_not_success");
  if (violations.length > 0) return { identical: false, downgradedSources: [], violations };

  for (const key of new Set([...Object.keys(live), ...Object.keys(published)])) {
    if (key === "academicRefresh" || key === "gmailContentAssessment") continue;
    if (!same(live[key], published[key])) add(`field_changed:${key}`);
  }
  const liveCore = live.academicRefresh;
  const pubCore = published.academicRefresh;
  for (const key of new Set([...Object.keys(liveCore), ...Object.keys(pubCore)])) {
    if (["sources", "warnings", "coverage"].includes(key)) continue;
    if (!same(liveCore[key], pubCore[key])) add(`core_changed:${key}`);
  }

  const downgradedSources = [];
  liveCore.sources.forEach((liveSource, index) => {
    const pubSource = pubCore.sources[index];
    if (!pubSource || pubSource.sourceId !== liveSource.sourceId) { add("source_order_changed"); return; }
    const id = liveSource.sourceId;
    for (const key of new Set([...Object.keys(liveSource), ...Object.keys(pubSource)])) {
      if (!SOURCE_FIELDS_DOWNGRADABLE.has(key) && !same(liveSource[key], pubSource[key])) add(`source_changed:${id}:${key}`);
    }
    const statusOk = pubSource.status === liveSource.status
      || (liveSource.status === "fresh_verified" && pubSource.status === "stale_verified");
    const freshnessOk = pubSource.freshnessState === liveSource.freshnessState
      || (liveSource.freshnessState === "fresh" && pubSource.freshnessState === "stale");
    if (!statusOk) add(`status_not_downgrade:${id}`);
    if (!freshnessOk) add(`freshness_not_downgrade:${id}`);
    const kept = liveSource.limitations.every((code) => pubSource.limitations.includes(code));
    const extra = pubSource.limitations.filter((code) => !liveSource.limitations.includes(code));
    if (!kept) add(`limitation_removed:${id}`);
    if (!extra.every(isPublicationCode)) add(`limitation_added_not_publication:${id}`);
    if (pubSource.absenceClaimAllowed !== false) add(`absence_claim:${id}`);
    if (!same(liveSource, pubSource)) downgradedSources.push(id);
  });
  if (pubCore.sources.length !== liveCore.sources.length) add("source_count_changed");

  const liveWarnings = liveCore.warnings.map(canonical);
  const pubWarnings = pubCore.warnings.map(canonical);
  if (!liveWarnings.every((warning) => pubWarnings.includes(warning))) add("warning_removed");
  if (!pubCore.warnings.filter((warning) => !liveWarnings.includes(canonical(warning))).every((warning) => isPublicationCode(warning.code))) {
    add("warning_added_not_publication");
  }

  const liveCoverage = liveCore.coverage;
  const pubCoverage = pubCore.coverage;
  for (const key of new Set([...Object.keys(liveCoverage), ...Object.keys(pubCoverage)])) {
    if (["state", "freshVerifiedSources", "limitedSources"].includes(key)) continue;
    if (!same(liveCoverage[key], pubCoverage[key])) add(`coverage_changed:${key}`);
  }
  if (!(RANK[pubCoverage.state] >= RANK[liveCoverage.state])) add("coverage_widened");
  if (!pubCoverage.freshVerifiedSources.every((id) => liveCoverage.freshVerifiedSources.includes(id))) add("fresh_sources_widened");
  if (!liveCoverage.limitedSources.every((id) => pubCoverage.limitedSources.includes(id))) add("limited_sources_narrowed");
  if (pubCoverage.globalAbsenceClaimAllowed !== false) add("global_absence_claim");

  const liveGmail = live.gmailContentAssessment;
  const pubGmail = published.gmailContentAssessment;
  if (liveGmail !== undefined || pubGmail !== undefined) {
    const lowered = pubGmail?.assessment === "unknown" && pubGmail.limitedMessages === null
      && liveGmail?.assessment !== "not_applicable" && same({ ...liveGmail, assessment: "unknown", limitedMessages: null }, pubGmail);
    if (!same(liveGmail, pubGmail) && !lowered) add("gmail_assessment_not_downgrade");
  }
  return { identical: same(live, published), downgradedSources, violations };
}

function failureDomainCode(result) {
  const object = result?.structuredContent;
  return object?.kind === "adapter_failure" ? object.failure.domainCode ?? object.failure.code : null;
}

async function drain(runner, timeoutMs = 10_000) {
  const started = Date.now();
  while (runner.pool.used !== 0 && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // let the parent finish its pin bookkeeping after the last worker message
  await new Promise((resolve) => setTimeout(resolve, 50));
  return runner.pool.used === 0;
}

function entries(dir) {
  try {
    return fs.readdirSync(dir).length;
  } catch {
    return null;
  }
}

/**
 * @param {object} options
 * @param {string} options.copyPath     absolute path of a verified World State copy (never production)
 * @param {string} options.workDir      absolute, existing, empty work directory (printable ASCII)
 * @param {object} options.binding      the MCP's { moodleAccount, calendarMode, calendarAccount, gmailMode, gmailAccount }
 * @param {string[]} options.grantedSources  the SDR-1 grant's sources (each must be bound)
 * @param {number} [options.nowUnix]
 */
export async function runPublicationReleaseSmoke({ copyPath, workDir, binding, grantedSources, nowUnix = Math.floor(Date.now() / 1_000) }) {
  if (!path.isAbsolute(copyPath) || !path.isAbsolute(workDir)) throw new TypeError("absolute paths are required");
  if (!fs.existsSync(copyPath) || !fs.statSync(workDir).isDirectory() || fs.readdirSync(workDir).length !== 0) {
    throw new TypeError("an existing copy and an empty work directory are required");
  }
  if (!Array.isArray(grantedSources) || grantedSources.length === 0
    || !grantedSources.every((source) => SOURCES.includes(source)) || new Set(grantedSources).size !== grantedSources.length) {
    throw new TypeError("granted sources must be distinct publication sources");
  }
  const base = {
    dbPath: copyPath,
    moodleAccount: binding.moodleAccount,
    calendarMode: binding.calendarMode,
    calendarAccount: binding.calendarMode === "bound" ? binding.calendarAccount : null,
    gmailMode: binding.gmailMode,
    gmailAccount: binding.gmailMode === "bound" ? binding.gmailAccount : null,
    storeRole: "test",
    runningSha: "unknown",
    instanceId: "release-publication-smoke",
  };
  const mcpBindingSetId = computeBindingSetId(publicationBindingFromConfig(base));
  const live = Object.freeze({ ...base, bindingSetId: mcpBindingSetId, readSource: "live_world_state", publicationRoot: null });
  const runner = createPublishedRequestRunner();
  const call = (config, workerRunner) => executeAcademicRefreshTool({
    args: {}, config, deadlineAtMs: Date.now() + 20_000, requestEvaluationUnix: nowUnix, workerRunner,
  });

  const result = {
    ok: false,
    bindingSetIdMatches: false,
    liveKind: null,
    passes: [],
    revoke: null,
    leftovers: null,
  };
  const liveAnswer = await call(live, runRequestWorker);
  result.liveKind = liveAnswer.structuredContent.kind === "academic_refresh"
    ? `academic_refresh:${liveAnswer.structuredContent.academicRefresh.outcome}` : "adapter_failure";

  const ownerBinding = {
    moodle: { mode: "bound", account: base.moodleAccount },
    calendar: { mode: base.calendarMode, account: base.calendarAccount },
    gmail: { mode: base.gmailMode, account: base.gmailAccount },
  };
  const boundSources = SOURCES.filter((source) => ownerBinding[source].mode === "bound");
  const passes = [
    { name: "enable_now", enableAtUnix: nowUnix },
    { name: "enable_before_evidence_simulated", enableAtUnix: SIMULATED_ENABLE_UNIX },
  ];
  const roots = [];
  for (const pass of passes) {
    const root = path.join(workDir, `published-${roots.length + 1}`);
    fs.mkdirSync(root);
    roots.push(root);
    const outcome = {
      name: pass.name, enable: null, begin: null, publication: null,
      restrictedSources: [], resetSourcesInAnswer: [], comparison: null,
    };
    try {
      const enabled = await runOwnerCommand({ command: "enable", root, binding: ownerBinding, fresh: false }, { nowUnix: pass.enableAtUnix });
      outcome.enable = { epoch: enabled.applied?.epoch ?? null, bindingSetIdMatches: enabled.applied?.bindingSetId === mcpBindingSetId };
      result.bindingSetIdMatches = outcome.enable.bindingSetIdMatches && (result.passes.length === 0 || result.bindingSetIdMatches);
      const publisher = createSdr1Publisher({ root, dbPath: copyPath });
      const attempt = await publisher.begin({ sources: grantedSources, nowUnix });
      outcome.begin = attempt.status === "started" ? "started" : `${attempt.status}:${attempt.code}`;
      if (attempt.status === "started") {
        const sources = Object.fromEntries(grantedSources.map((source) => [source, "not_due"]));
        const completed = await publisher.complete({ attempt, outcome: "completed", sources, publishCopy: true, nowUnix });
        outcome.publication = completed.code ? `${completed.status}:${completed.code}` : completed.status;
        outcome.restrictedSources = [...completed.restrictedSources];
        const published = Object.freeze({ ...live, readSource: "published_generation", publicationRoot: root });
        const publishedAnswer = await call(published, runner);
        outcome.comparison = publishedAnswer.structuredContent.kind === "adapter_failure"
          ? { identical: false, downgradedSources: [], violations: [`published_failure:${failureDomainCode(publishedAnswer)}`] }
          : publicationDowngradeDifferences(liveAnswer.structuredContent, publishedAnswer.structuredContent);
        outcome.textMatchesStructured = publishedAnswer.content[0].text === JSON.stringify(publishedAnswer.structuredContent);
        outcome.resetSourcesInAnswer = (publishedAnswer.structuredContent.academicRefresh?.sources ?? [])
          .filter((source) => source.limitations.includes("publication_reset"))
          .map((source) => source.sourceId);
      }
    } catch (error) {
      outcome.error = typeof error?.code === "string" && /^[a-z0-9_.-]{1,96}$/.test(error.code) ? error.code : "smoke_step_failed";
    }
    result.passes.push(outcome);
  }

  // rollback rehearsal on the first root: revoke, then a published read must refuse
  try {
    await runOwnerCommand({ command: "revoke", root: roots[0] }, { nowUnix: nowUnix + 1 });
    const refused = await call(Object.freeze({ ...live, readSource: "published_generation", publicationRoot: roots[0] }), runner);
    result.revoke = { refusedWith: failureDomainCode(refused) };
  } catch (error) {
    result.revoke = { refusedWith: null, error: typeof error?.code === "string" ? error.code : "revoke_failed" };
  }

  const drained = await drain(runner);
  result.leftovers = {
    readersDrained: drained,
    pins: roots.map((root) => entries(publicationPaths(root).pins)),
    staging: roots.map((root) => entries(publicationPaths(root).staging)),
  };

  const [initial, simulated] = result.passes;
  result.restrictionChecks = {
    initialResetConfirmed: same(initial.restrictedSources, boundSources),
    grantedSourcesLifted: grantedSources.filter((source) => initial.restrictedSources.includes(source)
      && !simulated.restrictedSources.includes(source)),
  };
  const passOk = (pass) => pass.begin === "started" && pass.publication === "published" && pass.comparison
    && pass.comparison.violations.length === 0 && pass.textMatchesStructured === true
    && same(pass.restrictedSources, pass.resetSourcesInAnswer) && !pass.error;
  result.ok = result.liveKind === "academic_refresh:success"
    && result.bindingSetIdMatches
    && result.passes.length === 2 && result.passes.every(passOk)
    && result.restrictionChecks.initialResetConfirmed
    && result.restrictionChecks.grantedSourcesLifted.length > 0
    && (simulated.restrictedSources.length > 0 || simulated.comparison?.identical === true)
    && result.revoke?.refusedWith === "publication_revoked"
    && drained
    && result.leftovers.pins.every((count) => count === 0)
    && result.leftovers.staging.every((count) => count === 0);
  return result;
}
