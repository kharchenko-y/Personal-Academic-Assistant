import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { openStore } from "../src/store.js";
import { verifyReplay } from "../src/replay.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";
import { inspectWorldStateAccess } from "../src/world-state-access-ownership.js";
import { READ_ONLY_FUNCTIONS, MoodleClient } from "../../vu-moodle-connector/src/moodle-client.js";
import { buildSupervisedAcademicAcquisitionPlan } from "../src/academic/supervised-acquisition-cycle.js";
import { scheduledAcquisitionUnitDescriptor, createScheduledAcquisitionGrant, SCHEDULED_ACQUISITION_POLICY_VERSION } from "../src/academic/scheduled-acquisition-grant.js";
import { initializeScheduledAcquisitionReconciliationJournal, reconcileScheduledAcquisitionTick } from "../src/academic/scheduled-acquisition-reconciliation.js";
import { releaseScheduledAcquisitionSingleFlight } from "../src/academic/scheduled-acquisition-journal.js";
import { createScheduledAcquisitionMoodleRequestGate, SCHEDULED_MOODLE_GATE_VERSION } from "../src/academic/scheduled-acquisition-moodle-request-gate.js";
import {
  createOfflineScheduledMoodleCapabilitiesBridge, OFFLINE_MOODLE_TRANSPORT_BRIDGE_VERSION,
} from "../src/academic/scheduled-acquisition-moodle-offline-transport-bridge.js";

process.env.JARVIS_OPERATION_MODE = "halt";
process.env.JARVIS_ALLOW_NETWORK = "false";

const NOW = 1_800_000_000;
const ACCOUNT = "emokymai.vu.lt";
const RUN = "offline-c2c-t1";
const UNIT = "moodle:capabilities";
const FUNCTION = "core_webservice_get_site_info";
const ok = (body = JSON.stringify({
  userid:17,siteurl:"https://moodle.invalid",release:"offline-synthetic",
  functions:[...READ_ONLY_FUNCTIONS].map(name=>({name})),
})) => ({status:200,body,retryAfter:null});
const retry = (status, retryAfter=1) => ({status,body:"offline simulated failure",retryAfter});
const error = kind => ({throwCode:kind});

function worldFixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-c2c-t1-world-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const dbPath=path.join(dir,"world.sqlite");
  const store=openStore(dbPath);store.close();
  return {dbPath,initialStateBinding:{
    replayDigest:verifyReplay(dbPath).actualDigest,
    durableFingerprint:computeWorldStateDurableFingerprint(dbPath),
  }};
}

function scheduledFixture(t,{httpLimit=3,keys=["capabilities"],unitBudgetMs=5000,admittedUnits=[UNIT]}={}) {
  const world=worldFixture(t);
  const journalDir=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-c2c-t1-journal-"));
  const journalPath=path.join(journalDir,"v3.json");
  const descriptor=scheduledAcquisitionUnitDescriptor(UNIT);
  const descriptors=admittedUnits.map(scheduledAcquisitionUnitDescriptor);
  const unique=items=>[...new Set(items)];
  const grant=createScheduledAcquisitionGrant({
    installationId:"synthetic.installation",databaseIdentity:"synthetic.database",
    accounts:{moodle:ACCOUNT,calendar:"synthetic.calendar",gmail:"synthetic.gmail"},
    admittedUnits,
    allowedOperationIds:unique(descriptors.map(x=>x.operationId)),
    allowedQueryIds:unique(descriptors.map(x=>x.queryId)),
    allowedDependencyIds:unique(descriptors.flatMap(x=>x.dependencies)),
    codeIdentity:"synthetic.code",configIdentity:"synthetic.config",
    policyIdentity:SCHEDULED_ACQUISITION_POLICY_VERSION,refreshMode:"on_nonfresh",
    activeFromUnix:NOW-3600,expiresAtUnix:NOW+3600,paused:false,revoked:false,
    unitBudgets:Object.fromEntries(admittedUnits.map(id=>[id,{
      attemptLimit:10,httpAttemptLimit:httpLimit,oauthAttemptLimit:1,
      runtimeMsLimit:unitBudgetMs,
    }])),
    rollingBudget:{windowSeconds:86400,attemptLimit:100,httpAttemptLimit:100,
      oauthAttemptLimit:100,runtimeMsLimit:1000000},
    journalPolicy:{maxBytes:1048576,maxRuns:128,maxNoopReceipts:32},
  });
  initializeScheduledAcquisitionReconciliationJournal({
    journalPath,grant,nowUnix:NOW-60,runtimeEpoch:"synthetic-epoch",
  });
  const candidatePlan={
    version:"current-academic-acquisition-plan-v1",
    plan:structuredClone(buildSupervisedAcademicAcquisitionPlan({moodleRefreshSources:keys})),
    initialReplayDigest:world.initialStateBinding.replayDigest,
    initialDurableFingerprint:world.initialStateBinding.durableFingerprint,
    evidence:{evaluatedAtUnix:NOW,providerContentUsedAsAuthority:false},
  };
  const reconciliation=reconcileScheduledAcquisitionTick({
    journalPath,candidatePlan,grant,schedulerRunId:RUN,
    runtimeIdentity:"synthetic.runtime",runtimeEpoch:"synthetic-epoch",
    installationId:grant.installationId,databaseIdentity:grant.databaseIdentity,
    accounts:grant.accounts,codeIdentity:grant.codeIdentity,
    configIdentity:grant.configIdentity,policyIdentity:grant.policyIdentity,
    initialStateBinding:{...world.initialStateBinding},
    worldStateSafety:{
      version:"scheduled-acquisition-world-state-safety-v1",
      integrityOk:true,replayMatched:true,
      replayDigest:world.initialStateBinding.replayDigest,
      durableFingerprint:world.initialStateBinding.durableFingerprint,
      ownerPresent:false,publicationPresent:false,
      writeLeasePresent:false,recoveryRequired:false,
    },
    wallNowUnix:NOW,monotonicNowMs:10000,globalStop:false,
    wake:{kind:"scheduled",missedTickCount:0},
  });
  t.after(()=>{
    try {
      if(reconciliation.singleFlightLease)
        releaseScheduledAcquisitionSingleFlight(reconciliation.singleFlightLease);
    } finally {fs.rmSync(journalDir,{recursive:true,force:true});}
  });
  assert.equal(reconciliation.status,"admitted");
  const schedulerContext={
    runId:RUN,runtimeEpoch:"synthetic-epoch",
    installationId:grant.installationId,databaseIdentity:grant.databaseIdentity,
    grantRef:grant.grantRef,accounts:grant.accounts,
    codeIdentity:grant.codeIdentity,configIdentity:grant.configIdentity,
    policyIdentity:grant.policyIdentity,
    candidatePlanDigest:reconciliation.candidatePlanDigest,
    effectivePlanDigest:reconciliation.effectivePlanDigest,
  };
  let observedGrant={
    grantRef:grant.grantRef,installationId:grant.installationId,
    sourceAccount:ACCOUNT,runId:RUN,planDigest:reconciliation.effectivePlanDigest,
    runtimeEpoch:"synthetic-epoch",status:"active",expiresAtUnix:NOW+60,
    totalHttpLimit:httpLimit,unitHttpLimit:httpLimit,
  };
  let observedKill={state:"enabled",installationId:grant.installationId,
    sourceAccount:ACCOUNT,operationId:descriptor.operationId};
  let observedWorld={state:"safe",installationId:grant.installationId,
    sourceAccount:ACCOUNT,runId:RUN,planDigest:reconciliation.effectivePlanDigest,
    worldStateDigest:world.initialStateBinding.durableFingerprint};
  let observedClock={utcUnix:NOW,monotonicMs:10001,runtimeEpoch:"synthetic-epoch"};
  const observationsLog=[];
  const observations={
    currentGrant:async()=>{observationsLog.push("grant");return {...observedGrant};},
    currentKillSwitch:async()=>{observationsLog.push("kill");return {...observedKill};},
    currentWorldState:async()=>{observationsLog.push("world");return {...observedWorld};},
    readClock:()=>{observationsLog.push("clock");const old={...observedClock};
      observedClock={...observedClock,monotonicMs:observedClock.monotonicMs+1};return old;},
  };
  let totalSleep=0;
  const advance=ms=>{
    totalSleep+=ms;
    observedClock={...observedClock,utcUnix:NOW+Math.floor(totalSleep/1000),
      monotonicMs:observedClock.monotonicMs+Math.max(ms,1)};
  };
  return {
    ...world,candidatePlan,reconciliation,schedulerContext,observations,observationsLog,
    grant,descriptor,advance,
    setGrant:change=>observedGrant={...observedGrant,...change},
    setKill:change=>observedKill={...observedKill,...change},
    setWorld:change=>observedWorld={...observedWorld,...change},
    setClock:change=>observedClock={...observedClock,...change},
    clock:()=>observedClock,
    totalSleep:()=>totalSleep,
  };
}
function setup(f, {offlineReplies=[ok()],sleep=async ms=>f.advance(ms),...other}={}) {
  return createOfflineScheduledMoodleCapabilitiesBridge({
    simulationOnly:true,dbPath:f.dbPath,candidatePlan:f.candidatePlan,
    reconciliation:f.reconciliation,schedulerContext:f.schedulerContext,
    sourceAccount:ACCOUNT,initialStateBinding:f.initialStateBinding,
    offlineReplies,observations:f.observations,nowUnix:NOW,maxRetries:2,
    sleep,...other,
  });
}
function rejectedPromise(p) {
  return assert.rejects(p,e=>e.code==="request_guard_denied" &&
    e.message==="Moodle HTTP attempt refused");
}

test("C2C-T1 actual offline MoodleClient → ACQ-1 capability → C2B1 is three-domain and non-authoritative",async(t)=>{
  const f=scheduledFixture(t,{httpLimit:2});
  const originalFetch=globalThis.fetch;
  let liveSentinelCalls=0;
  globalThis.fetch=()=>{liveSentinelCalls++;throw new Error("live fetch sentinel touched");};
  try {
    const bridge=setup(f);
    assert.equal(bridge.version,OFFLINE_MOODLE_TRANSPORT_BRIDGE_VERSION);
    assert.deepEqual(bridge.planBinding.selectedUnitIds,[UNIT]);
    assert.deepEqual(bridge.planBinding.sourcePlanInputs.sourceKeys,["capabilities"]);
    assert.deepEqual(bridge.planBinding.sourcePlanInputs.scopes,["source_capabilities"]);
    const out=await bridge.runCycle();
    assert.equal(out.cycle.status,"completed");
    assert.equal(out.sourceOutcome.sourceSuccessorBindingMatched,true);
    assert.equal(out.sourceOutcome.durableReplayVerified,true);
    assert.equal(out.sourceOutcome.trust,"untrusted");
    assert.equal(out.sourceOutcome.authoritative,false);
    assert.equal(out.sourceOutcome.cycleStatus,"recovery_required");
    assert.deepEqual(out.sourceOutcome.selectedUnits,[UNIT]);
    assert.equal(out.sourceOutcome.sourceEvidence.records[0].state,"verified");
    assert.equal(out.sourceOutcome.sourceEvidence.records[0].phase,"entered");
    assert.equal(out.sourceOutcome.sourceEvidence.httpAttempts,null);
    assert.equal(out.sourceOutcome.sourceEvidence.oauthAttempts,null);
    assert.equal(out.sourceOutcome.sourceEvidence.providerContact,"unknown");
    assert.equal(out.sourceOutcome.sourceEvidence.publication,"unknown");
    assert.equal(out.sourceOutcome.units[0].httpAttempts,null);
    assert.equal(out.sourceOutcome.units[0].oauthAttempts,null);
    assert.equal(out.sourceOutcome.units[0].providerContact,"unknown");
    assert.equal(out.sourceOutcome.units[0].publication,"unknown");
    assert.equal(out.sourceOutcome.units[0].finalStateBinding,null);
    assert.equal(out.sourceOutcome.finalStateBinding,null);
    assert.equal(out.transportSimulation.trust,"simulation_only");
    assert.equal(out.transportSimulation.authoritative,false);
    assert.equal(out.transportSimulation.attemptedHttp,1);
    assert.equal(out.transportSimulation.simulatedResponses,1);
    assert.deepEqual(f.observationsLog,["grant","kill","world","clock"]);
    assert.equal(liveSentinelCalls,0);
    assert.equal(inspectWorldStateAccess(f.dbPath).owner,null);
    assert.equal(verifyReplay(f.dbPath).matched,true);
    assert.equal(out.cycle.finalReplayDigest,verifyReplay(f.dbPath).actualDigest);
    assert.equal(out.sourceOutcome.sourceEvidence.finalStateBinding.durableFingerprint,
      computeWorldStateDurableFingerprint(f.dbPath));
    assert.notEqual(out.sourceOutcome.sourcePlanDigest,
      out.sourceOutcome.candidatePlanDigest);
    assert.notEqual(out.sourceOutcome.sourcePlanDigest,
      out.sourceOutcome.effectivePlanDigest);
    await assert.rejects(()=>bridge.runCycle(),{
      code:"offline_moodle_transport_binding_invalid",
    });
    assert.equal(liveSentinelCalls,0);
    assert.equal(JSON.stringify(out.transportSimulation).includes("dummy-offline-no-credential"),false);
    assert.equal(JSON.stringify(out.sourceOutcome).includes("dummy-offline-no-credential"),false);
  } finally {globalThis.fetch=originalFetch;}
});

test("C2C-T1 retries (429/5xx Retry-After and timeouts) debit before each simulated dispatch",async(t)=>{
  for(const replies of [
    [retry(429,1),ok()],
    [retry(503,1),ok()],
    [retry(500,1),ok()],
    [error("timeout"),ok()],
    [error("network"),ok()],
  ]) {
    await t.test("retry "+JSON.stringify(replies[0]),async(t)=>{
      const f=scheduledFixture(t,{httpLimit:3});
      const bridge=setup(f,{offlineReplies:replies});
      assert.equal((await bridge.probeReadOnlyFunction(FUNCTION)).userid,17);
      const snap=bridge.snapshot();
      assert.equal(snap.attemptedHttp,2);
      assert.equal(snap.simulatedResponses,2);
      assert.equal(snap.trust,"simulation_only");
      assert.equal(snap.authoritative,false);
      assert.deepEqual(f.observationsLog,[
        "grant","kill","world","clock","grant","kill","world","clock",
      ]);
      assert.ok(f.totalSleep()>0);
      await assert.rejects(()=>bridge.runCycle(),{
        code:"offline_moodle_transport_binding_invalid",
      });
    });
  }
});

test("C2C-T1 revocation, budget, clock, kill and World State mismatch fail before retry fetch",async(t)=>{
  const scenarios=[
    ["revoked", f=>f.setGrant({status:"revoked"}),"grant_inactive"],
    ["paused", f=>f.setGrant({status:"paused"}),"grant_inactive"],
    ["expired", f=>f.setGrant({expiresAtUnix:NOW}),"deadline_expired"],
    ["epoch", f=>f.setClock({runtimeEpoch:"restarted"}),"clock_uncertain"],
    ["clock", f=>f.setClock({monotonicMs:0}),"clock_uncertain"],
    ["world", f=>f.setWorld({state:"unknown"}),"world_state_unsafe"],
    ["world digest", f=>f.setWorld({worldStateDigest:"f".repeat(64)}),"world_state_unsafe"],
    ["kill", f=>f.setKill({state:"disabled"}),"kill_switch_off"],
  ];
  for(const [label,change,reason] of scenarios){
    await t.test(label,async(t)=>{
      const f=scheduledFixture(t,{httpLimit:3});
      const bridge=setup(f,{offlineReplies:[retry(429,1),ok()],
        sleep:async ms=>{f.advance(ms);change(f);}});
      await rejectedPromise(()=>bridge.probeReadOnlyFunction(FUNCTION));
      assert.equal(bridge.snapshot().attemptedHttp,1);
      assert.equal(bridge.snapshot().simulatedResponses,1);
      assert.equal(bridge.snapshot().lastRefusal,reason);
      assert.equal(f.observationsLog.length,8);
    });
  }
  await t.test("unit HTTP budget exhausted",async(t)=>{
    const f=scheduledFixture(t,{httpLimit:1});
    const bridge=setup(f,{offlineReplies:[retry(503,0),ok()]});
    await rejectedPromise(()=>bridge.probeReadOnlyFunction(FUNCTION));
    assert.equal(bridge.snapshot().attemptedHttp,1);
    assert.equal(bridge.snapshot().simulatedResponses,1);
    assert.equal(bridge.snapshot().lastRefusal,"budget_exhausted");
    assert.equal(f.observationsLog.length,8);
  });
});

test("C2C-T1 no charge for cache hit, forbidden function and mismatched C2A operation",async(t)=>{
  const f=scheduledFixture(t,{httpLimit:2});
  const bridge=setup(f,{cacheTtlMs:30000});
  const a=await bridge.probeReadOnlyFunction(FUNCTION);
  const b=await bridge.probeReadOnlyFunction(FUNCTION);
  assert.deepEqual(a,b);
  assert.equal(bridge.snapshot().attemptedHttp,1);
  assert.equal(bridge.snapshot().simulatedResponses,1);
  assert.equal(f.observationsLog.length,4);
  await assert.rejects(()=>bridge.probeReadOnlyFunction("mod_assign_save_submission"),{
    code:"read_only_violation",
  });
  await rejectedPromise(()=>bridge.probeReadOnlyFunction("mod_assign_get_assignments",{courseids:[1]}));
  assert.equal(bridge.snapshot().lastRefusal,"unsafe_function");
  assert.equal(bridge.snapshot().attemptedHttp,1);

  const f2=scheduledFixture(t,{httpLimit:1});
  assert.throws(()=>setup(f2,{requestOperationId:"moodle.courses.read"}),{
    code:"offline_moodle_transport_binding_invalid",
  });
  assert.throws(()=>setup(f2,{fetchImpl:()=>{throw new Error("forbidden live fetch");}}),{
    code:"offline_moodle_transport_binding_invalid",
  });
  const broken=setup(f2);
  assert.throws(()=>new MoodleClient({
    baseUrl:"https://moodle.invalid",token:"dummy-offline-no-credential",
    fetchImpl:()=>{throw new Error("sentinel");},
    beforeHttpAttempt:Object.freeze(Object.assign(async()=>({allowed:true}),
      {offlineFetch:()=>{}})),requestOperationId:f2.descriptor.operationId,
  }),{code:"configuration_error"});
  assert.equal(broken.snapshot().attemptedHttp,0);
});

test("C2C-T1 fail closed on forged scheduler admission, unsupported multi-unit scope and state base",async(t)=>{
  const f=scheduledFixture(t,{httpLimit:2});
  for(const [label,input] of [
    ["run",{schedulerContext:{...f.schedulerContext,runId:"forged-run"}}],
    ["account",{sourceAccount:"foreign.account"}],
    ["wrong operation",{schedulerContext:{...f.schedulerContext,grantRef:"forged"}}],
    ["effective digest",{schedulerContext:{...f.schedulerContext,effectivePlanDigest:"e".repeat(64)}}],
    ["initial fingerprint",{initialStateBinding:{...f.initialStateBinding,durableFingerprint:"f".repeat(64)}}],
    ["fake capability",{reconciliation:{...f.reconciliation,
      invocationCapability:{...f.reconciliation.invocationCapability}}}],
    ["fake effective",{reconciliation:{...f.reconciliation,
      effectivePlanDigest:"f".repeat(64)}}],
  ]) {
    assert.throws(()=>setup(f,input),{code:"offline_moodle_transport_binding_invalid"},label);
  }
  const world2=scheduledFixture(t,{keys:["capabilities","courses"],
    admittedUnits:[UNIT,"moodle:courses"]});
  assert.throws(()=>setup(world2),{code:"offline_moodle_transport_binding_invalid"});
  assert.equal(inspectWorldStateAccess(f.dbPath).owner,null);
});

test("C2C-T1 rejects non-disposable World State and unpaired HTTP function before synthetic fetch",async(t)=>{
  const f=scheduledFixture(t);
  assert.throws(()=>setup(f,{dbPath:process.cwd()}),{
    code:"offline_moodle_transport_binding_invalid",
  });
  const approved=Object.freeze({
    version:SCHEDULED_MOODLE_GATE_VERSION,operationId:f.descriptor.operationId,
    grantRef:f.grant.grantRef,installationId:f.grant.installationId,
    sourceAccount:ACCOUNT,runId:RUN,planDigest:f.reconciliation.effectivePlanDigest,
    worldStateDigest:f.initialStateBinding.durableFingerprint,
    runtimeEpoch:"synthetic-epoch",unitId:UNIT,
    allowedFunctions:Object.freeze([FUNCTION]),
    totalHttpLimit:2,unitHttpLimit:2,deadlineUnix:NOW+60,
    startedMonotonicMs:10000,runtimeLimitMs:5000,
  });
  const gate=createScheduledAcquisitionMoodleRequestGate({
    approved,offlineReplies:[ok()],
    ...f.observations,
  });
  await gate.beforeHttpAttempt(Object.freeze({
    kind:"api",functionName:FUNCTION,method:"POST",attemptIndex:0,
    operationId:f.descriptor.operationId,
  }));
  const maliciousBody=new URLSearchParams({
    wsfunction:"mod_assign_save_submission",
    wstoken:"dummy-offline-no-credential",
    moodlewsrestformat:"json",
  });
  await assert.rejects(()=>gate.fetchImpl(
    "https://moodle.invalid/webservice/rest/server.php",
    {method:"POST",body:maliciousBody},
  ),{code:"offline_transport_unpaired"});
  assert.equal(gate.snapshot().attemptedHttp,1,
    "admission was charged before rejecting incorrect transport pairing");
  assert.equal(gate.snapshot().simulatedResponses,0);
});

test("C2C-T1 real MoodleClient.listCourses hidden site-info call cannot borrow capabilities admission",async(t)=>{
  const f=scheduledFixture(t,{httpLimit:2});
  const approved=Object.freeze({
    version:SCHEDULED_MOODLE_GATE_VERSION,operationId:f.descriptor.operationId,
    grantRef:f.grant.grantRef,installationId:f.grant.installationId,
    sourceAccount:ACCOUNT,runId:RUN,planDigest:f.reconciliation.effectivePlanDigest,
    worldStateDigest:f.initialStateBinding.durableFingerprint,
    runtimeEpoch:"synthetic-epoch",unitId:UNIT,
    allowedFunctions:Object.freeze([FUNCTION]),
    totalHttpLimit:2,unitHttpLimit:2,deadlineUnix:NOW+60,
    startedMonotonicMs:10000,runtimeLimitMs:5000,
  });
  const gate=createScheduledAcquisitionMoodleRequestGate({
    approved,offlineReplies:[ok(),ok()],...f.observations,
  });
  await assert.rejects(()=>gate.beforeHttpAttempt(Object.freeze({
    kind:"api",functionName:FUNCTION,method:"POST",attemptIndex:0,
    operationId:"moodle.courses.read",
  })),{code:"invalid_descriptor"});
  assert.equal(gate.snapshot().attemptedHttp,0);
  const client=new MoodleClient({
    baseUrl:"https://moodle.invalid",token:"dummy-offline-no-credential",
    fetchImpl:gate.fetchImpl,beforeHttpAttempt:gate.beforeHttpAttempt,
    requestOperationId:f.descriptor.operationId,cacheTtlMs:0,maxRetries:0,
  });
  await assert.rejects(()=>client.listCourses(),{
    code:"request_guard_denied",
  });
  assert.equal(gate.snapshot().lastRefusal,"unsafe_function");
  assert.equal(gate.snapshot().attemptedHttp,1,
    "hidden getSiteInfo was admitted, but enrollment was not");
  assert.equal(gate.snapshot().simulatedResponses,1);
  assert.deepEqual(f.observationsLog,["grant","kill","world","clock"]);
});

test("C2C-T1 distinct independent C2A unit gates do NOT establish a shared global ledger",async()=>{
  const state={spent:0,globalCeiling:1};
  const mk=unitId=>{
    const operationId=scheduledAcquisitionUnitDescriptor(unitId).operationId;
    const approved=Object.freeze({
      version:SCHEDULED_MOODLE_GATE_VERSION,operationId,
      grantRef:"synthetic-grant",installationId:"local-test",sourceAccount:ACCOUNT,
      runId:RUN,planDigest:"a".repeat(64),worldStateDigest:"b".repeat(64),
      runtimeEpoch:"synthetic-epoch",unitId,
      allowedFunctions:Object.freeze([FUNCTION]),
      totalHttpLimit:1,unitHttpLimit:1,deadlineUnix:NOW+30,
      startedMonotonicMs:10000,runtimeLimitMs:5000,
    });
    const gate=createScheduledAcquisitionMoodleRequestGate({
      approved,offlineReplies:[ok()],
      currentGrant:async()=>({
        grantRef:approved.grantRef,installationId:approved.installationId,
        sourceAccount:ACCOUNT,runId:RUN,planDigest:approved.planDigest,
        runtimeEpoch:"synthetic-epoch",status:"active",expiresAtUnix:NOW+30,
        totalHttpLimit:1,unitHttpLimit:1,
      }),
      currentKillSwitch:async()=>({
        state:"enabled",installationId:"local-test",sourceAccount:ACCOUNT,operationId,
      }),
      currentWorldState:async()=>({
        state:"safe",installationId:"local-test",sourceAccount:ACCOUNT,runId:RUN,
        planDigest:approved.planDigest,worldStateDigest:approved.worldStateDigest,
      }),
      readClock:()=>({utcUnix:NOW,monotonicMs:10001,runtimeEpoch:"synthetic-epoch"}),
    });
    return gate;
  };
  const first=mk("moodle:capabilities");
  const second=mk("moodle:courses");
  for(const [gate,unitId] of [[first,"moodle:capabilities"],[second,"moodle:courses"]]) {
    const descriptor=Object.freeze({
      kind:"api",functionName:FUNCTION,attemptIndex:0,method:"POST",
      operationId:scheduledAcquisitionUnitDescriptor(unitId).operationId,
    });
    await gate.beforeHttpAttempt(descriptor);
    const body=new URLSearchParams({wsfunction:FUNCTION});
    const response=await gate.fetchImpl("https://moodle.invalid/webservice/rest/server.php",
      {method:"POST",body});
    assert.equal(response.status,200);
    state.spent+=1;
  }
  assert.equal(first.snapshot().attemptedHttp,1);
  assert.equal(second.snapshot().attemptedHttp,1);
  assert.equal(state.spent,2);
  assert.ok(state.spent>state.globalCeiling,
    "independent local gates lack cross-unit atomic HTTP accounting");
});
