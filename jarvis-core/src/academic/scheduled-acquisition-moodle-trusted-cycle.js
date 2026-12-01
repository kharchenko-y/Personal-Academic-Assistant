/** G1 offline-only trusted Moodle capabilities read-once, with no live transport. */
import { randomUUID } from "node:crypto";
import { openStore } from "../store.js";
import { openReadOnlyStore } from "../read-only-store.js";
import { inspectWorldStateAccess } from "../world-state-access-ownership.js";
import { verifyReplay } from "../replay.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import { createScheduledAcquisitionGrant, scheduledAcquisitionUnitDescriptor, SCHEDULED_ACQUISITION_POLICY_VERSION } from "./scheduled-acquisition-grant.js";
import { initializeScheduledAcquisitionReconciliationJournal, reconcileScheduledAcquisitionTick, SCHEDULED_ACQUISITION_WORLD_STATE_SAFETY_VERSION } from "./scheduled-acquisition-reconciliation.js";
import { consumeScheduledAcquisitionInvocationCapability } from "./scheduled-acquisition-admission.js";
import { buildCurrentAcademicAcquisitionPlan, createExistingAcademicSourceOperations } from "./supervised-acquisition-existing-sources.js";
import { buildSupervisedAcademicAcquisitionPlan, createSupervisedAcquisitionAuthority, runSupervisedAcademicAcquisitionCycle } from "./supervised-acquisition-cycle.js";
import { executeAcademicRefreshRuntimeV2 } from "../mcp/academic-refresh-runtime.js";
import { createOfflineTrustedMoodleTransport } from "./scheduled-acquisition-moodle-trusted-transport.js";
import {
  assertTrustedMoodleDisposableSession, createTrustedMoodleDisposableWorkspace,
  markScheduledAcquisitionRunStarted, captureTrustedMoodleSourceBoundary,
  completeTrustedMoodleVerifiedRun, readScheduledAcquisitionJournal,
  releaseScheduledAcquisitionSingleFlight,
} from "./scheduled-acquisition-journal.js";

const UNIT="moodle:capabilities",ACCOUNT="emokymai.vu.lt";
const sessionGrants = new WeakMap();
// A failed post-terminal lock release needs reviewed recovery even when the
// lock was removed, not merely malformed. Fixture sessions are in-process.
const sessionLifecycleRecovery = new WeakSet();
const quiet=Object.freeze({ info(){},warn(){},error(){} });
const stages=new Set(["after_admission","after_start","after_dispatch","after_acq1","before_journal"]);
function blocked(code){const e=new Error("T4-A1 offline fixture refused");e.code=code;throw e;}
function environment(){
  if(process.env.JARVIS_OPERATION_MODE!=="halt"||process.env.JARVIS_ALLOW_NETWORK!=="false")blocked("fixture_environment_invalid");
}
function makeGrant(nowUnix,grantState){
  const descriptor=scheduledAcquisitionUnitDescriptor(UNIT);
  return createScheduledAcquisitionGrant({
    installationId:"t4a1.disposable.install",databaseIdentity:"t4a1.disposable.db",
    accounts:{moodle:ACCOUNT,calendar:"t4a1.fixture.calendar",gmail:"t4a1.fixture.gmail"},
    admittedUnits:[UNIT],allowedOperationIds:[descriptor.operationId],
    allowedQueryIds:[descriptor.queryId],allowedDependencyIds:[],
    codeIdentity:"t4a1.offline.code",configIdentity:"t4a1.offline.config",
    policyIdentity:SCHEDULED_ACQUISITION_POLICY_VERSION,refreshMode:"on_nonfresh",
    activeFromUnix:grantState==="not_yet_active"?nowUnix+10:nowUnix-60,
    expiresAtUnix:grantState==="expired"?nowUnix:nowUnix+3600,
    paused:grantState==="paused",revoked:grantState==="revoked",
    unitBudgets:{[UNIT]:{attemptLimit:2,httpAttemptLimit:1,oauthAttemptLimit:0,runtimeMsLimit:10000}},
    rollingBudget:{windowSeconds:86400,attemptLimit:2,
      httpAttemptLimit:grantState==="budget_exhausted"?0:2,oauthAttemptLimit:0,runtimeMsLimit:20000},
    journalPolicy:{maxBytes:1048576,maxRuns:16,maxNoopReceipts:8},
  });
}
function binding(dbPath){
  const replay=verifyReplay(dbPath);
  if(!replay.matched)blocked("fixture_replay_unmatched");
  return Object.freeze({replayDigest:replay.actualDigest,durableFingerprint:computeWorldStateDurableFingerprint(dbPath)});
}
function safety(dbPath,initial){
  const access=inspectWorldStateAccess(dbPath);
  const read=openReadOnlyStore(dbPath);
  try{
    const state=read.getStatus();
    if(state.activeLocks!==0||read.integrityCheck()!=="ok")blocked("fixture_world_state_unsafe");
  }finally{read.close();}
  const fresh=binding(dbPath);
  if(fresh.replayDigest!==initial.replayDigest||fresh.durableFingerprint!==initial.durableFingerprint)blocked("fixture_initial_drift");
  return Object.freeze({version:SCHEDULED_ACQUISITION_WORLD_STATE_SAFETY_VERSION,
    integrityOk:true,replayMatched:true,replayDigest:fresh.replayDigest,durableFingerprint:fresh.durableFingerprint,
    ownerPresent:access.owner!==null,publicationPresent:access.publication!==null,
    writeLeasePresent:access.leases.some(l=>l.kind==="write"),recoveryRequired:false});
}
function readSide(dbPath,nowUnix){
  return executeAcademicRefreshRuntimeV2({
    config:{dbPath,moodleAccount:ACCOUNT,calendarMode:"disabled",calendarAccount:null,
      gmailMode:"disabled",gmailAccount:null,storeRole:"test",runningSha:"unknown",
      instanceId:"t4a1",bindingSetId:"0123456789abcdef01234567",horizonDays:14},nowUnix,
  });
}

/**
 * The only constructor capable of generating a workspace creates it itself.
 * Never accept dbPath/journalPath, fetch, token, Moodle host, credential ref,
 * production config or a caller-supplied ACQ-1 outcome.
 */
export function createOfflineTrustedMoodleSession(){environment();return createTrustedMoodleDisposableWorkspace();}

export async function runOfflineTrustedMoodleReadOnce(input={}) {
  environment();
  const keys=["session","scenario","grantState","nowUnix","stopAfter","beforeJournal","afterJournal"];
  if(!input||typeof input!=="object"||Array.isArray(input)||
    Reflect.ownKeys(input).some(k=>!keys.includes(k)||!Object.hasOwn(Object.getOwnPropertyDescriptor(input,k),"value")))
    blocked("fixture_input_invalid");
  const {session,scenario="success",grantState="active",
    nowUnix=Math.floor(Date.now()/1000),stopAfter=null,beforeJournal=null,afterJournal=null}=input;
  if(!Number.isSafeInteger(nowUnix)||nowUnix<1||!new Set(["active","paused","revoked","expired","not_yet_active","budget_exhausted"]).has(grantState)||
    (stopAfter!==null&&!stages.has(stopAfter)) ||
    (beforeJournal!==null&&typeof beforeJournal!=="function") ||
    (afterJournal!==null&&typeof afterJournal!=="function"))blocked("fixture_input_invalid");
  const workspace=assertTrustedMoodleDisposableSession(session);
  if(sessionLifecycleRecovery.has(session))return Object.freeze({simulationOnly:true,
    trust:"simulation_only",status:"recovery_required",reason:"scheduler_single_flight_release_uncertain",
    httpAttempts:0,oauthAttempts:0,journalPath:workspace.journalPath,dbPath:workspace.dbPath});
  if(!scenario||typeof scenario!=="string")blocked("fixture_input_invalid");
  if(!globalThis.process.env.JARVIS_ALLOW_NETWORK || globalThis.process.env.JARVIS_ALLOW_NETWORK!=="false")blocked("fixture_network_denied");
  if(!await import("node:fs").then(({existsSync})=>existsSync(workspace.dbPath))){
    const store=openStore(workspace.dbPath);store.close();
  }
  let grant=sessionGrants.get(session);
  if(!grant){grant=makeGrant(nowUnix,grantState);sessionGrants.set(session,grant);}
  else if(grantState!=="active")blocked("fixture_grant_cannot_mutate_after_creation");
  const initial=binding(workspace.dbPath);
  const original=buildCurrentAcademicAcquisitionPlan({
    dbPath:workspace.dbPath,moodleAccount:ACCOUNT,calendarAccount:grant.accounts.calendar,
    gmailAccount:grant.accounts.gmail,nowUnix,
  });
  // Capabilities due is derived from actual persisted freshness; other sources
  // are deliberately excluded by this one-unit G1 grant, not marked "fresh".
  const due=original.evidence.moodle.capabilities.due;
  const selectedPlan=buildSupervisedAcademicAcquisitionPlan({moodleRefreshSources:due?["capabilities"]:[]});
  const candidatePlan={version:original.version,plan:structuredClone(selectedPlan),
    initialReplayDigest:initial.replayDigest,initialDurableFingerprint:initial.durableFingerprint,
    evidence:{evaluatedAtUnix:nowUnix,providerContentUsedAsAuthority:false,
      sourceFreshness:original.evidence.moodle.capabilities.state}};
  const {existsSync}=await import("node:fs");
  if(!existsSync(workspace.journalPath)){
    initializeScheduledAcquisitionReconciliationJournal({journalPath:workspace.journalPath,
      grant,nowUnix:nowUnix-1,runtimeEpoch:"t4a1.epoch"});
  }
  // A completed source projection is NOT permission to ignore an earlier
  // charged but unresolved scheduler attempt (crash after SQLite publication).
  const preceding=readScheduledAcquisitionJournal({journalPath:workspace.journalPath,maxBytes:grant.journalPolicy.maxBytes});
  if(preceding.runs.some(r=>r.state==="reserved"||r.state==="started") ||
    existsSync(`${workspace.journalPath}.scheduler-lock`)) {
    return Object.freeze({simulationOnly:true,trust:"simulation_only",status:"recovery_required",
      reason:"scheduler_attempt_or_single_flight_unresolved",httpAttempts:0,oauthAttempts:0,
      journalPath:workspace.journalPath,dbPath:workspace.dbPath});
  }
  const runId=randomUUID(),runtimeEpoch="t4a1.epoch",runtimeIdentity="t4a1.fixture.runtime";
  const admissionMonotonicMs=performance.now();
  const receipt=reconcileScheduledAcquisitionTick({
    journalPath:workspace.journalPath,candidatePlan,grant,schedulerRunId:runId,
    runtimeIdentity,runtimeEpoch,installationId:grant.installationId,
    databaseIdentity:grant.databaseIdentity,accounts:grant.accounts,
    codeIdentity:grant.codeIdentity,configIdentity:grant.configIdentity,policyIdentity:grant.policyIdentity,
    initialStateBinding:initial,worldStateSafety:safety(workspace.dbPath,initial),
    wallNowUnix:nowUnix,monotonicNowMs:admissionMonotonicMs,globalStop:false,
    wake:{kind:"scheduled",missedTickCount:0},
  });
  if(receipt.status!=="admitted")return Object.freeze({simulationOnly:true,trust:"simulation_only",
    status:receipt.status,reason:receipt.reason,httpAttempts:0,oauthAttempts:0,
    journalPath:workspace.journalPath,dbPath:workspace.dbPath,runId});
  const lease=receipt.singleFlightLease;
  let releaseFailure=null;
  // The inner run returns a candidate outcome. The public outcome is emitted
  // only AFTER single-flight release has been independently checked. A failed
  // release must override even a durably committed verified journal terminal.
  const executeWithinLease=async()=>{
  let started=false,transport=null;
  try{
    if(stopAfter==="after_admission")blocked("fixture_injected_crash_after_admission");
    markScheduledAcquisitionRunStarted({journalPath:workspace.journalPath,grant,runId,runtimeEpoch,nowUnix});
    started=true;
    const execution=consumeScheduledAcquisitionInvocationCapability({
      capability:receipt.invocationCapability,grant,runtimeIdentity,installationId:grant.installationId,
      databaseIdentity:grant.databaseIdentity,accounts:grant.accounts,
      candidatePlanDigest:receipt.candidatePlanDigest,effectivePlanDigest:receipt.effectivePlanDigest,
      initialStateBinding:initial,policyIdentity:grant.policyIdentity,wallNowUnix:nowUnix,monotonicNowMs:performance.now(),
    });
    if(execution.providerReadAuthorized!==true||execution.selectedUnits.join()!==UNIT||
      execution.selectedOperations[0].operationId!=="moodle.capabilities.read")blocked("fixture_admission_invalid");
    if(stopAfter==="after_start")blocked("fixture_injected_crash_after_start");
    const witness=captureTrustedMoodleSourceBoundary({session,grant,runId,runtimeEpoch,
      sourceAccount:ACCOUNT,initialStateBinding:initial,nowUnix,
      candidatePlanDigest:receipt.candidatePlanDigest,effectivePlanDigest:receipt.effectivePlanDigest});
    transport=createOfflineTrustedMoodleTransport({session,grant,runId,runtimeEpoch,
      account:ACCOUNT,initialStateBinding:initial,nowUnix,scenario,
      monotonicDeadlineMs:execution.monotonicDeadlineMs,admittedMonotonicMs:admissionMonotonicMs,
      monotonicNow:()=>performance.now(),crashAfterDispatch:stopAfter==="after_dispatch"});
    const cycle=await runSupervisedAcademicAcquisitionCycle({
      dbPath:workspace.dbPath,cycleId:runId,
      initialReplayDigest:initial.replayDigest,
      plan:selectedPlan,
      executionAuthority:createSupervisedAcquisitionAuthority({approved:true}),
      operations:createExistingAcademicSourceOperations({
        moodle:{account:ACCOUNT,client:transport.facade,logger:quiet,sourceEvidence:true},
      }),nowUnix,publicationMaxWaitMs:0,includeMoodleSourceEvidence:true,
      moodleSourceAccount:ACCOUNT,completionNowUnix:()=>nowUnix+1,
    });

    if(cycle.status!=="completed"||cycle.recoveryRequired||cycle.moodleSourceEvidence?.status!=="verified")blocked("fixture_acq1_not_verified");
    if(stopAfter==="after_acq1")blocked("fixture_injected_crash_after_acq1");
    if(beforeJournal)await beforeJournal(Object.freeze({dbPath:workspace.dbPath,journalPath:workspace.journalPath,runId}));
    if(stopAfter==="before_journal")blocked("fixture_injected_crash_before_journal");
    const final=completeTrustedMoodleVerifiedRun({session,witness,receipt:transport.receipt,grant,
      nowUnix:nowUnix+1,cycle,singleFlightLease:lease});
    if(afterJournal)await afterJournal(Object.freeze({dbPath:workspace.dbPath,journalPath:workspace.journalPath,runId}));
    const response=readSide(workspace.dbPath,nowUnix+1);
    return Object.freeze({simulationOnly:true,trust:"simulation_only",status:"completed",
      runId,dbPath:workspace.dbPath,journalPath:workspace.journalPath,
      httpAttempts:transport.snapshot().httpAttempts,oauthAttempts:0,
      terminal:final,readSide:response,sourceEvidence:cycle.moodleSourceEvidence});
  }catch(cause){
    // A charged unresolved reservation/started run deliberately remains in the
    // journal. Never rewrite uncertain publication as a safe no-op or retry.
    return Object.freeze({simulationOnly:true,trust:"simulation_only",status:"recovery_required",
      reason:typeof cause?.code==="string"?cause.code:"fixture_recovery_required",
      runId,dbPath:workspace.dbPath,journalPath:workspace.journalPath,
      httpAttempts:transport?.snapshot().httpAttempts??0,oauthAttempts:0,
      reservationCharged:true,started});
  }
  };
  let result;
  try {
    result=await executeWithinLease();
  } finally {
    try { releaseScheduledAcquisitionSingleFlight(lease); }
    catch(cause) { releaseFailure=cause; }
  }
  if(releaseFailure){
    sessionLifecycleRecovery.add(session);
    // Do not rewrite an already committed trusted journal record, retry the
    // reserved attempt, refund its budget, or return unqualified completed.
    // A leftover/bad scheduler lock blocks the next invocation at preflight.
    return Object.freeze({...result,status:"recovery_required",
      reason:"scheduler_single_flight_release_uncertain",lifecycleRecoveryRequired:true});
  }
  return result;
}

export function inspectOfflineTrustedMoodleJournal(session){
  const ws=assertTrustedMoodleDisposableSession(session);
  return Object.freeze({...readScheduledAcquisitionJournal({journalPath:ws.journalPath,maxBytes:1048576}),
    simulationOnly:true,trust:"simulation_only"});
}
