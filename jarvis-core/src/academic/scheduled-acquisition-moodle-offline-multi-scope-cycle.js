import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { deriveUntrustedScheduledMoodlePlanBinding } from "./scheduled-acquisition-moodle-plan-binding.js";
import { createOfflineScheduledMoodlePrepaidBudget } from "./scheduled-acquisition-moodle-prepaid-attempt-budget.js";
import { inspectMoodleSourceWorldBinding, buildUntrustedScheduledMoodleSourceOutcomes, captureMoodleSourceCycleRunBoundary, armOfflineMoodlePrefixSettlement } from "./scheduled-acquisition-moodle-source-evidence.js";
import { createExistingAcademicSourceOperations } from "./supervised-acquisition-existing-sources.js";
import { buildSupervisedAcademicAcquisitionPlan, createSupervisedAcquisitionAuthority, runSupervisedAcademicAcquisitionCycle } from "./supervised-acquisition-cycle.js";
import { inspectWorldStateAccess } from "../world-state-access-ownership.js";
import { scheduledAcquisitionUnitDescriptor } from "./scheduled-acquisition-grant.js";

export const OFFLINE_MOODLE_TWO_SCOPE_CYCLE_VERSION = "acq2c-c2c-t3-two-scope-offline-cycle-v1";
const CAP="moodle:capabilities",COURSES="moodle:courses";
const UNITS=Object.freeze([CAP,COURSES]);
const KEYS=new Set([
  "simulationOnly","dbPath","journalPath","expectedJournalDigest",
  "candidatePlan","reconciliation","schedulerContext","grant",
  "initialStateBinding","sourceAccount","nowUnix",
  "offlineReplies","observations","sharedHttpCap","maxRetries","cacheTtlMs",
  "sleep","readNowMs",
]);
const REQUIRED=[
  "simulationOnly","dbPath","journalPath","expectedJournalDigest",
  "candidatePlan","reconciliation","schedulerContext","grant",
  "initialStateBinding","sourceAccount","nowUnix","offlineReplies","observations",
];
const OBS=["currentGrant","currentKillSwitch","currentWorldState","readClock"];
const CTX=["runId","runtimeEpoch","installationId","databaseIdentity","grantRef","accounts",
  "codeIdentity","configIdentity","policyIdentity","candidatePlanDigest","effectivePlanDigest"];
const DIGEST=/^[a-f0-9]{64}$/;
const quiet=Object.freeze({info(){},warn(){},error(){}});
export class OfflineMoodleTwoScopeCycleError extends Error {
  constructor(){
    super("Two-scope offline Moodle cycle cannot prove its bounded binding");
    this.name="OfflineMoodleTwoScopeCycleError";
    this.code="offline_moodle_two_scope_binding_invalid";
  }
}
const deny=()=>{throw new OfflineMoodleTwoScopeCycleError();};
const plain=x=>x!==null&&typeof x==="object"&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
function closed(x,keys) {
  return plain(x)&&Reflect.ownKeys(x).length===keys.length&&
    keys.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptor(x,k)??{},"value"));
}
function safeInput(x){
  return plain(x)&&REQUIRED.every(k=>Object.hasOwn(x,k))&&
    Reflect.ownKeys(x).every(k=>typeof k==="string"&&KEYS.has(k)&&
      Object.hasOwn(Object.getOwnPropertyDescriptor(x,k),"value"));
}
function same(a,b){return a?.replayDigest===b?.replayDigest&&a?.durableFingerprint===b?.durableFingerprint;}
const equal=(a,b)=>Array.isArray(a)&&a.length===b.length&&a.every((v,i)=>v===b[i]);
function tempFile(p){
  if(typeof p!=="string"||!path.isAbsolute(p))return false;
  try {const root=fs.realpathSync(os.tmpdir()),real=fs.realpathSync(p);
    return real.startsWith(root+path.sep)&&fs.statSync(real).isFile();}catch{return false;}
}
function cleanWorld(dbPath,initial){
  const actual=inspectMoodleSourceWorldBinding({dbPath});
  const access=inspectWorldStateAccess(dbPath);
  if(!same(actual.binding,initial)||actual.ownerPresent||actual.barrierPresent||
    access.leases.some(l=>l.kind==="write"))deny();
  return actual;
}
/**
 * Strict OFFLINE two-scope execution. All callbacks below are simulated
 * observations, never a production authorization or evidence of HTTP contact.
 * Exactly one v3 prepaid budget is shared by two independent C2A transports.
 */
export function createOfflineScheduledMoodleTwoScopeCycle(input={}) {
  if(!safeInput(input)||input.simulationOnly!==true||
    process.env.JARVIS_OPERATION_MODE!=="halt"||
    process.env.JARVIS_ALLOW_NETWORK!=="false"||
    !tempFile(input.dbPath)||!tempFile(input.journalPath)||
    typeof input.sourceAccount!=="string"||
    !Number.isSafeInteger(input.nowUnix)||input.nowUnix<1||
    !DIGEST.test(input.expectedJournalDigest)||
    !closed(input.initialStateBinding,["replayDigest","durableFingerprint"])||
    !closed(input.schedulerContext,CTX)||
    !closed(input.offlineReplies,UNITS)||!closed(input.observations,UNITS)||
    (input.maxRetries!==undefined&&(!Number.isInteger(input.maxRetries)||input.maxRetries<0||input.maxRetries>4))||
    (input.cacheTtlMs!==undefined&&(!Number.isInteger(input.cacheTtlMs)||input.cacheTtlMs<0||input.cacheTtlMs>300000))||
    (input.sleep!==undefined&&(!closed(input.sleep,UNITS)||!UNITS.every(u=>typeof input.sleep[u]==="function")))||
    (input.readNowMs!==undefined&&typeof input.readNowMs!=="function"))deny();
  for(const id of UNITS){
    if(!Array.isArray(input.offlineReplies[id])||
      !closed(input.observations[id],OBS)||
      OBS.some(k=>typeof input.observations[id][k]!=="function"))deny();
  }
  let planBinding;
  try {
    cleanWorld(input.dbPath,input.initialStateBinding);
    planBinding=deriveUntrustedScheduledMoodlePlanBinding({
      candidatePlan:input.candidatePlan,reconciliation:input.reconciliation,
      expectedRunId:input.schedulerContext.runId,
      sourceAccount:input.sourceAccount,
      initialStateBinding:input.initialStateBinding,
    });
  }catch{deny();}
  const cap=input.reconciliation.invocationCapability,ctx=input.schedulerContext;
  if(!equal(planBinding.selectedUnitIds,UNITS)||
    !equal(planBinding.sourcePlanInputs.sourceKeys,["courses","capabilities"])||
    !equal(planBinding.sourcePlanInputs.scopes,["active_courses","source_capabilities"])||
    !equal(cap.selectedUnits,UNITS)||
    !equal(cap.selectedOperations.map(o=>o.operationId),
      UNITS.map(id=>scheduledAcquisitionUnitDescriptor(id).operationId))||
    !equal(input.reconciliation.effectivePlan.units.filter(u=>u.disposition==="due").map(u=>u.unitId),UNITS)||
    ctx.runId!==cap.schedulerRunId||ctx.runtimeEpoch!==cap.runtimeEpoch||
    ctx.installationId!==cap.installationId||ctx.databaseIdentity!==cap.databaseIdentity||
    ctx.grantRef!==cap.grantRef||ctx.codeIdentity!==input.grant?.codeIdentity||
    ctx.configIdentity!==input.grant?.configIdentity||ctx.policyIdentity!==cap.policyIdentity||
    ctx.candidatePlanDigest!==planBinding.schedulerCandidatePlanDigest||
    ctx.effectivePlanDigest!==planBinding.schedulerEffectivePlanDigest||
    ctx.accounts?.moodle!==input.sourceAccount||
    ctx.accounts?.calendar!==cap.accounts.calendar||ctx.accounts?.gmail!==cap.accounts.gmail||
    ctx.accounts?.moodle!==cap.accounts.moodle||!same(cap.initialStateBinding,input.initialStateBinding)||
    planBinding.providerReadAuthorized!==false||planBinding.providerWriteAuthorized!==false||
    planBinding.trust!=="untrusted"||planBinding.authoritative!==false)deny();
  let prepaid,transports,clients;
  try{
    prepaid=createOfflineScheduledMoodlePrepaidBudget({
      simulationOnly:true,journalPath:input.journalPath,
      expectedJournalDigest:input.expectedJournalDigest,grant:input.grant,
      reconciliation:input.reconciliation,nowUnix:input.nowUnix,
      ...(input.sharedHttpCap===undefined?{}:{sharedHttpCap:input.sharedHttpCap}),
    });
    transports=Object.fromEntries(UNITS.map(id=>[id,
      prepaid.createUnitTransport({
        unitId:id,offlineReplies:input.offlineReplies[id],
        observations:input.observations[id],
      })]));
    clients=Object.fromEntries(UNITS.map(id=>[id,new MoodleClient({
      baseUrl:"https://moodle.invalid",
      token:"dummy-only-no-provider-secret",
      fetchImpl:transports[id].fetchImpl,
      beforeHttpAttempt:transports[id].beforeHttpAttempt,
      requestOperationId:scheduledAcquisitionUnitDescriptor(id).operationId,
      maxRetries:input.maxRetries??2,retryBaseDelayMs:1,
      cacheTtlMs:input.cacheTtlMs??0,
      sleepImpl:input.sleep?.[id]??(async()=>{}),
      nowImpl:input.readNowMs??(()=>input.nowUnix*1000),
    })]));
  }catch{deny();}
  // The only two facade methods are closures over fixed, differently guarded
  // actual MoodleClients. The hidden courses site-info call stays on COURSES.
  const facade=Object.freeze({
    getSiteInfo:()=>clients[CAP].getSiteInfo(),
    listCourses:()=>clients[COURSES].listCourses(),
  });
  const snapshot=()=>Object.freeze({
    shared:prepaid.snapshot(),
    capabilities:transports[CAP].snapshot(),
    courses:transports[COURSES].snapshot(),
  });
  let executed=false;
  return Object.freeze({
    version:OFFLINE_MOODLE_TWO_SCOPE_CYCLE_VERSION,
    trust:"simulation_only",authoritative:false,planBinding,snapshot,
    async runCycle(){
      if(executed||prepaid.snapshot().attemptedHttp!==0||
        transports[CAP].snapshot().simulatedResponses!==0||
        transports[COURSES].snapshot().simulatedResponses!==0)deny();
      cleanWorld(input.dbPath,input.initialStateBinding);
      const localRunBoundary=captureMoodleSourceCycleRunBoundary({
        dbPath:input.dbPath,cycleId:ctx.runId,sourceAccount:input.sourceAccount,
        sourceKeys:planBinding.sourcePlanInputs.sourceKeys,
        scopes:planBinding.sourcePlanInputs.scopes,
        initialStateBinding:input.initialStateBinding,startedAtUnix:input.nowUnix,
      });
      armOfflineMoodlePrefixSettlement({
        localRunBoundary,candidatePlan:input.candidatePlan,
        reconciliation:input.reconciliation,planBinding,
        expectedRunId:ctx.runId,sourceAccount:input.sourceAccount,
        initialStateBinding:input.initialStateBinding,
      });
      executed=true;
      const cycle=await runSupervisedAcademicAcquisitionCycle({
        dbPath:input.dbPath,cycleId:ctx.runId,
        initialReplayDigest:input.initialStateBinding.replayDigest,
        plan:buildSupervisedAcademicAcquisitionPlan({
          moodleRefreshSources:planBinding.sourcePlanInputs.sourceKeys,
        }),
        executionAuthority:createSupervisedAcquisitionAuthority({approved:true}),
        operations:createExistingAcademicSourceOperations({
          moodle:{account:input.sourceAccount,client:facade,logger:quiet,sourceEvidence:true},
        }),
        nowUnix:input.nowUnix,publicationMaxWaitMs:0,
        includeMoodleSourceEvidence:true,moodleSourceAccount:input.sourceAccount,
        completionNowUnix:()=>input.nowUnix+1,
        offlineMoodlePrefixSettlement:localRunBoundary,
      });
      if(!cycle.moodleSourceEvidence)deny();
      let sourceOutcome;
      try {
        sourceOutcome=buildUntrustedScheduledMoodleSourceOutcomes({
          dbPath:input.dbPath,cycle,schedulerContext:ctx,localRunBoundary,
          sourcePlanning:Object.freeze({
            candidatePlan:input.candidatePlan,reconciliation:input.reconciliation,planBinding,
          }),
        });
      }catch{deny();}
      if(sourceOutcome.trust!=="untrusted"||
        sourceOutcome.authoritative!==false||
        sourceOutcome.cycleStatus!=="recovery_required"||
        sourceOutcome.sourceEvidence.providerContact!=="unknown"||
        sourceOutcome.sourceEvidence.publication!=="unknown"||
        sourceOutcome.sourceEvidence.httpAttempts!==null||
        sourceOutcome.sourceEvidence.oauthAttempts!==null||
        sourceOutcome.finalStateBinding!==null||
        !equal(sourceOutcome.selectedUnits,UNITS)||
        !sourceOutcome.units.every(u=>u.providerContact==="unknown"&&u.publication==="unknown"&&
          u.httpAttempts===null&&u.oauthAttempts===null&&u.finalStateBinding===null))deny();
      return Object.freeze({
        version:OFFLINE_MOODLE_TWO_SCOPE_CYCLE_VERSION,
        trust:"untrusted",authoritative:false,cycle,sourceOutcome,
        transportSimulation:snapshot(),
      });
    },
  });
}
