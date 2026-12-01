import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalJson, sha256 } from "../canonical.js";
import {
  evaluateScheduledAcquisitionGrant, scheduledAcquisitionUnitDescriptor,
  SCHEDULED_ACQUISITION_UNIT_ORDER,
} from "./scheduled-acquisition-grant.js";
import {
  readScheduledAcquisitionJournal, scheduledAcquisitionGrantAccountingRef,
  SCHEDULED_ACQUISITION_JOURNAL_VERSION,
} from "./scheduled-acquisition-journal.js";
import { isScheduledAcquisitionInvocationCapability } from "./scheduled-acquisition-admission.js";
import { SCHEDULED_ACQUISITION_RECONCILIATION_VERSION } from "./scheduled-acquisition-reconciliation.js";
import {
  createScheduledAcquisitionMoodleRequestGate, SCHEDULED_MOODLE_GATE_VERSION,
} from "./scheduled-acquisition-moodle-request-gate.js";

export const SCHEDULED_MOODLE_PREPAID_BUDGET_VERSION = "acq2c-c2c-t2-offline-prepaid-budget-v1";
const HTTP_FUNCTIONS = Object.freeze({
  "moodle:capabilities": ["core_webservice_get_site_info"],
  "moodle:courses": ["core_webservice_get_site_info", "core_enrol_get_users_courses"],
  "moodle:assignments": ["mod_assign_get_assignments"],
  "moodle:submissions": ["mod_assign_get_submission_status"],
  "moodle:quizzes": ["mod_quiz_get_quizzes_by_courses"],
  "moodle:activityCompletion": ["core_webservice_get_site_info", "core_completion_get_activities_completion_status"],
  "moodle:announcements": ["mod_forum_get_forums_by_courses", "mod_forum_get_forum_discussions"],
  "moodle:courseUpdates": ["core_course_get_updates_since"],
});
const RECON_KEYS = [
  "version", "schedulerRunId", "status", "reason", "candidatePlanDigest",
  "effectivePlan", "effectivePlanDigest", "invocationCapability", "singleFlightLease",
  "wake", "nextEligibleAtUnix", "providerCalls", "oauthCalls",
  "providerWriteAuthorized", "externalWriteAuthorized", "modelExecutionAuthorized",
  "notificationAuthorized", "semanticEmailAuthorized", "missedRunsReplayed",
];
const INPUT_KEYS = [
  "simulationOnly", "journalPath", "expectedJournalDigest", "grant",
  "reconciliation", "nowUnix", "sharedHttpCap",
];
const GATE_KEYS = ["unitId", "observations", "offlineReplies"];
const OBS_KEYS = ["currentGrant", "currentKillSwitch", "currentWorldState", "readClock"];
const DESC_KEYS = ["kind", "functionName", "attemptIndex", "method", "operationId"];
const DIGEST = /^[a-f0-9]{64}$/;
const claimedCapabilities = new WeakSet(); // one allocator per in-process branded invocation
const matches = (a,b) => canonicalJson(a) === canonicalJson(b);
const sameArray = (a,b) => Array.isArray(a) && a.length===b.length && a.every((v,i)=>v===b[i]);
const integer = (x,lo,hi) => Number.isSafeInteger(x) && x>=lo && x<=hi;
const object = x => x!==null && typeof x==="object" && !Array.isArray(x) &&
  Object.getPrototypeOf(x)===Object.prototype;
function closed(x,keys) {
  if (!object(x)) return false;
  const own=Reflect.ownKeys(x);
  return own.length===keys.length && own.every(k=>typeof k==="string" && keys.includes(k) &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(x,k),"value"));
}
function closedInput(x) {
  if (!object(x)) return false;
  const own=Reflect.ownKeys(x);
  return own.every(k=>typeof k==='string' && INPUT_KEYS.includes(k) &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(x,k),'value')) &&
    INPUT_KEYS.filter(k=>k!=='sharedHttpCap').every(k=>own.includes(k));
}
function tempFile(p) {
  if (typeof p!=="string" || !path.isAbsolute(p)) return false;
  try {
    const temp=fs.realpathSync(os.tmpdir()),resolved=fs.realpathSync(p);
    return resolved.startsWith(temp+path.sep) && fs.statSync(resolved).isFile();
  } catch { return false; }
}
export class ScheduledMoodlePrepaidBudgetError extends Error {
  constructor(code="prepaid_binding_invalid") {
    super("Offline Moodle prepaid allocation refused");
    this.name="ScheduledMoodlePrepaidBudgetError";
    this.code=["prepaid_binding_invalid","prepaid_budget_exhausted",
      "prepaid_unit_invalid","prepaid_proof_not_available"].includes(code)
      ?code:"prepaid_binding_invalid";
  }
}
const refuse = code => {throw new ScheduledMoodlePrepaidBudgetError(code);};

/**
 * No journal writer: v3 already charged the WHOLE reservation at reconcile().
 * Local charges consume only a subset of that prepaid maximum. This is NOT
 * durable per-request evidence, inter-process exclusive dispatch, or a grant.
 */
export function createOfflineScheduledMoodlePrepaidBudget(input={}) {
  if (!closedInput(input) || input.simulationOnly!==true ||
    process.env.JARVIS_OPERATION_MODE!=="halt" ||
    process.env.JARVIS_ALLOW_NETWORK!=="false" ||
    !tempFile(input.journalPath) || !DIGEST.test(input.expectedJournalDigest) ||
    !integer(input.nowUnix,1,4_102_444_800)) refuse();
  const reconciliation=input.reconciliation, cap=reconciliation?.invocationCapability;
  if (!closed(reconciliation,RECON_KEYS) || !Object.isFrozen(reconciliation) ||
    reconciliation.version!==SCHEDULED_ACQUISITION_RECONCILIATION_VERSION ||
    reconciliation.status!=="admitted" || reconciliation.reason!==null ||
    !isScheduledAcquisitionInvocationCapability(cap) ||
    reconciliation.providerCalls!==0 || reconciliation.oauthCalls!==0 ||
    reconciliation.providerWriteAuthorized!==false ||
    reconciliation.externalWriteAuthorized!==false ||
    reconciliation.modelExecutionAuthorized!==false ||
    reconciliation.notificationAuthorized!==false ||
    reconciliation.semanticEmailAuthorized!==false ||
    !Array.isArray(reconciliation.effectivePlan?.units) ||
    !Array.isArray(cap.selectedUnits)) refuse();
  // All checks above are read-only; do not consume or mint C1b-J authority.
  let journal,grant;
  try {
    grant=evaluateScheduledAcquisitionGrant({
      grant:input.grant,nowUnix:input.nowUnix,
      installationId:cap.installationId,databaseIdentity:cap.databaseIdentity,
      accounts:cap.accounts,codeIdentity:input.grant.codeIdentity,
      configIdentity:input.grant.configIdentity,policyIdentity:cap.policyIdentity,
    });
    if (!grant.active) refuse();
    journal=readScheduledAcquisitionJournal({
      journalPath:input.journalPath,maxBytes:grant.grant.journalPolicy.maxBytes,
    });
  } catch { refuse(); }
  const g=grant.grant;
  const due=reconciliation.effectivePlan.units.filter(u=>u.disposition==="due").map(u=>u.unitId);
  const selected=SCHEDULED_ACQUISITION_UNIT_ORDER.filter(u=>cap.selectedUnits.includes(u));
  const runtime=journal.runs.filter(r=>r.state==="reserved" || r.state==="started");
  // The journal bytes alone do not bind a path. The in-process reconciliation
  // must supply the same single-flight lease and its existing lock record.
  const lease=reconciliation.singleFlightLease;
  const liveLease=()=>{
    try {
      const lock=JSON.parse(fs.readFileSync(lease.lockPath,"utf8"));
      return Object.isFrozen(lease) &&
        lease.version==="scheduled-acquisition-single-flight-lease-v1" &&
        lease.journalPath===path.resolve(input.journalPath) &&
        lease.lockPath===lease.journalPath+".scheduler-lock" &&
        lease.runId===cap.schedulerRunId &&
        lease.runtimeEpoch===cap.runtimeEpoch &&
        lock.version==="scheduled-acquisition-single-flight-v1" &&
        lock.journalPathHash===sha256(lease.journalPath) &&
        lock.runId===lease.runId && lock.runtimeEpoch===lease.runtimeEpoch;
    } catch { return false; }
  };
  if (!liveLease() || claimedCapabilities.has(cap) || runtime.length!==1 ||
    !sameArray(cap.selectedUnits,selected) || !sameArray(due,selected) ||
    selected.length<2 || selected.some(u=>!Object.hasOwn(HTTP_FUNCTIONS,u)) ||
    !selected.every(u=>g.admittedUnits.includes(u)) ||
    !Array.isArray(cap.selectedOperations) || cap.selectedOperations.length!==selected.length ||
    !closed(cap.requestBounds,selected) ||
    journal.version!==SCHEDULED_ACQUISITION_JOURNAL_VERSION ||
    journal.grantRef!==g.grantRef ||
    journal.grantAccountingRef!==scheduledAcquisitionGrantAccountingRef(g) ||
    journal.installationId!==g.installationId ||
    journal.databaseIdentity!==g.databaseIdentity ||
    journal.policyIdentity!==g.policyIdentity ||
    journal.runtimeEpoch!==cap.runtimeEpoch ||
    cap.grantRef!==g.grantRef ||
    cap.schedulerRunId!==reconciliation.schedulerRunId ||
    cap.candidatePlanDigest!==reconciliation.candidatePlanDigest ||
    cap.effectivePlanDigest!==reconciliation.effectivePlanDigest ||
    sha256(reconciliation.effectivePlan)!==reconciliation.effectivePlanDigest ||
    !matches(cap.accounts,g.accounts) ||
    cap.policyIdentity!==g.policyIdentity ||
    !integer(cap.expiresAtUnix,input.nowUnix+1,4_102_444_800) ||
    !matches(cap.initialStateBinding,runtime[0]?.initialStateBinding) ||
    !sameArray(runtime[0]?.unitIds,selected) ||
    runtime[0].runId!==cap.schedulerRunId ||
    runtime[0].runtimeEpoch!==cap.runtimeEpoch ||
    runtime[0].candidatePlanDigest!==cap.candidatePlanDigest ||
    runtime[0].effectivePlanDigest!==cap.effectivePlanDigest ||
    sha256(journal)!==input.expectedJournalDigest) refuse();
  const prepaid=runtime[0].reservedBudget;
  const byUnit=Object.fromEntries(selected.map(u=>[u,g.unitBudgets[u].httpAttemptLimit]));
  const sum=selected.reduce((n,u)=>n+byUnit[u],0);
  const expectedUnits=Object.fromEntries(SCHEDULED_ACQUISITION_UNIT_ORDER.map(u=>[u,selected.includes(u)?1:0]));
  if (!integer(sum,2,1000) || prepaid.httpAttempts!==sum ||
    prepaid.attempts!==selected.length ||
    !matches(prepaid.unitAttempts,expectedUnits) ||
    prepaid.oauthAttempts!==selected.reduce((s,u)=>s+g.unitBudgets[u].oauthAttemptLimit,0) ||
    prepaid.runtimeMs!==selected.reduce((s,u)=>s+g.unitBudgets[u].runtimeMsLimit,0) ||
    journal.budgetWindow.httpAttempts<sum ||
    journal.budgetWindow.httpAttempts>g.rollingBudget.httpAttemptLimit ||
    journal.budgetWindow.lastChargeAtUnix===null ||
    Object.entries(byUnit).some(([u,n])=>!integer(n,1,100)) ||
    selected.some((u,i)=>{
      const op=cap.selectedOperations[i],desc=scheduledAcquisitionUnitDescriptor(u);
      const bound=cap.requestBounds[u];
      return op?.unitId!==u || op.operationId!==desc.operationId ||
        op.queryId!==desc.queryId || !matches(op.dependencies,desc.dependencies) ||
        !g.allowedOperationIds.includes(op.operationId) ||
        !closed(bound,["httpAttempts","oauthAttempts","runtimeMs"]) ||
        bound.httpAttempts!==byUnit[u] ||
        bound.oauthAttempts!==g.unitBudgets[u].oauthAttemptLimit ||
        bound.runtimeMs!==g.unitBudgets[u].runtimeMsLimit;
    })) refuse();
  const shared=input.sharedHttpCap===undefined?sum:input.sharedHttpCap;
  if (!integer(shared,1,sum)) refuse();
  claimedCapabilities.add(cap);
  const used=Object.fromEntries(selected.map(u=>[u,0]));
  const gates=new Map();
  let attempted=0;
  const readSameReservation=()=>{
    // Before every debit: reject revoked/lost single-flight evidence, changed
    // journal reservation or foreign run. Still OFFLINE, not provider authority.
    if (!liveLease()) refuse("prepaid_proof_not_available");
    let current;
    try {current=readScheduledAcquisitionJournal({
      journalPath:input.journalPath,maxBytes:g.journalPolicy.maxBytes,
    });} catch {refuse();}
    if (sha256(current)!==input.expectedJournalDigest) refuse("prepaid_proof_not_available");
  };
  const snapshot=()=>Object.freeze({
    version:SCHEDULED_MOODLE_PREPAID_BUDGET_VERSION,trust:"simulation_only",
    authoritative:false,sourceHttpAttempts:null,sourceOauthAttempts:null,
    providerContact:"unknown",journalReservationHttp:sum,
    sharedLimit:shared,attemptedHttp:attempted,remainingHttp:shared-attempted,
    unitAttempts:Object.freeze({...used}),
    durablePerRequestAccounting:false,crossProcessExclusivity:false,
  });
  return Object.freeze({
    version:SCHEDULED_MOODLE_PREPAID_BUDGET_VERSION,trust:"simulation_only",
    authoritative:false,snapshot,
    createUnitTransport(spec={}) {
      if (!closed(spec,GATE_KEYS) || !selected.includes(spec.unitId) ||
        gates.has(spec.unitId)) refuse("prepaid_unit_invalid");
      if (!closed(spec.observations,OBS_KEYS) ||
        !OBS_KEYS.every(k=>typeof spec.observations[k]==="function") ||
        !Array.isArray(spec.offlineReplies)) refuse();
      const unitId=spec.unitId,desc=scheduledAcquisitionUnitDescriptor(unitId);
      const approved=Object.freeze({
        version:SCHEDULED_MOODLE_GATE_VERSION,operationId:desc.operationId,
        grantRef:g.grantRef,installationId:g.installationId,
        sourceAccount:g.accounts.moodle,runId:cap.schedulerRunId,
        planDigest:cap.effectivePlanDigest,
        worldStateDigest:cap.initialStateBinding.durableFingerprint,
        runtimeEpoch:cap.runtimeEpoch,unitId,
        allowedFunctions:Object.freeze([...HTTP_FUNCTIONS[unitId]]),
        totalHttpLimit:byUnit[unitId],
        unitHttpLimit:byUnit[unitId],
        deadlineUnix:cap.expiresAtUnix,
        startedMonotonicMs:cap.monotonicIssuedMs,
        runtimeLimitMs:cap.requestBounds[unitId].runtimeMs,
      });
      let underlying;
      try {
        underlying=createScheduledAcquisitionMoodleRequestGate({
          approved,offlineReplies:spec.offlineReplies,...spec.observations,
        });
      } catch {refuse();}
      const wrapped=async descriptor=>{
        if (!closed(descriptor,DESC_KEYS) || !Object.isFrozen(descriptor) ||
          descriptor.operationId!==desc.operationId ||
          !HTTP_FUNCTIONS[unitId].includes(descriptor.functionName) ||
          descriptor.kind!=="api" || descriptor.method!=="POST") {
          refuse("prepaid_unit_invalid");
        }
        if (attempted>=shared || used[unitId]>=byUnit[unitId]) {
          refuse("prepaid_budget_exhausted");
        }
        readSameReservation();
        // NO await between bounds validation and synchronous shared debit.
        attempted++;
        used[unitId]++;
        return underlying.beforeHttpAttempt(descriptor);
      };
      Object.defineProperty(wrapped,"offlineFetch",{
        value:underlying.fetchImpl,writable:false,configurable:false,enumerable:false,
      });
      Object.freeze(wrapped);
      const result=Object.freeze({
        unitId,operationId:desc.operationId,
        beforeHttpAttempt:wrapped,fetchImpl:underlying.fetchImpl,
        snapshot:()=>Object.freeze({
          ...underlying.snapshot(),prepaidUnitAttempts:used[unitId],
          prepaidSharedAttempts:attempted,
        }),
      });
      gates.set(unitId,result);
      return result;
    },
  });
}
