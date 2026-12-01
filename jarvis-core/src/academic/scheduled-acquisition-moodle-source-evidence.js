import { canonicalJson, sha256 } from "../canonical.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../freshness.js";
import { verifyReplay } from "../replay.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import { inspectWorldStateAccess } from "../world-state-access-ownership.js";
import { openReadOnlyStore } from "../read-only-store.js";
import { SCHEDULED_ACQUISITION_UNIT_ORDER } from "./scheduled-acquisition-grant.js";
import { deriveUntrustedScheduledMoodlePlanBinding } from "./scheduled-acquisition-moodle-plan-binding.js";
import {
  SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION,
  validateUntrustedScheduledAcquisitionUnitOutcomes,
} from "./scheduled-acquisition-unit-outcome-contract.js";

export const MOODLE_SOURCE_EVIDENCE_VERSION = "acq1-moodle-source-evidence-v1";
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEPENDENCY_ORDER = Object.freeze([
  "capabilities", "courses", "assignments", "submissions",
  "quizzes", "activityCompletion", "announcements", "courseUpdates",
]);
const POLICY_ORDER = Object.freeze(Object.keys(ACADEMIC_FRESHNESS_POLICY.sources));
const UNITS = new Set(SCHEDULED_ACQUISITION_UNIT_ORDER);
const RECORD_KEYS = [
  "sourceKey", "scope", "state", "phase", "errorCode", "before", "after",
];
const EVIDENCE_KEYS = [
  "version", "cycleId", "sourceAccount", "planDigest", "sourceKeys", "scopes",
  "ownerId", "ownerGeneration", "initialStateBinding", "finalStateBinding",
  "records", "status",
];
const NORMALIZED_EVIDENCE_KEYS = [...EVIDENCE_KEYS, "trust", "authoritative",
  "httpAttempts", "oauthAttempts", "providerContact", "publication"];
const BINDING = ["replayDigest", "durableFingerprint"];
const SOURCE_PLANNING_KEYS = ["candidatePlan", "reconciliation", "planBinding"];
const RUNTIME_FIELDS = [
  "runId","runtimeEpoch","installationId","databaseIdentity","grantRef",
  "accounts","codeIdentity","configIdentity","policyIdentity",
  "candidatePlanDigest","effectivePlanDigest",
];
const VALID_STATES = new Set(["verified", "failed", "unknown", "blocked"]);
export class MoodleSourceEvidenceError extends Error {
  constructor() {
    super("ACQ-1 Moodle source evidence cannot establish a bounded diagnostic");
    this.name = "MoodleSourceEvidenceError";
    this.code = "moodle_source_evidence_invalid";
  }
}
const invalid = () => { throw new MoodleSourceEvidenceError(); };
const plain = x => x !== null && typeof x === "object" && !Array.isArray(x) &&
  Object.getPrototypeOf(x) === Object.prototype;
function exact(x, keys) {
  if (!plain(x) || Object.keys(x).length !== keys.length ||
    keys.some(k => !Object.hasOwn(x,k))) invalid();
}
const digest = x => typeof x === "string" && DIGEST.test(x);
const ident = x => typeof x === "string" && ID.test(x);
function bind(x) {
  exact(x,BINDING);
  if (!digest(x.replayDigest) || !digest(x.durableFingerprint)) invalid();
  return Object.freeze({ replayDigest:x.replayDigest, durableFingerprint:x.durableFingerprint });
}
function same(a,b) {
  return a.replayDigest === b.replayDigest && a.durableFingerprint === b.durableFingerprint;
}
function arrayEqual(a,b) {
  return Array.isArray(a) && a.length === b.length && a.every((x,i)=>x===b[i]);
}
// The planning diagnostic is caller-visible untrusted data. Compare descriptor
// values against the freshly derived, branded result; never JSON-serialize
// caller arrays/objects before ruling out executable accessors and keys.
function sameClosedData(candidate, expected) {
  const seen=new WeakSet();
  let nodes=0;
  function visit(a,b,depth) {
    if (++nodes>2048 || depth>32) return false;
    if (b===null || typeof b!=="object") return Object.is(a,b);
    const array=Array.isArray(b);
    if (!a || typeof a!=="object" || Array.isArray(a)!==array ||
      Object.getPrototypeOf(a)!==(array?Array.prototype:Object.prototype) ||
      seen.has(a)) return false;
    seen.add(a);
    const expectedKeys=Reflect.ownKeys(b);
    const actualKeys=Reflect.ownKeys(a);
    if (expectedKeys.length!==actualKeys.length ||
      actualKeys.some(k=>typeof k!=="string" || !expectedKeys.includes(k))) return false;
    for(const key of expectedKeys) {
      const descriptor=Object.getOwnPropertyDescriptor(a,key);
      const trusted=Object.getOwnPropertyDescriptor(b,key);
      if (!descriptor || !Object.hasOwn(descriptor,"value") ||
        !Object.hasOwn(trusted,"value") || !visit(descriptor.value,trusted.value,depth+1)) return false;
    }
    return true;
  }
  return visit(candidate,expected,0);
}
function orderedSelection(sourceKeys,scopes) {
  if (!Array.isArray(sourceKeys) || !Array.isArray(scopes) ||
    sourceKeys.length === 0 || sourceKeys.length > DEPENDENCY_ORDER.length ||
    sourceKeys.length !== scopes.length ||
    !arrayEqual(sourceKeys, POLICY_ORDER.filter(x=>sourceKeys.includes(x))) ||
    !arrayEqual(scopes, sourceKeys.map(x=>ACADEMIC_FRESHNESS_POLICY.sources[x]?.scope))) invalid();
  return DEPENDENCY_ORDER.filter(x=>sourceKeys.includes(x));
}
const localMoodleRunBoundaries = new WeakMap();
const LOCAL_SOURCE_TYPE = 'vu_moodle';
const RUN_ERROR = /^[a-z][a-z0-9_]{0,79}$/;
const exactClock = unix => new Date(unix * 1000).toISOString();
function localLatestRuns(dbPath, account, order) {
  let read;
  try {
    read=openReadOnlyStore(dbPath);
    const status=read.getStatus();
    if (read.integrityCheck()!=="ok" || status?.activeLocks!==0) invalid();
    return order.map(key=>{
      const scope=ACADEMIC_FRESHNESS_POLICY.sources[key].scope;
      const latest=read.getLatestRunForScope({
        sourceType:LOCAL_SOURCE_TYPE,sourceAccount:account,scope,
      });
      return Object.freeze({sourceKey:key,scope,latestRunId:latest?.id??null});
    });
  } catch { invalid(); } finally {try {read?.close();} catch {invalid();}}
}
export function captureMoodleSourceCycleRunBoundary({
  dbPath,cycleId,sourceAccount,sourceKeys,scopes,initialStateBinding,startedAtUnix,
}={}) {
  try {
    if (typeof dbPath!=="string" || !ident(cycleId) ||
      typeof sourceAccount!=="string" || !ACCOUNT.test(sourceAccount) ||
      !Number.isSafeInteger(startedAtUnix) || startedAtUnix<1) invalid();
    const order=orderedSelection(sourceKeys,scopes);
    const initial=bind(initialStateBinding);
    const actual=inspectMoodleSourceWorldBinding({dbPath});
    if (actual.ownerPresent || actual.barrierPresent || !same(actual.binding,initial)) invalid();
    const baseline=localLatestRuns(dbPath,sourceAccount,order);
    const token=Object.freeze(Object.create(null));
    localMoodleRunBoundaries.set(token,{
      dbPath,cycleId,sourceAccount,startedAtUnix,
      sourceKeys:Object.freeze([...sourceKeys]),scopes:Object.freeze([...scopes]),
      initial,baseline:Object.freeze(baseline),consumed:false,
    });
    return token;
  } catch { invalid(); }
}
function requireOwnerReleasedStoppedMoodleFailure({
  dbPath, cycle, aggregate, evidence, actual, localRunBoundary,
}) {
  const proof=localMoodleRunBoundaries.get(localRunBoundary);
  if (!proof || proof.consumed) invalid();
  // Consumption is deliberate: a stale witness cannot be replayed on a
  // different cycle or after new local writes. It provides no grant authority.
  proof.consumed=true;
  const rows=evidence.records;
  const failureIndex=rows.findIndex(r=>r.state==="failed" || r.state==="unknown");
  if (proof.dbPath!==dbPath || proof.cycleId!==cycle.cycleId ||
    proof.sourceAccount!==evidence.sourceAccount ||
    !arrayEqual(proof.sourceKeys,evidence.sourceKeys) ||
    !arrayEqual(proof.scopes,evidence.scopes) ||
    !same(proof.initial,evidence.initialStateBinding) ||
    proof.startedAtUnix!==cycle.startedAtUnix ||
    // ACQ-1/T3 explicitly instruments completionNowUnix as nowUnix + 1.
    // The pre-cycle token carries the exact start; a missing, early,
    // non-integral, unrelated or excessive completion is never accepted.
    !Number.isSafeInteger(cycle.startedAtUnix) ||
    !Number.isSafeInteger(cycle.completedAtUnix) ||
    !Number.isSafeInteger(proof.startedAtUnix+1) ||
    cycle.completedAtUnix!==proof.startedAtUnix+1 ||
    cycle.status!=="stopped" || cycle.recoveryRequired!==false ||
    cycle.stopReason!=="moodle_failed" || cycle.ownershipAcquired!==true ||
    cycle.terminalErrorCode!==null ||
    aggregate.status!=="failed" || aggregate.phase!=="execute" ||
    aggregate.errorCode!=="moodle_source_failed" || aggregate.recoveryCode!==null ||
    aggregate.retryCount!==0 ||
    evidence.status==="verified" || evidence.ownerGeneration!==0 ||
    !Array.isArray(cycle.sourceOrder) ||
    !arrayEqual(cycle.sourceOrder,["moodle","calendar","gmail"]) ||
    cycle.finalReplayDigest!==aggregate.nextReplayDigest ||
    cycle.finalOwnerGeneration!==aggregate.generationAfter ||
    // A settled *coordinator* G1 generation does not rewrite original G0
    // source evidence. Without a verified prefix, this remains G0/R0.
    (failureIndex===0 ? (
      aggregate.generationBefore!==0 || aggregate.generationAfter!==0 ||
      aggregate.nextReplayDigest!==evidence.initialStateBinding.replayDigest
    ) : (
      failureIndex!==1 || cycle.initialOwnerGeneration!==0 ||
      aggregate.generationBefore!==1 || aggregate.generationAfter!==1 ||
      aggregate.nextReplayDigest!==evidence.finalStateBinding.replayDigest ||
      evidence.finalStateBinding.replayDigest===evidence.initialStateBinding.replayDigest
    )) ||
    cycle.finalReplayDigest!==actual.binding.replayDigest ||
    actual.ownerPresent || actual.barrierPresent) invalid();

  if (failureIndex<0 || failureIndex!==rows.filter(r=>r.state==="verified").length ||
    rows[failureIndex].phase!=="entered" ||
    !rows.slice(0,failureIndex).every(r=>r.state==="verified" && r.phase==="entered") ||
    !rows.slice(failureIndex+1).every(r=>r.state==="blocked" &&
      r.phase==="not_entered" && r.errorCode==="blocked_dependency")) invalid();
  // readOnlyStore.latest is historically scoped, NOT run- or cycle-scoped.
  // Require a NEW local row ID after the in-process pre-cycle snapshot, with
  // matching account/scope, fixed ACQ-1 time and checkpoint (for the prefix).
  // Timestamp alone is deliberately never sufficient proof of correlation.
  let read;
  try {
    read=openReadOnlyStore(dbPath);
    if (read.integrityCheck()!=="ok" || read.getStatus()?.activeLocks!==0) invalid();
    for (let i=0;i<=failureIndex;i++) {
      const row=rows[i],before=proof.baseline[i];
      if (before.sourceKey!==row.sourceKey || before.scope!==row.scope) invalid();
      const identity={sourceType:LOCAL_SOURCE_TYPE,
        sourceAccount:evidence.sourceAccount,scope:row.scope};
      const latest=read.getLatestRunForScope(identity);
      if (!latest || !ident(latest.id) || latest.id===before.latestRunId ||
        latest.triggerName!=="supervised_acquisition" ||
        latest.operationMode!=="read_only" ||
        latest.startedAt!==exactClock(proof.startedAtUnix) ||
        latest.finishedAt!==exactClock(proof.startedAtUnix)) invalid();
      if (i<failureIndex) {
        const projection=read.getProjectionScope(identity);
        const checkpoint=read.getCheckpoint(identity);
        if (latest.status!=="verified" || latest.errorCode!==null ||
          projection?.status!=="verified" || !checkpoint ||
          projection.lastCompleteRunId!==latest.id ||
          checkpoint.lastCompleteRunId!==latest.id) invalid();
      } else if (latest.status!=="failed" ||
        typeof latest.errorCode!=="string" ||
        !RUN_ERROR.test(latest.errorCode)) invalid();
    }
  } catch { invalid(); } finally {try {read?.close();} catch {invalid();}}
}

// LOCAL EXPERIMENTAL ONLY. This text is injected into the existing C2B1
// source module; it does not mint provider rights, durable grants, or proof of
// provider freshness. The caller's token is an opaque pre-cycle local witness.
export function armOfflineMoodlePrefixSettlement({
  localRunBoundary,candidatePlan,reconciliation,planBinding,
  expectedRunId,sourceAccount,initialStateBinding,
}={}) {
  const proof=localMoodleRunBoundaries.get(localRunBoundary);
  if (!proof || proof.consumed || proof.armed ||
    proof.cycleId!==expectedRunId || proof.sourceAccount!==sourceAccount ||
    !same(proof.initial,bind(initialStateBinding)) ||
    !arrayEqual(proof.sourceKeys,["courses","capabilities"]) ||
    !arrayEqual(proof.scopes,["active_courses","source_capabilities"]) ||
    process.env.JARVIS_OPERATION_MODE!=="halt" ||
    process.env.JARVIS_ALLOW_NETWORK!=="false") invalid();
  let derived;
  try {
    derived=deriveUntrustedScheduledMoodlePlanBinding({
      candidatePlan,reconciliation,expectedRunId,sourceAccount,initialStateBinding,
    });
  } catch { invalid(); }
  if (!sameClosedData(planBinding,derived) ||
    !arrayEqual(derived.selectedUnitIds,["moodle:capabilities","moodle:courses"]) ||
    !arrayEqual(derived.sourcePlanInputs.sourceKeys,proof.sourceKeys) ||
    !arrayEqual(derived.sourcePlanInputs.scopes,proof.scopes) ||
    derived.sourcePlanInputs.cycleId!==proof.cycleId ||
    derived.providerReadAuthorized!==false || derived.authoritative!==false) invalid();
  proof.armed=true;
  return localRunBoundary;
}
export function isArmedOfflineMoodlePrefixSettlement({
  localRunBoundary,dbPath,cycleId,sourceAccount,sourceKeys,scopes,
  initialReplayDigest,startedAtUnix,
}={}) {
  const proof=localMoodleRunBoundaries.get(localRunBoundary);
  return Boolean(proof && proof.armed && !proof.consumed && !proof.settlementUsed &&
    proof.dbPath===dbPath && proof.cycleId===cycleId &&
    proof.sourceAccount===sourceAccount &&
    proof.startedAtUnix===startedAtUnix &&
    proof.initial.replayDigest===initialReplayDigest &&
    arrayEqual(proof.sourceKeys,sourceKeys) &&
    arrayEqual(proof.scopes,scopes));
}
export function verifyOfflineMoodlePrefixSettlement({
  localRunBoundary,dbPath,cycleId,sourceAccount,sourceKeys,scopes,
  ownerId,ownerGeneration,previousReplayDigest,startedAtUnix,sourceEvidence,
}={}) {
  if (!isArmedOfflineMoodlePrefixSettlement({
    localRunBoundary,dbPath,cycleId,sourceAccount,sourceKeys,scopes,
    initialReplayDigest:previousReplayDigest,startedAtUnix,
  })) invalid();
  const proof=localMoodleRunBoundaries.get(localRunBoundary);
  // A failed/ambiguous check cannot be retried with the same authority token.
  proof.settlementUsed=true;
  if (ownerGeneration!==0 || !ident(ownerId) ||
    !Number.isSafeInteger(startedAtUnix) ||
    proof.initial.replayDigest!==previousReplayDigest) invalid();
  // executeMoodleStep already normalized the exact wire receipt using
  // normalizeMoodleSourceEvidence before invoking this function. It carries
  // additional untrusted presentation fields, so it is NOT a wire DTO to
  // normalize again. Require its fully frozen, locally verified shape.
  const evidence=sourceEvidence;
  if (!evidence || !Object.isFrozen(evidence) ||
    evidence.trust!=="untrusted" || evidence.authoritative!==false ||
    evidence.cycleId!==cycleId || evidence.sourceAccount!==sourceAccount ||
    evidence.ownerId!==ownerId || evidence.ownerGeneration!==ownerGeneration ||
    !arrayEqual(evidence.sourceKeys,sourceKeys) ||
    !arrayEqual(evidence.scopes,scopes) ||
    evidence.planDigest!==computeMoodleSourceEvidencePlanDigest({
      cycleId,sourceAccount,sourceKeys,scopes,
    }) || !Array.isArray(evidence.records) ||
    !Object.isFrozen(evidence.records)) invalid();
  const records=evidence.records;
  if (records.length!==2 || records[0].sourceKey!=="capabilities" ||
    records[0].state!=="verified" || records[0].phase!=="entered" ||
    records[1].sourceKey!=="courses" ||
    !["failed","unknown"].includes(records[1].state) ||
    records[1].phase!=="entered" || evidence.status==="verified" ||
    !same(records[0].before,proof.initial) ||
    !same(records[1].before,records[0].after) ||
    !same(evidence.finalStateBinding,records[0].after) ||
    records[0].after.replayDigest===previousReplayDigest) invalid();
  // Local World State is independently inspected, and still MUST be owned by
  // this coordinator's original G0/R0 generation with no barrier/lease residue.
  const access=inspectWorldStateAccess(dbPath);
  if (access.owner?.ownerId!==ownerId || access.owner.generation!==0 ||
    access.owner.expectedReplayDigest!==previousReplayDigest ||
    access.owner.initialReplayDigest!==previousReplayDigest ||
    access.publication!==null || access.leases.length!==0) invalid();
  const actual=inspectMoodleSourceWorldBinding({dbPath,ownerId,generation:0});
  if (actual.binding.replayDigest!==records[0].after.replayDigest) invalid();
  let read;
  try {
    read=openReadOnlyStore(dbPath);
    if (read.integrityCheck()!=="ok" || read.getStatus()?.activeLocks!==0) invalid();
    for (let i=0;i<2;i++) {
      const row=records[i],boundary=proof.baseline[i];
      if (boundary.sourceKey!==row.sourceKey || boundary.scope!==row.scope) invalid();
      const identity={sourceType:LOCAL_SOURCE_TYPE,sourceAccount,scope:row.scope};
      const latest=read.getLatestRunForScope(identity);
      if (!latest || !ident(latest.id) || latest.id===boundary.latestRunId ||
        latest.triggerName!=="supervised_acquisition" ||
        latest.operationMode!=="read_only" ||
        latest.startedAt!==exactClock(proof.startedAtUnix) ||
        latest.finishedAt!==exactClock(proof.startedAtUnix)) invalid();
      if (i===0) {
        const projection=read.getProjectionScope(identity);
        const checkpoint=read.getCheckpoint(identity);
        if (latest.status!=="verified" || latest.errorCode!==null ||
          projection?.status!=="verified" || !checkpoint ||
          projection.lastCompleteRunId!==latest.id ||
          checkpoint.lastCompleteRunId!==latest.id) invalid();
      } else if (latest.status!=="failed" ||
        typeof latest.errorCode!=="string" || !RUN_ERROR.test(latest.errorCode)) invalid();
    }
  } catch { invalid(); } finally {try {read?.close();} catch {invalid();}}
  // Recheck lock/barrier after closing the observer's read lease. The existing
  // advance primitive independently rechecks quiescence and matched replay.
  const after=inspectWorldStateAccess(dbPath);
  if (after.owner?.ownerId!==ownerId || after.owner.generation!==0 ||
    after.owner.expectedReplayDigest!==previousReplayDigest ||
    after.publication!==null || after.leases.length!==0) invalid();
  return Object.freeze({
    previousReplayDigest,
    nextReplayDigest:actual.binding.replayDigest,
    generationBefore:0,
    verifiedPrefixSource:"capabilities",
    trust:"untrusted",authoritative:false,
  });
}

const freeze = x => {
  if (x && typeof x === "object") {
    for (const value of Object.values(x)) freeze(value);
    Object.freeze(x);
  }
  return x;
};

/** Exact, deterministic ACQ-1 plan identity; never an authorization capability. */
export function computeMoodleSourceEvidencePlanDigest({ cycleId, sourceAccount, sourceKeys, scopes }) {
  if (!ident(cycleId) || typeof sourceAccount !== "string" || !ACCOUNT.test(sourceAccount)) invalid();
  orderedSelection(sourceKeys,scopes);
  return sha256(canonicalJson({
    version:MOODLE_SOURCE_EVIDENCE_VERSION,cycleId,sourceAccount,
    sourceKeys:[...sourceKeys],scopes:[...scopes],
  }));
}

/** Read the actual temp/local World State, not a claimed replay digest. */
export function inspectMoodleSourceWorldBinding({ dbPath, ownerId = null, generation = null } = {}) {
  try {
    const replay = verifyReplay(dbPath);
    if (replay.matched !== true || !digest(replay.actualDigest)) invalid();
    const durable = computeWorldStateDurableFingerprint(dbPath);
    if (!digest(durable)) invalid();
    const access = inspectWorldStateAccess(dbPath);
    if (ownerId !== null && (access.owner?.ownerId !== ownerId ||
      access.owner.generation !== generation || access.publication !== null)) invalid();
    return Object.freeze({
      binding:Object.freeze({replayDigest:replay.actualDigest,durableFingerprint:durable}),
      ownerId:access.owner?.ownerId ?? null,
      generation:access.owner?.generation ?? null,
      ownerPresent:access.owner !== null,
      barrierPresent:access.publication !== null,
    });
  } catch { invalid(); }
}

/**
 * Closed, source-qualified diagnostic normalization. The result is never
 * authority, even if an operator supplies an apparently verified record.
 */
export function normalizeMoodleSourceEvidence(value, expected) {
  try {
    exact(expected,["cycleId","sourceAccount","sourceKeys","scopes","ownerId","ownerGeneration"]);
    exact(value,EVIDENCE_KEYS);
    if (value.version !== MOODLE_SOURCE_EVIDENCE_VERSION ||
      value.cycleId !== expected.cycleId || value.sourceAccount !== expected.sourceAccount ||
      value.ownerId !== expected.ownerId || value.ownerGeneration !== expected.ownerGeneration ||
      !ident(value.cycleId) || !ident(value.ownerId) ||
      !Number.isSafeInteger(value.ownerGeneration) || value.ownerGeneration < 0 ||
      !arrayEqual(value.sourceKeys,expected.sourceKeys) ||
      !arrayEqual(value.scopes,expected.scopes)) invalid();
    const order=orderedSelection(expected.sourceKeys,expected.scopes);
    if (value.planDigest !== computeMoodleSourceEvidencePlanDigest(expected) ||
      !Array.isArray(value.records) || value.records.length !== order.length ||
      !["verified","failed","unknown"].includes(value.status)) invalid();
    const initial=bind(value.initialStateBinding);
    let current=initial;
    let terminal=false;
    const records=[];
    for (let i=0;i<order.length;i++) {
      const row=value.records[i]; exact(row,RECORD_KEYS);
      if (row.sourceKey !== order[i] ||
        row.scope !== ACADEMIC_FRESHNESS_POLICY.sources[order[i]].scope ||
        !VALID_STATES.has(row.state) || !["entered","not_entered"].includes(row.phase) ||
        (row.errorCode !== null && !["moodle_provider_read_failed","moodle_ingestion_failed",
          "moodle_evidence_unavailable","blocked_dependency"].includes(row.errorCode))) invalid();
      const before=bind(row.before);
      if (!same(before,current)) invalid();
      let after=null;
      if (row.state==="verified") {
        if (terminal || row.phase!=="entered" || row.errorCode!==null) invalid();
        after=bind(row.after);
        current=after;
      } else if(row.state==="failed" || row.state==="unknown") {
        if (terminal || row.phase!=="entered" || row.after!==null ||
          row.errorCode===null) invalid();
        terminal=true;
      } else {
        if (!terminal || row.phase!=="not_entered" || row.after!==null ||
          row.errorCode!=="blocked_dependency") invalid();
      }
      records.push({sourceKey:row.sourceKey,scope:row.scope,state:row.state,
        phase:row.phase,errorCode:row.errorCode,before,after});
    }
    if ((value.status==="verified")===terminal ||
      (value.status==="failed" && !records.some(x=>x.state==="failed")) ||
      (value.status==="unknown" && !records.some(x=>x.state==="unknown")) ||
      !same(bind(value.finalStateBinding),current)) invalid();
    return freeze({
      version:MOODLE_SOURCE_EVIDENCE_VERSION,trust:"untrusted",authoritative:false,
      cycleId:value.cycleId,sourceAccount:value.sourceAccount,planDigest:value.planDigest,
      sourceKeys:[...value.sourceKeys],scopes:[...value.scopes],
      ownerId:value.ownerId,ownerGeneration:value.ownerGeneration,
      initialStateBinding:initial,finalStateBinding:current,records,status:value.status,
      httpAttempts:null,oauthAttempts:null,providerContact:"unknown",
      publication:"unknown",
    });
  } catch { invalid(); }
}

/**
 * Convert exact source scopes to the existing C1a closed *untrusted* envelope.
 * No applyUnitOutcome, journal mutation, grant mint, or provider transaction.
 */
export function buildUntrustedScheduledMoodleSourceOutcomes({
  dbPath, cycle, sourceEvidence, schedulerContext, sourcePlanning, localRunBoundary,
} = {}) {
  try {
    if (!plain(cycle) || !plain(schedulerContext) ||
      RUNTIME_FIELDS.some(k=>!Object.hasOwn(schedulerContext,k)) ||
      Object.keys(schedulerContext).length !== RUNTIME_FIELDS.length) invalid();
    // A caller-owned planning DTO is not an admission or dispatch permit:
    // recompute from the real in-process branded reconciliation every time.
    exact(sourcePlanning, SOURCE_PLANNING_KEYS);
    if (cycle.cycleId !== schedulerContext.runId ||
      !Array.isArray(cycle.outcomes) || cycle.outcomes[0]?.source !== "moodle" ||
      !["completed","stopped","recovery_required"].includes(cycle.status)) invalid();
    const raw=sourceEvidence ?? cycle.moodleSourceEvidence;
    if (!plain(raw)) invalid();
    const exp={cycleId:cycle.cycleId,sourceAccount:schedulerContext.accounts?.moodle,
      sourceKeys:cycle.outcomes[0].sourceKeys,scopes:cycle.outcomes[0].scopes,
      ownerId:raw.ownerId,ownerGeneration:cycle.initialOwnerGeneration};
    // The cycle deliberately exports a normalized, untrusted diagnostic.
    // Permit that exact representation as well as the exact raw source wire.
    // Never discard unknown fields or let a caller provide its own authority.
    let sourceWire=raw;
    if (Object.hasOwn(raw,"trust") || Object.hasOwn(raw,"authoritative")) {
      exact(raw,NORMALIZED_EVIDENCE_KEYS);
      if (raw.trust!=="untrusted" || raw.authoritative!==false ||
        raw.httpAttempts!==null || raw.oauthAttempts!==null ||
        raw.providerContact!=="unknown" || raw.publication!=="unknown") invalid();
      sourceWire=Object.fromEntries(EVIDENCE_KEYS.map(k=>[k,raw[k]]));
    }
    const evidence=normalizeMoodleSourceEvidence(sourceWire,exp);
    const aggregate=cycle.outcomes[0];
    // Do not prematurely equate coordinator G1/R1 with immutable source G0/R0.
    // This is ONLY a structural candidate check: it confers no settlement
    // authority. The current-run one-shot witness below MUST independently
    // prove every G1/R1 claim before any diagnostic is returned.
    const originalCoordinatorLineage =
      aggregate.generationBefore === evidence.ownerGeneration &&
      aggregate.previousReplayDigest === evidence.initialStateBinding.replayDigest;
    const candidateG1Lineage = cycle.status === "stopped" &&
      cycle.recoveryRequired === false && evidence.ownerGeneration === 0 &&
      aggregate.status === "failed" && evidence.status !== "verified" &&
      aggregate.generationBefore === 1 && aggregate.generationAfter === 1 &&
      aggregate.previousReplayDigest === evidence.finalStateBinding.replayDigest &&
      aggregate.nextReplayDigest === evidence.finalStateBinding.replayDigest &&
      evidence.initialStateBinding.replayDigest !== evidence.finalStateBinding.replayDigest;
    // For every other cycle status the original exact G0/R0 comparisons
    // remain mandatory. A bare claimed G1/R1 is never sufficient.
    if ((!originalCoordinatorLineage && !candidateG1Lineage) ||
      (aggregate.status === "verified") !== (evidence.status === "verified") ||
      (cycle.status === "completed" && evidence.status !== "verified") ||
      (aggregate.status === "verified" && (
        aggregate.nextReplayDigest !== evidence.finalStateBinding.replayDigest ||
        aggregate.generationAfter !== evidence.ownerGeneration +
          (evidence.initialStateBinding.replayDigest === evidence.finalStateBinding.replayDigest ? 0 : 1)
      ))) invalid();
    if (evidence.initialStateBinding.replayDigest !== cycle.initialReplayDigest ||
      !ident(schedulerContext.runId)) invalid();
    const verifiedPlanBinding = deriveUntrustedScheduledMoodlePlanBinding({
      candidatePlan:sourcePlanning.candidatePlan,
      reconciliation:sourcePlanning.reconciliation,
      expectedRunId:schedulerContext.runId,
      sourceAccount:schedulerContext.accounts?.moodle,
      initialStateBinding:evidence.initialStateBinding,
    });
    if (!plain(sourcePlanning.planBinding) ||
      !sameClosedData(sourcePlanning.planBinding,verifiedPlanBinding) ||
      schedulerContext.candidatePlanDigest !== verifiedPlanBinding.schedulerCandidatePlanDigest ||
      schedulerContext.effectivePlanDigest !== verifiedPlanBinding.schedulerEffectivePlanDigest ||
      schedulerContext.runtimeEpoch !== sourcePlanning.reconciliation.singleFlightLease.runtimeEpoch ||
      schedulerContext.installationId !== sourcePlanning.reconciliation.invocationCapability.installationId ||
      schedulerContext.databaseIdentity !== sourcePlanning.reconciliation.invocationCapability.databaseIdentity ||
      schedulerContext.grantRef !== sourcePlanning.reconciliation.invocationCapability.grantRef ||
      canonicalJson(schedulerContext.accounts) !==
        canonicalJson(sourcePlanning.reconciliation.invocationCapability.accounts) ||
      schedulerContext.policyIdentity !== sourcePlanning.reconciliation.effectivePlan.policyIdentity ||
      !arrayEqual(verifiedPlanBinding.sourcePlanInputs.sourceKeys, evidence.sourceKeys) ||
      !arrayEqual(verifiedPlanBinding.sourcePlanInputs.scopes, evidence.scopes) ||
      verifiedPlanBinding.sourcePlanInputs.cycleId !== cycle.cycleId ||
      verifiedPlanBinding.sourcePlanInputs.sourceAccount !== evidence.sourceAccount ||
      !same(verifiedPlanBinding.initialStateBinding,evidence.initialStateBinding)) invalid();
    // Source-plan identity is derived independently from the *executed*
    // ACQ-1 source-owned selection; it is NOT either scheduler plan digest.
    const sourcePlanDigest = computeMoodleSourceEvidencePlanDigest({
      cycleId:cycle.cycleId,sourceAccount:evidence.sourceAccount,
      sourceKeys:aggregate.sourceKeys,scopes:aggregate.scopes,
    });
    if (sourcePlanDigest !== evidence.planDigest ||
      sourcePlanDigest !== computeMoodleSourceEvidencePlanDigest(verifiedPlanBinding.sourcePlanInputs)) invalid();
    // Independently inspect the *current* durable state: a mocked
    // verified_in_place response does not suffice, nor does owner residue.
    const actual=inspectMoodleSourceWorldBinding({dbPath});
    const exactSuccessor=same(actual.binding,evidence.finalStateBinding);
    if (actual.ownerPresent && (actual.ownerId!==evidence.ownerId ||
      actual.generation!==evidence.ownerGeneration)) invalid();
    // In-process pre-cycle run-ID evidence is mandatory only for a stopped
    // owner-released ordinary Moodle failure; historical rows never suffice.
    if (cycle.status==="stopped") {
      // For G1 this is the *mandatory* independent authorization boundary:
      // current-run IDs, verified prefix checkpoint, replay, clean release,
      // exact G0 source provenance and pre-cycle one-shot witness.
      requireOwnerReleasedStoppedMoodleFailure({
        dbPath,cycle,aggregate,evidence,actual,localRunBoundary,
      });
    }
    if (!originalCoordinatorLineage && !candidateG1Lineage) invalid();
    if (!exactSuccessor) {
      if (cycle.status==="recovery_required") {
        // Preserve the original strict owner-present recovery contract.
        if (evidence.status==="verified" || !actual.ownerPresent ||
          actual.barrierPresent) invalid();
      } else if (cycle.status!=="stopped") invalid();
      // The actual durable successor is never substituted for source evidence.
    }
    if (cycle.status==="completed" && (actual.ownerPresent || actual.barrierPresent ||
      cycle.finalReplayDigest !== actual.binding.replayDigest)) invalid();
    if (cycle.status!=="completed" && evidence.status==="verified" &&
      cycle.outcomes[0].status!=="verified") invalid();
    const ordered=SCHEDULED_ACQUISITION_UNIT_ORDER.filter(x=>
      x.startsWith("moodle:") && evidence.sourceKeys.includes(x.slice(7)));
    const lookup=new Map(evidence.records.map(x=>[x.sourceKey,x]));
    const units=ordered.map(unitId=>{
      const row=lookup.get(unitId.slice(7));
      if (!row) invalid();
      const notEntered=row.phase==="not_entered";
      const errorCode=notEntered?"blocked_dependency":
        row.state==="verified"?"publication_uncertain":
          "provider_contact_uncertain";
      return {
        unitId,disposition:notEntered?"blocked_pre_dispatch":"uncertain",
        dispatch:notEntered?"not_dispatched":"unknown",
        providerContact:"unknown",publication:"unknown",
        errorCode,retryNotBeforeUnix:null,httpAttempts:null,oauthAttempts:null,
        evidenceRefs:[],initialStateBinding:row.before,finalStateBinding:null,
      };
    });
    const envelope=validateUntrustedScheduledAcquisitionUnitOutcomes({
      version:SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION,
      ...schedulerContext,initialStateBinding:evidence.initialStateBinding,
      finalStateBinding:null,cycleStatus:"recovery_required",
      selectedUnits:ordered,units,
    });
    return Object.freeze({
      ...envelope,sourceEvidence:evidence,sourcePlanDigest,
      schedulerPlanBinding:verifiedPlanBinding,durableReplayVerified:true,
      sourceSuccessorBindingMatched:exactSuccessor,
      recoveryRequired:true,trust:"untrusted",authoritative:false,
    });
  } catch { invalid(); }
}
