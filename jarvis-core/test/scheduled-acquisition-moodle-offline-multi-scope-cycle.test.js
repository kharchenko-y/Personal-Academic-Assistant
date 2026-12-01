import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { acquireWorldStateReadLease } from "../src/world-state-access-ownership.js";
import { randomUUID } from "node:crypto";

import { sha256 } from "../src/canonical.js";
import { openStore } from "../src/store.js";
import { verifyReplay } from "../src/replay.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";
import { inspectWorldStateAccess } from "../src/world-state-access-ownership.js";
import { MoodleClient,READ_ONLY_FUNCTIONS } from "../../vu-moodle-connector/src/moodle-client.js";
import { buildSupervisedAcademicAcquisitionPlan } from "../src/academic/supervised-acquisition-cycle.js";
import { deriveUntrustedScheduledMoodlePlanBinding } from "../src/academic/scheduled-acquisition-moodle-plan-binding.js";
import { scheduledAcquisitionUnitDescriptor,createScheduledAcquisitionGrant,SCHEDULED_ACQUISITION_POLICY_VERSION } from "../src/academic/scheduled-acquisition-grant.js";
import { initializeScheduledAcquisitionReconciliationJournal,reconcileScheduledAcquisitionTick } from "../src/academic/scheduled-acquisition-reconciliation.js";
import { readScheduledAcquisitionJournal,releaseScheduledAcquisitionSingleFlight } from "../src/academic/scheduled-acquisition-journal.js";
import { createOfflineScheduledMoodlePrepaidBudget } from "../src/academic/scheduled-acquisition-moodle-prepaid-attempt-budget.js";
import { buildUntrustedScheduledMoodleSourceOutcomes, captureMoodleSourceCycleRunBoundary } from "../src/academic/scheduled-acquisition-moodle-source-evidence.js";
import { createOfflineScheduledMoodleTwoScopeCycle,OFFLINE_MOODLE_TWO_SCOPE_CYCLE_VERSION } from "../src/academic/scheduled-acquisition-moodle-offline-multi-scope-cycle.js";

process.env.JARVIS_OPERATION_MODE="halt";
process.env.JARVIS_ALLOW_NETWORK="false";
const NOW=1_800_000_000,ACCOUNT="emokymai.vu.lt",RUN="offline-c2c-t3";
const CAP="moodle:capabilities",COURSES="moodle:courses";
const UNITS=[CAP,COURSES];
const site=()=>JSON.stringify({
  userid:17,siteurl:"https://moodle.invalid",release:"offline",
  functions:[...READ_ONLY_FUNCTIONS].map(name=>({name})),
});
const courses=()=>JSON.stringify([{
  id:1234,fullname:"Offline security",shortname:"SEC",
  startdate:NOW-100,enddate:NOW+1000,enablecompletion:1,
}]);
const ok=(body=site())=>({status:200,body,retryAfter:null});
const fail=(status=503)=>({status,body:"offline simulated refusal",retryAfter:0});
const timeout=()=>({throwCode:"timeout"});
function fixture(t,{budgets={[CAP]:3,[COURSES]:3},keys=["capabilities","courses"],seedHistoricalFailure=false,seedHistoricalPrefix=false}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-c2c-t3-"));
  const dbPath=path.join(dir,"world.sqlite"),journalPath=path.join(dir,"journal.json");
  const store=openStore(dbPath);
  if(seedHistoricalPrefix){
    const id=randomUUID(),date="2024-01-01T00:00:00.000Z";
    store.startRun({id,triggerName:"supervised_acquisition",
      sourceType:"vu_moodle",sourceAccount:ACCOUNT,scope:"source_capabilities",
      operationMode:"read_only",startedAt:date});
    store.finishRun({id,status:"verified",finishedAt:date});
  }
  if(seedHistoricalFailure){
    const id=randomUUID(),date="2024-01-01T00:00:00.000Z";
    store.startRun({id,triggerName:"supervised_acquisition",
      sourceType:"vu_moodle",sourceAccount:ACCOUNT,scope:"active_courses",
      operationMode:"read_only",startedAt:date});
    store.finishRun({id,status:"failed",finishedAt:date,
      errorCode:"moodle_provider_read_failed"});
  }
  store.close();
  const initialStateBinding={
    replayDigest:verifyReplay(dbPath).actualDigest,
    durableFingerprint:computeWorldStateDurableFingerprint(dbPath),
  };
  const descriptors=UNITS.map(scheduledAcquisitionUnitDescriptor);
  const grant=createScheduledAcquisitionGrant({
    installationId:"synthetic.installation",databaseIdentity:"synthetic.database",
    accounts:{moodle:ACCOUNT,calendar:"synthetic.calendar",gmail:"synthetic.gmail"},
    admittedUnits:UNITS,
    allowedOperationIds:descriptors.map(d=>d.operationId),
    allowedQueryIds:descriptors.map(d=>d.queryId),
    allowedDependencyIds:[],codeIdentity:"synthetic.code",configIdentity:"synthetic.config",
    policyIdentity:SCHEDULED_ACQUISITION_POLICY_VERSION,
    refreshMode:"on_nonfresh",activeFromUnix:NOW-3600,expiresAtUnix:NOW+3600,
    paused:false,revoked:false,
    unitBudgets:Object.fromEntries(UNITS.map(u=>[u,{
      attemptLimit:10,httpAttemptLimit:budgets[u],oauthAttemptLimit:1,runtimeMsLimit:10000,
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
    initialReplayDigest:initialStateBinding.replayDigest,
    initialDurableFingerprint:initialStateBinding.durableFingerprint,
    evidence:{evaluatedAtUnix:NOW,providerContentUsedAsAuthority:false},
  };
  const reconciliation=reconcileScheduledAcquisitionTick({
    journalPath,candidatePlan,grant,schedulerRunId:RUN,
    runtimeIdentity:"synthetic.runtime",runtimeEpoch:"synthetic-epoch",
    installationId:grant.installationId,databaseIdentity:grant.databaseIdentity,
    accounts:grant.accounts,codeIdentity:grant.codeIdentity,configIdentity:grant.configIdentity,
    policyIdentity:grant.policyIdentity,initialStateBinding:{...initialStateBinding},
    worldStateSafety:{
      version:"scheduled-acquisition-world-state-safety-v1",
      integrityOk:true,replayMatched:true,
      replayDigest:initialStateBinding.replayDigest,
      durableFingerprint:initialStateBinding.durableFingerprint,
      ownerPresent:false,publicationPresent:false,writeLeasePresent:false,recoveryRequired:false,
    },
    wallNowUnix:NOW,monotonicNowMs:10000,globalStop:false,
    wake:{kind:"scheduled",missedTickCount:0},
  });
  t.after(()=>{
    try {if(reconciliation.singleFlightLease)
      releaseScheduledAcquisitionSingleFlight(reconciliation.singleFlightLease);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  });
  assert.equal(reconciliation.status,"admitted");
  const journal=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
  const schedulerContext={
    runId:RUN,runtimeEpoch:"synthetic-epoch",
    installationId:grant.installationId,databaseIdentity:grant.databaseIdentity,
    grantRef:grant.grantRef,accounts:grant.accounts,
    codeIdentity:grant.codeIdentity,configIdentity:grant.configIdentity,
    policyIdentity:grant.policyIdentity,
    candidatePlanDigest:reconciliation.candidatePlanDigest,
    effectivePlanDigest:reconciliation.effectivePlanDigest,
  };
  const state={
    grantStatus:"active",kill:"enabled",world:"safe",
    epoch:"synthetic-epoch",account:ACCOUNT,
    grantRef:grant.grantRef,worldDigest:initialStateBinding.durableFingerprint,
  };
  const calls={[CAP]:[],[COURSES]:[]};
  const observations={};
  for(const unit of UNITS){
    let mono=10000;
    const log=calls[unit];
    observations[unit]={
      currentGrant:async()=>{
        log.push("grant");
        return {grantRef:state.grantRef,installationId:grant.installationId,
          sourceAccount:state.account,runId:RUN,planDigest:reconciliation.effectivePlanDigest,
          runtimeEpoch:"synthetic-epoch",status:state.grantStatus,expiresAtUnix:NOW+60,
          totalHttpLimit:budgets[unit],unitHttpLimit:budgets[unit]};
      },
      currentKillSwitch:async()=>{
        log.push("kill");
        return {state:state.kill,installationId:grant.installationId,
          sourceAccount:ACCOUNT,operationId:scheduledAcquisitionUnitDescriptor(unit).operationId};
      },
      currentWorldState:async()=>{
        log.push("world");
        return {state:state.world,installationId:grant.installationId,
          sourceAccount:ACCOUNT,runId:RUN,planDigest:reconciliation.effectivePlanDigest,
          worldStateDigest:state.worldDigest};
      },
      readClock:()=>{
        log.push("clock");
        return {utcUnix:NOW,monotonicMs:++mono,runtimeEpoch:state.epoch};
      },
    };
  }
  return {dbPath,journalPath,initialStateBinding,candidatePlan,reconciliation,grant,
    schedulerContext,expectedJournalDigest:sha256(journal),state,calls,observations,
    prepaidTotal:journal.runs[0].reservedBudget.httpAttempts};
}
const expected=(f,overrides={})=>({
  simulationOnly:true,dbPath:f.dbPath,journalPath:f.journalPath,
  expectedJournalDigest:f.expectedJournalDigest,
  grant:f.grant,candidatePlan:f.candidatePlan,reconciliation:f.reconciliation,
  schedulerContext:f.schedulerContext,initialStateBinding:f.initialStateBinding,
  sourceAccount:ACCOUNT,nowUnix:NOW,
  offlineReplies:{
    [CAP]:[ok()],
    [COURSES]:[ok(),ok(courses())],
  },
  observations:f.observations,
  maxRetries:2,...overrides,
});
const bridge=(f,extra={})=>createOfflineScheduledMoodleTwoScopeCycle(expected(f,extra));
const journal=f=>readScheduledAcquisitionJournal({
  journalPath:f.journalPath,maxBytes:f.grant.journalPolicy.maxBytes,
});
function contract(out){
  // Genuine T3 bridge supplies completionNowUnix: ()=>nowUnix+1.
  assert.equal(out.cycle.startedAtUnix,NOW);
  assert.equal(out.cycle.completedAtUnix,NOW+1);
  const {sourceOutcome:o,transportSimulation:s}=out;
  assert.equal(out.trust,"untrusted");assert.equal(out.authoritative,false);
  assert.equal(o.trust,"untrusted");assert.equal(o.authoritative,false);
  assert.equal(o.cycleStatus,"recovery_required");
  assert.equal(o.sourceEvidence.providerContact,"unknown");
  assert.equal(o.sourceEvidence.publication,"unknown");
  assert.equal(o.sourceEvidence.httpAttempts,null);
  assert.equal(o.sourceEvidence.oauthAttempts,null);
  assert.equal(o.finalStateBinding,null);
  assert.deepEqual(o.selectedUnits,UNITS);
  assert.deepEqual(o.units.map(x=>x.unitId),UNITS);
  for(const u of o.units){
    assert.equal(u.providerContact,"unknown");assert.equal(u.publication,"unknown");
    assert.equal(u.httpAttempts,null);assert.equal(u.oauthAttempts,null);
    assert.equal(u.finalStateBinding,null);
  }
  assert.equal(s.shared.trust,"simulation_only");
  assert.equal(s.shared.authoritative,false);
  assert.equal(s.shared.sourceHttpAttempts,null);
  assert.equal(s.shared.sourceOauthAttempts,null);
  assert.equal(s.shared.providerContact,"unknown");
  assert.equal(s.shared.durablePerRequestAccounting,false);
  assert.equal(s.shared.crossProcessExclusivity,false);
}
test("C2C-T3 actual two-scope E2E: branded scheduler -> prepaid C2A -> 2 MoodleClients -> ACQ-1 -> C2B1",async(t)=>{
  const f=fixture(t),oldFetch=globalThis.fetch;
  let touched=0;
  globalThis.fetch=()=>{touched++;throw Error("LIVE NETWORK ROUTE FORBIDDEN");};
  try{
    const cap=f.reconciliation.invocationCapability,ctx=f.schedulerContext;
    const bnd=deriveUntrustedScheduledMoodlePlanBinding({
      candidatePlan:f.candidatePlan,reconciliation:f.reconciliation,
      expectedRunId:ctx.runId,sourceAccount:ACCOUNT,
      initialStateBinding:f.initialStateBinding,
    });
    const checks={
      units:JSON.stringify(bnd.selectedUnitIds)===JSON.stringify(UNITS),
      keys:JSON.stringify(bnd.sourcePlanInputs.sourceKeys)===JSON.stringify(["courses","capabilities"]),
      scopes:JSON.stringify(bnd.sourcePlanInputs.scopes)===JSON.stringify(["active_courses","source_capabilities"]),
      capUnits:JSON.stringify(cap.selectedUnits)===JSON.stringify(UNITS),
      ops:JSON.stringify(cap.selectedOperations.map(o=>o.operationId))===
        JSON.stringify(UNITS.map(id=>scheduledAcquisitionUnitDescriptor(id).operationId)),
      due:JSON.stringify(f.reconciliation.effectivePlan.units.filter(u=>u.disposition==="due").map(u=>u.unitId))===
        JSON.stringify(UNITS),
      run:ctx.runId===cap.schedulerRunId,epoch:ctx.runtimeEpoch===cap.runtimeEpoch,
      install:ctx.installationId===cap.installationId,
      database:ctx.databaseIdentity===cap.databaseIdentity,
      grant:ctx.grantRef===cap.grantRef,
      code:ctx.codeIdentity===f.grant.codeIdentity,
      config:ctx.configIdentity===f.grant.configIdentity,
      policy:ctx.policyIdentity===cap.policyIdentity,
      candidate:ctx.candidatePlanDigest===bnd.schedulerCandidatePlanDigest,
      effective:ctx.effectivePlanDigest===bnd.schedulerEffectivePlanDigest,
      account:ctx.accounts.moodle===ACCOUNT&&ctx.accounts.moodle===cap.accounts.moodle,
      otherAccounts:ctx.accounts.calendar===cap.accounts.calendar&&ctx.accounts.gmail===cap.accounts.gmail,
      binding:cap.initialStateBinding.replayDigest===f.initialStateBinding.replayDigest&&
        cap.initialStateBinding.durableFingerprint===f.initialStateBinding.durableFingerprint,
      trusted:bnd.trust==="untrusted"&&bnd.authoritative===false&&
        bnd.providerReadAuthorized===false&&bnd.providerWriteAuthorized===false,
    };
    assert.deepEqual(Object.entries(checks).filter(([,v])=>!v).map(([k])=>k),[],
      "all positive binding predicates must hold");
    const b=bridge(f);
    assert.equal(b.version,OFFLINE_MOODLE_TWO_SCOPE_CYCLE_VERSION);
    assert.deepEqual(b.planBinding.selectedUnitIds,UNITS);
    assert.deepEqual(b.planBinding.sourcePlanInputs.sourceKeys,["courses","capabilities"]);
    assert.deepEqual(b.planBinding.sourcePlanInputs.scopes,["active_courses","source_capabilities"]);
    assert.equal(b.planBinding.sourcePlanDigest,null);
    assert.equal(b.planBinding.providerReadAuthorized,false);
    const out=await b.runCycle();
    contract(out);
    assert.equal(out.cycle.status,"completed");
    assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["verified","verified"]);
    assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.scope),["source_capabilities","active_courses"]);
    assert.equal(out.sourceOutcome.sourceSuccessorBindingMatched,true);
    assert.equal(out.sourceOutcome.durableReplayVerified,true);
    assert.equal(out.transportSimulation.shared.attemptedHttp,3);
    assert.deepEqual(out.transportSimulation.shared.unitAttempts,{[CAP]:1,[COURSES]:2});
    assert.equal(out.transportSimulation.capabilities.simulatedResponses,1);
    assert.equal(out.transportSimulation.courses.simulatedResponses,2);
    assert.equal(f.calls[CAP].length,4);
    assert.equal(f.calls[COURSES].length,8,"hidden site-info and enrollment both charged to COURSES");
    assert.equal(touched,0);
    assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
    assert.equal(sha256(journal(f)),f.expectedJournalDigest);
    assert.equal(inspectWorldStateAccess(f.dbPath).owner,null);
    assert.equal(inspectWorldStateAccess(f.dbPath).publication,null);
    assert.equal(verifyReplay(f.dbPath).matched,true);
    assert.equal(out.cycle.finalReplayDigest,verifyReplay(f.dbPath).actualDigest);
    assert.equal(out.sourceOutcome.sourceEvidence.finalStateBinding.durableFingerprint,
      computeWorldStateDurableFingerprint(f.dbPath));
    assert.notEqual(out.sourceOutcome.sourcePlanDigest,out.sourceOutcome.candidatePlanDigest);
    assert.notEqual(out.sourceOutcome.sourcePlanDigest,out.sourceOutcome.effectivePlanDigest);
    assert.equal(JSON.stringify(out).includes("dummy-only-no-provider-secret"),false);
    await assert.rejects(()=>b.runCycle(),{code:"offline_moodle_two_scope_binding_invalid"});
  }finally{globalThis.fetch=oldFetch;}
});
test("C2C-T3 capabilities retry costs shared budget; courses still uses only its own operation",async(t)=>{
  const f=fixture(t);
  const b=bridge(f,{offlineReplies:{
    [CAP]:[fail(429),ok()],
    [COURSES]:[ok(),ok(courses())],
  }});
  const out=await b.runCycle();
  contract(out);
  assert.equal(out.cycle.status,"completed");
  assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["verified","verified"]);
  assert.equal(out.transportSimulation.shared.attemptedHttp,4);
  assert.deepEqual(out.transportSimulation.shared.unitAttempts,{[CAP]:2,[COURSES]:2});
  assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
});
test("C2C-T3 first scope denied: second scope is blocked and no courses HTTP was dispatched",async(t)=>{
  for(const mode of ["http_503","timeout","revoked","world"]){
    await t.test(mode,async(t)=>{
      const f=fixture(t);
      let change;
      if(mode==="revoked")change=()=>f.state.grantStatus="revoked";
      if(mode==="world")change=()=>f.state.world="unsafe";
      if(change)change();
      const b=bridge(f,{maxRetries:0,offlineReplies:{
        [CAP]:[mode==="timeout"?timeout():fail(503)],
        [COURSES]:[ok(),ok(courses())],
      }});
      const out=await b.runCycle();
      contract(out);
      assert.notEqual(out.cycle.status,"completed");
      assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["unknown","blocked"]);
      assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.phase),["entered","not_entered"]);
      assert.equal(out.transportSimulation.courses.simulatedResponses,0);
      assert.equal(out.transportSimulation.shared.unitAttempts[COURSES],0);
      assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
    });
  }
});
test("C2C-T3 verified capabilities prefix survives denied courses site-info or enrollment",async(t)=>{
  for(const [which,replies] of [
    ["site-info",[fail(503)]],
    ["enrollment",[ok(),fail(503)]],
  ]){
    await t.test(which,async(t)=>{
      const f=fixture(t);
      const b=bridge(f,{maxRetries:0,offlineReplies:{
        [CAP]:[ok()],
        [COURSES]:replies,
      }});
      const out=await b.runCycle();
      contract(out);
      assert.notEqual(out.cycle.status,"completed");
      assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["verified","unknown"]);
      assert.equal(out.sourceOutcome.sourceEvidence.records[0].phase,"entered");
      assert.equal(out.transportSimulation.shared.unitAttempts[CAP],1);
      assert.equal(out.transportSimulation.shared.unitAttempts[COURSES],replies.length);
      assert.equal(out.transportSimulation.courses.simulatedResponses,replies.length);
      assert.equal(out.sourceOutcome.units[0].errorCode,"publication_uncertain");
      assert.equal(out.sourceOutcome.units[1].errorCode,"provider_contact_uncertain");
      assert.equal(verifyReplay(f.dbPath).matched,true);
      assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
    });
  }
});
test("C2C-T3 lower shared cap cannot borrow a capability unit reservation for hidden courses requests",async(t)=>{
  const f=fixture(t);
  const b=bridge(f,{sharedHttpCap:2});
  const out=await b.runCycle();
  contract(out);
  assert.notEqual(out.cycle.status,"completed");
  assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["verified","unknown"]);
  assert.equal(out.transportSimulation.shared.attemptedHttp,2);
  assert.deepEqual(out.transportSimulation.shared.unitAttempts,{[CAP]:1,[COURSES]:1});
  assert.equal(out.transportSimulation.courses.simulatedResponses,1);
  assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
});
test("C2C-T3 courses per-unit budget 1 cannot use spare capabilities budget on hidden second call",async(t)=>{
  const f=fixture(t,{budgets:{[CAP]:3,[COURSES]:1}});
  const out=await bridge(f).runCycle();
  contract(out);
  assert.notEqual(out.cycle.status,"completed");
  assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["verified","unknown"]);
  assert.deepEqual(out.transportSimulation.shared.unitAttempts,{[CAP]:1,[COURSES]:1});
  assert.equal(out.transportSimulation.courses.simulatedResponses,1);
  assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
});
test("C2C-T3 fake run, grant, source account and selected plan fail before HTTP",async(t)=>{
  for(const [label,modify] of [
    ["run",f=>({schedulerContext:{...f.schedulerContext,runId:"forged"}})],
    ["epoch",f=>({schedulerContext:{...f.schedulerContext,runtimeEpoch:"forged"}})],
    ["account",f=>({sourceAccount:"forged.example"})],
    ["grant ref",f=>({schedulerContext:{...f.schedulerContext,grantRef:"sgrant."+("f".repeat(32))}})],
    ["candidate digest",f=>({schedulerContext:{...f.schedulerContext,candidatePlanDigest:"f".repeat(64)}})],
    ["effective digest",f=>({schedulerContext:{...f.schedulerContext,effectivePlanDigest:"f".repeat(64)}})],
    ["wrong operation",f=>({schedulerContext:{...f.schedulerContext,codeIdentity:"moodle.assignments.read"}})],
    ["wrong selected scopes",f=>({candidatePlan:{...f.candidatePlan,
      plan:structuredClone(buildSupervisedAcademicAcquisitionPlan({moodleRefreshSources:["courses"]}))}})],
    ["reconciliation forged",f=>({reconciliation:Object.freeze({
      ...f.reconciliation,invocationCapability:{...f.reconciliation.invocationCapability},
    })})],
    ["alternate grant",f=>({grant:{...f.grant,revoked:true}})],
  ]){
    await t.test(label,t=>{
      const f=fixture(t);
      assert.throws(()=>bridge(f,modify(f)),{code:"offline_moodle_two_scope_binding_invalid"});
      assert.equal(f.calls[CAP].length,0);
      assert.equal(f.calls[COURSES].length,0);
      assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
    });
  }
});
test("C2C-T3 unsafe World State, changed v3 journal and stolen lease deny before source processing",async(t)=>{
  await t.test("World State owned before bridge",t=>{
    const f=fixture(t),access=inspectWorldStateAccess(f.dbPath);
    assert.equal(access.owner,null);
    assert.throws(()=>bridge(f,{initialStateBinding:{
      ...f.initialStateBinding,durableFingerprint:"f".repeat(64),
    }}),{code:"offline_moodle_two_scope_binding_invalid"});
  });
  await t.test("changed journal digest",t=>{
    const f=fixture(t);
    const raw=JSON.parse(fs.readFileSync(f.journalPath,"utf8"));
    raw.updatedAtUnix+=1;
    fs.writeFileSync(f.journalPath,JSON.stringify(raw));
    assert.throws(()=>bridge(f),{code:"offline_moodle_two_scope_binding_invalid"});
  });
  await t.test("missing scheduler lease",t=>{
    const f=fixture(t),lease=f.reconciliation.singleFlightLease;
    const original=fs.readFileSync(lease.lockPath,"utf8");
    try{
      fs.unlinkSync(lease.lockPath);
      assert.throws(()=>bridge(f),{code:"offline_moodle_two_scope_binding_invalid"});
    }finally{fs.writeFileSync(lease.lockPath,original);}
  });
});
test("C2C-T3 retry denied by current kill, grant, world or epoch retains conservative charge",async(t)=>{
  for(const [label,change] of [
    ["revoke",f=>f.state.grantStatus="revoked"],
    ["kill",f=>f.state.kill="disabled"],
    ["world",f=>f.state.world="unsafe"],
    ["epoch",f=>f.state.epoch="rotated"],
  ]){
    await t.test(label,async t=>{
      const f=fixture(t);
      const b=bridge(f,{offlineReplies:{
        [CAP]:[fail(429),ok()],
        [COURSES]:[ok(),ok(courses())],
      },sleep:{
        [CAP]:async()=>change(f),
        [COURSES]:async()=>{},
      }});
      const out=await b.runCycle();
      contract(out);
      assert.notEqual(out.cycle.status,"completed");
      assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["unknown","blocked"]);
      assert.equal(out.transportSimulation.shared.unitAttempts[CAP],2);
      assert.equal(out.transportSimulation.capabilities.simulatedResponses,1);
      assert.equal(out.transportSimulation.shared.unitAttempts[COURSES],0);
      assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
    });
  }
});
test("C2C-T3 fixed facade does not expose extra functions, transport or new execution authority",async(t)=>{
  const f=fixture(t),b=bridge(f);
  assert.equal(Object.keys(b).includes("facade"),false);
  assert.equal(Object.keys(b).includes("client"),false);
  assert.equal(Object.keys(b).includes("fetchImpl"),false);
  assert.equal(Object.keys(b).includes("probe"),false);
  assert.equal(Object.isFrozen(b),true);
  assert.throws(()=>bridge(f,{fetchImpl:()=>{throw new Error("live");}}),{
    code:"offline_moodle_two_scope_binding_invalid",
  });
  assert.throws(()=>bridge(f,{requestOperationId:"moodle.assignments.read"}),{
    code:"offline_moodle_two_scope_binding_invalid",
  });
  const out=await b.runCycle();contract(out);
  assert.equal(journal(f).runs[0].state,"reserved");
  assert.equal(out.transportSimulation.shared.journalReservationHttp,f.prepaidTotal);
});
function actualC2B1(f,b,cycle,localRunBoundary=null) {
  return buildUntrustedScheduledMoodleSourceOutcomes({
    dbPath:f.dbPath,cycle,schedulerContext:f.schedulerContext,localRunBoundary,
    sourcePlanning:{candidatePlan:f.candidatePlan,
      reconciliation:f.reconciliation,planBinding:b.planBinding},
  });
}
function newPreCycleWitness(f){
  return captureMoodleSourceCycleRunBoundary({
    dbPath:f.dbPath,cycleId:f.schedulerContext.runId,
    sourceAccount:ACCOUNT,sourceKeys:["courses","capabilities"],
    scopes:["active_courses","source_capabilities"],
    initialStateBinding:f.initialStateBinding,startedAtUnix:NOW,
  });
}

test("C2C-T3 C2B1 owner-released stopped failure retains only untrusted scoped recovery",async t=>{
  for (const [name,answers,states] of [
    ["capabilities denied",{[CAP]:[fail(503)],[COURSES]:[ok(),ok(courses())]},["unknown","blocked"]],
    ["courses site-info denied",{[CAP]:[ok()],[COURSES]:[fail(503)]},["verified","unknown"]],
    ["courses enrollment denied",{[CAP]:[ok()],[COURSES]:[ok(),fail(503)]},["verified","unknown"]],
  ]) await t.test(name,async t=>{
    const f=fixture(t),b=bridge(f,{maxRetries:0,offlineReplies:answers});
    const out=await b.runCycle();
    contract(out);
    assert.equal(out.cycle.status,"stopped");
    assert.equal(out.cycle.stopReason,"moodle_failed");
    assert.equal(out.cycle.recoveryRequired,false);
    assert.equal(out.sourceOutcome.recoveryRequired,true);
    assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(r=>r.state),states);
    assert.equal(out.sourceOutcome.sourceSuccessorBindingMatched,false);
    assert.equal(out.sourceOutcome.durableReplayVerified,true);
    assert.equal(inspectWorldStateAccess(f.dbPath).owner,null);
    assert.equal(inspectWorldStateAccess(f.dbPath).publication,null);
    assert.equal(verifyReplay(f.dbPath).matched,true);
    assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
    assert.equal(out.sourceOutcome.sourceEvidence.httpAttempts,null);
    assert.equal(out.sourceOutcome.sourceEvidence.oauthAttempts,null);
    assert.equal(out.transportSimulation.shared.providerContact,"unknown");
    // No second normalization without the original pre-cycle witness.
    assert.throws(()=>actualC2B1(f,b,out.cycle),{
      code:"moodle_source_evidence_invalid",
    });
  });
});

test("C2C-T3 C2B1 refuses forged ordinary stop, all-success source and completed mismatch",async t=>{
  const successFixture=fixture(t),successBridge=bridge(successFixture);
  const success=await successBridge.runCycle();
  const fakeStop={...success.cycle,status:"stopped",stopReason:"moodle_failed",
    recoveryRequired:false};
  assert.throws(()=>actualC2B1(successFixture,successBridge,fakeStop),{
    code:"moodle_source_evidence_invalid"});
  const f=fixture(t),b=bridge(f,{maxRetries:0,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
  }});
  const failure=await b.runCycle();
  assert.equal(failure.cycle.status,"stopped");
  for (const override of [
    {status:"completed"},{stopReason:"not_moodle_failed"},
    {recoveryRequired:true},{ownershipAcquired:false},
    {initialOwnerGeneration:100},
  ]) {
    assert.throws(()=>actualC2B1(f,b,{...failure.cycle,...override}),{
      code:"moodle_source_evidence_invalid"});
  }
});

test("C2C-T3 C2B1 rejects changed verified successor without a real source failure",async t=>{
  const f=fixture(t),b=bridge(f),out=await b.runCycle();
  assert.equal(out.cycle.status,"completed");
  const before=computeWorldStateDurableFingerprint(f.dbPath);
  const db=new DatabaseSync(f.dbPath);
  try {
    const row=db.prepare("SELECT id FROM automation_run WHERE status='verified' LIMIT 1").get();
    assert.ok(row,"verified local fixture has a real ingestion row");
    db.prepare("UPDATE automation_run SET stats_json = ? WHERE id = ?")
      .run('{"offline_test_tamper":true}',row.id);
  } finally {db.close();}
  assert.equal(verifyReplay(f.dbPath).matched,true);
  assert.notEqual(computeWorldStateDurableFingerprint(f.dbPath),before);
  assert.throws(()=>actualC2B1(f,b,out.cycle),{code:"moodle_source_evidence_invalid"});
});


test("C2C-T3 C2B1 rejects actual residual owner and publication barrier in disposable World State",async t=>{
  for (const residue of ["owner","publication"]) await t.test(residue,async t=>{
    const f=fixture(t),b=bridge(f,{maxRetries:0,offlineReplies:{
      [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
    }});
    const acceptedWitness=newPreCycleWitness(f);
    const residueWitness=newPreCycleWitness(f);
    const out=await b.runCycle();
    assert.equal(out.cycle.status,"stopped");
    assert.equal(actualC2B1(f,b,out.cycle,acceptedWitness).cycleStatus,"recovery_required");
    const actual=inspectWorldStateAccess(f.dbPath);
    assert.equal(actual.owner,null);
    assert.equal(actual.publication,null);
    const dir=fs.realpathSync(f.dbPath)+".acq-access";
    fs.mkdirSync(dir,{recursive:true});
    const who=out.sourceOutcome.sourceEvidence.ownerId;
    if (residue==="owner") fs.writeFileSync(path.join(dir,"owner.json"),JSON.stringify({
      version:"world-state-ownership-v1",database:actual.database,
      ownerId:who,generation:0,
      initialReplayDigest:f.initialStateBinding.replayDigest,
      expectedReplayDigest:out.cycle.finalReplayDigest,
      acquiredAtUnix:NOW,proofVerifier:"a".repeat(64),
    }));
    else fs.writeFileSync(path.join(dir,"publication.json"),JSON.stringify({
      version:"world-state-publication-barrier-v1",purpose:"publication",
      databasePathHash:actual.database.pathHash,barrierId:randomUUID(),
      ownerId:who,ownerGeneration:0,
      expectedReplayDigest:out.cycle.finalReplayDigest,
      verifiedReplayDigest:out.cycle.finalReplayDigest,
      state:"ready",createdAtUnix:NOW,
    }));
    const confirmed=inspectWorldStateAccess(f.dbPath);
    assert.ok(residue==="owner" ? confirmed.owner : confirmed.publication,
      "valid World State owner or barrier must be recognized before refusal");
    assert.throws(()=>actualC2B1(f,b,out.cycle,residueWitness),{
      code:"moodle_source_evidence_invalid",
    });
  });
});

test("C2C-T3 C2B1 fails closed after a corrupted real source replay record",async t=>{
  const f=fixture(t),b=bridge(f);
  const out=await b.runCycle();
  const db=new DatabaseSync(f.dbPath);
  try {
    const event=db.prepare("SELECT rowid AS id FROM current_entity LIMIT 1").get();
    assert.ok(event);
    db.prepare("UPDATE current_entity SET payload_json = ? WHERE rowid = ?")
      .run('{"synthetic_corruption":true}',event.id);
  } finally {db.close();}
  assert.equal(verifyReplay(f.dbPath).matched,false);
  assert.throws(()=>actualC2B1(f,b,out.cycle),{code:"moodle_source_evidence_invalid"});
});


test("C2C-T3 current local failure must not borrow historical 2024 failed run",async t=>{
  const f=fixture(t,{seedHistoricalFailure:true,seedHistoricalPrefix:true});
  const b=bridge(f,{maxRetries:0,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
  }});
  const out=await b.runCycle();
  contract(out);
  assert.equal(out.cycle.status,"stopped");
  const db=new DatabaseSync(f.dbPath,{readOnly:true});
  try {
    const rows=db.prepare("SELECT id, started_at, status FROM automation_run WHERE scope='active_courses' ORDER BY rowid").all();
    assert.equal(rows.length,2);
    assert.equal(rows[0].started_at,"2024-01-01T00:00:00.000Z");
    assert.equal(rows[0].status,"failed");
    assert.equal(rows[1].started_at,new Date(NOW*1000).toISOString());
    assert.equal(rows[1].status,"failed");
    assert.notEqual(rows[0].id,rows[1].id);
    const prefix=db.prepare("SELECT id, started_at, status FROM automation_run WHERE scope='source_capabilities' ORDER BY rowid").all();
    assert.equal(prefix.length,2);
    assert.equal(prefix[0].started_at,"2024-01-01T00:00:00.000Z");
    assert.equal(prefix[0].status,"verified");
    assert.equal(prefix[1].started_at,new Date(NOW*1000).toISOString());
    assert.equal(prefix[1].status,"verified");
    assert.notEqual(prefix[0].id,prefix[1].id);
  } finally {db.close();}
  assert.equal(out.sourceOutcome.sourceSuccessorBindingMatched,false);
});

test("C2C-T3 C2B1 refuses a structurally VALID ready publication barrier",async t=>{
  const f=fixture(t),b=bridge(f,{maxRetries:0,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
  }});
  const acceptedWitness=newPreCycleWitness(f);
  const barrierWitness=newPreCycleWitness(f);
  const out=await b.runCycle();
  assert.equal(actualC2B1(f,b,out.cycle,acceptedWitness).cycleStatus,"recovery_required");
  const access=inspectWorldStateAccess(f.dbPath);
  assert.equal(access.publication,null);
  const dir=fs.realpathSync(f.dbPath)+".acq-access";
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"publication.json"),JSON.stringify({
    version:"world-state-publication-barrier-v1",purpose:"publication",
    databasePathHash:access.database.pathHash,barrierId:randomUUID(),
    ownerId:out.sourceOutcome.sourceEvidence.ownerId,ownerGeneration:0,
    expectedReplayDigest:out.cycle.finalReplayDigest,
    verifiedReplayDigest:out.cycle.finalReplayDigest,
    state:"ready",createdAtUnix:NOW,
  }));
  const confirmed=inspectWorldStateAccess(f.dbPath);
  assert.notEqual(confirmed.publication,null,
    "World State inspector must recognize a valid ready barrier");
  assert.equal(confirmed.publication.state,"ready");
  assert.throws(()=>actualC2B1(f,b,out.cycle,barrierWitness),{
    code:"moodle_source_evidence_invalid",
  });
});


test("C2C-T3 owner-released C2B1 accepts the real +1 completion exactly",async t=>{
  const f=fixture(t);
  const b=bridge(f,{maxRetries:0,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
  }});
  const witness=newPreCycleWitness(f);
  const out=await b.runCycle();
  contract(out);
  assert.equal(out.cycle.status,"stopped");
  assert.equal(out.cycle.completedAtUnix,out.cycle.startedAtUnix+1);
  assert.equal(actualC2B1(f,b,out.cycle,witness).cycleStatus,"recovery_required");
  assert.equal(out.sourceOutcome.sourceSuccessorBindingMatched,false);
  assert.equal(out.sourceOutcome.sourceEvidence.httpAttempts,null);
  assert.equal(out.sourceOutcome.sourceEvidence.oauthAttempts,null);
});

test("C2C-T3 owner-released C2B1 rejects missing, early, excessive or unrelated completion clocks",async t=>{
  for(const [label,value] of [
    ["missing",undefined],
    ["null",null],
    ["earlier",NOW-1],
    ["equal start",NOW],
    ["unrelated plus two",NOW+2],
    ["excess plus hour",NOW+3600],
    ["noninteger",NOW+1.5],
    ["string",String(NOW+1)],
    ["unsafe",Number.MAX_SAFE_INTEGER+1],
  ]) await t.test(label,async t=>{
    const f=fixture(t),b=bridge(f,{maxRetries:0,offlineReplies:{
      [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
    }});
    const witness=newPreCycleWitness(f);
    const out=await b.runCycle();
    contract(out);
    const cycle={...out.cycle};
    if(value===undefined)delete cycle.completedAtUnix;
    else cycle.completedAtUnix=value;
    assert.throws(()=>actualC2B1(f,b,cycle,witness),{
      code:"moodle_source_evidence_invalid",
    },label);
    assert.equal(out.transportSimulation.shared.providerContact,"unknown");
    assert.equal(out.sourceOutcome.units[0].httpAttempts,null);
    assert.equal(out.sourceOutcome.sourceEvidence.httpAttempts,null);
  });
});


test("C2C-T3 settlement: verified G0 capabilities prefix then unknown courses advances owner to G1/R1",async t=>{
  const f=fixture(t),b=bridge(f,{maxRetries:0,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
  }});
  const out=await b.runCycle();
  contract(out);
  assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["verified","unknown"]);
  assert.equal(out.sourceOutcome.sourceEvidence.ownerGeneration,0);
  assert.equal(out.cycle.status,"stopped");
  assert.equal(out.cycle.recoveryRequired,false);
  assert.equal(out.cycle.initialOwnerGeneration,0);
  assert.equal(out.cycle.finalOwnerGeneration,1);
  assert.equal(out.cycle.outcomes[0].generationBefore,1);
  assert.equal(out.cycle.outcomes[0].generationAfter,1);
  assert.notEqual(out.cycle.finalReplayDigest,f.initialStateBinding.replayDigest);
  assert.equal(out.cycle.finalReplayDigest,verifyReplay(f.dbPath).actualDigest);
  assert.equal(inspectWorldStateAccess(f.dbPath).owner,null);
  assert.equal(inspectWorldStateAccess(f.dbPath).publication,null);
  assert.equal(out.sourceOutcome.sourceSuccessorBindingMatched,false);
  assert.equal(out.sourceOutcome.cycleStatus,"recovery_required");
  assert.equal(out.sourceOutcome.finalStateBinding,null);
  assert.equal(out.sourceOutcome.sourceEvidence.httpAttempts,null);
  assert.equal(out.sourceOutcome.sourceEvidence.oauthAttempts,null);
  assert.deepEqual(out.transportSimulation.shared.unitAttempts,{[CAP]:1,[COURSES]:2});
  assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
});

test("C2C-T3 settlement: first-scope UNKNOWN keeps G0 and blocks courses",async t=>{
  const f=fixture(t),b=bridge(f,{maxRetries:0,offlineReplies:{
    [CAP]:[fail(503)],[COURSES]:[ok(),ok(courses())],
  }});
  const out=await b.runCycle();
  contract(out);
  assert.deepEqual(out.sourceOutcome.sourceEvidence.records.map(x=>x.state),["unknown","blocked"]);
  assert.equal(out.cycle.initialOwnerGeneration,0);
  assert.equal(out.cycle.finalOwnerGeneration,0);
  assert.equal(out.cycle.finalReplayDigest,f.initialStateBinding.replayDigest);
  assert.equal(out.transportSimulation.shared.unitAttempts[COURSES],0);
});

// Further negative cases: read-lease/ingestion-lock, source checkpoint,
// stale run IDs, foreign owner/barrier and rollback/settlement-after-release
// must prove genuine positive control first and remain fail-closed.


test("C2C-T3 settlement: active read lease after verified prefix cannot be settled",async t=>{
  const f=fixture(t);let lease=null;
  const b=bridge(f,{maxRetries:1,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[fail(429),fail(503)],
  },sleep:{[CAP]:async()=>{},[COURSES]:async()=>{
    lease=acquireWorldStateReadLease(f.dbPath);
  }}});
  try{
    const out=await b.runCycle();
    assert.equal(out.cycle.status,"recovery_required");
    assert.equal(out.cycle.recoveryRequired,true);
    assert.equal(out.cycle.finalReplayDigest,null);
    assert.equal(out.sourceOutcome.trust,"untrusted");
    assert.equal(inspectWorldStateAccess(f.dbPath).owner?.generation,0);
    assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
  }finally{lease?.release();}
});

test("C2C-T3 settlement: replay-covered tamper after verified prefix refuses advancement",async t=>{
  const f=fixture(t);
  // This fixture is exclusively disposable test SQLite. Never open a production DB.
  // The callback runs while runIngestion holds an ingestion_lock. Calling
  // verifyReplay() here throws replay_scope_locked BEFORE the SQL UPDATE.
  // Record bounded evidence only. No test assertion or replay inspection in hook.
  const fault={hookEntered:false,mutationAttempted:false,updatedRows:null,
    writeCommitted:false,readbackConfirmed:false,hookError:null,
    rowId:null,identity:null,tamperPayload:'{"tamper_for_replay_test":true}'};
  const hookFailure=cause=>{
    const code=cause && typeof cause.code==="string" ? cause.code : "hook_step_failed";
    fault.hookError=/^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "hook_step_failed";
  };
  const b=bridge(f,{maxRetries:1,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[fail(429),fail(503)],
  },sleep:{[CAP]:async()=>{},[COURSES]:async()=>{
    fault.hookEntered=true;
    let db=null, transactionOpen=false;
    try{
      db=new DatabaseSync(f.dbPath);
      const row=db.prepare(`SELECT rowid,source_type,source_account,scope,
        entity_type,entity_key,payload_json FROM current_entity
        WHERE scope='source_capabilities' ORDER BY rowid LIMIT 1`).get();
      if(!row){fault.hookError="verified_prefix_row_missing";return;}
      fault.rowId=row.rowid;
      fault.identity={sourceType:row.source_type,sourceAccount:row.source_account,
        scope:row.scope,entityType:row.entity_type,entityKey:row.entity_key};
      if(row.payload_json===fault.tamperPayload){
        fault.hookError="baseline_already_tampered";return;
      }
      db.exec("BEGIN IMMEDIATE");transactionOpen=true;
      fault.mutationAttempted=true;
      const change=db.prepare("UPDATE current_entity SET payload_json=? WHERE rowid=?")
        .run(fault.tamperPayload,row.rowid);
      fault.updatedRows=Number(change.changes);
      if(fault.updatedRows!==1){fault.hookError="unexpected_update_count";return;}
      db.exec("COMMIT");transactionOpen=false;
      fault.writeCommitted=true;
    }catch(cause){hookFailure(cause);}
    finally{
      if(db){
        if(transactionOpen){try{db.exec("ROLLBACK");}catch{fault.hookError??="rollback_failed";}}
        try{db.close();}catch{fault.hookError??="close_failed";}
      }
    }
    if(fault.writeCommitted && fault.hookError===null){
      let readback=null;
      try{
        readback=new DatabaseSync(f.dbPath,{readOnly:true});
        const row=readback.prepare("SELECT payload_json FROM current_entity WHERE rowid=?")
          .get(fault.rowId);
        fault.readbackConfirmed=row?.payload_json===fault.tamperPayload;
        if(!fault.readbackConfirmed)fault.hookError="readback_mismatch";
      }catch(cause){hookFailure(cause);}
      finally{if(readback)try{readback.close();}catch{fault.hookError??="readback_close_failed";}}
    }
  }}});

  // Capture BOTH outcomes. Never assert an expected rejection before proving
  // that the adversarial write really happened and persisted through the cycle.
  let cycleError=null,cycleResult=null;
  try{cycleResult=await b.runCycle();}catch(cause){cycleError=cause;}
  assert.equal(fault.hookEntered,true,"retry hook must actually be entered");
  assert.equal(fault.mutationAttempted,true,"tamper UPDATE must be attempted");
  assert.equal(fault.updatedRows,1,"exactly one verified-prefix entity changed");
  assert.equal(fault.writeCommitted,true,"SQLite write transaction must COMMIT");
  assert.equal(fault.readbackConfirmed,true,"independent readback must confirm write");
  assert.equal(fault.hookError,null,"hook must finish with no swallowed error");
  assert.ok(fault.rowId!==null && fault.identity,"target identity must be observed");

  // Independent AFTER-CYCLE forensic read only. Reads deliberately bypass the
  // production lease API ONLY on this disposable test fixture; never expose
  // these direct SQLite checks as production logic or authorization evidence.
  let forensic=null;
  try{
    forensic=new DatabaseSync(f.dbPath,{readOnly:true});
    const entity=forensic.prepare(`SELECT payload_json FROM current_entity
      WHERE rowid=? AND source_type=? AND source_account=? AND scope=?
      AND entity_type=? AND entity_key=?`).get(
        fault.rowId,fault.identity.sourceType,fault.identity.sourceAccount,
        fault.identity.scope,fault.identity.entityType,fault.identity.entityKey);
    assert.equal(entity?.payload_json,fault.tamperPayload,
      "tamper must persist THROUGH cycle settlement, not only inside hook");
    const committed=forensic.prepare(`SELECT scm.payload_json FROM scope_commit_member scm
      JOIN scope_commit sc ON sc.id=scm.commit_id
      WHERE sc.source_type=? AND sc.source_account=? AND sc.scope=?
      AND scm.entity_type=? AND scm.entity_key=?
      ORDER BY sc.id DESC LIMIT 1`).get(
        fault.identity.sourceType,fault.identity.sourceAccount,fault.identity.scope,
        fault.identity.entityType,fault.identity.entityKey);
    assert.ok(committed,"replay-covered scope-commit member must exist");
    assert.notEqual(committed.payload_json,entity.payload_json,
      "persisted current entity must diverge from replay source-of-truth");
  }finally{forensic?.close();}

  const access=inspectWorldStateAccess(f.dbPath);
  // Never call verifyReplay when owner/barrier prevents a normal lease.
  // Only if BOTH are absent can we inspect public replay, and in that
  // scenario releasing a corrupt G1 successor remains a security FAILURE.
  if(access.owner===null && access.publication===null){
    assert.equal(verifyReplay(f.dbPath).matched,false,
      "unexpected owner release still must not make replay look matched");
  }
  assert.ok(access.owner!==null || access.publication!==null,
    "replay mismatch must not be accepted as an owner-released G1 successor");
  assert.equal(cycleResult,null,"tampered cycle must never return a success envelope");
  assert.equal(cycleError?.code,"offline_moodle_two_scope_binding_invalid",
    "refusal code is assessed ONLY after independent injection evidence");
  assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
});


test("C2C-T3 FULL C2B1: witnessed G1/R1 positive precedes forged outer lineage negative cases",async t=>{
  const f=fixture(t);
  const good=bridge(f,{maxRetries:0,offlineReplies:{
    [CAP]:[ok()],[COURSES]:[ok(),fail(503)],
  }});
  const originals={
    g1: newPreCycleWitness(f),
    wrongBefore: newPreCycleWitness(f),
    wrongPrevious: newPreCycleWitness(f),
    wrongAfter: newPreCycleWitness(f),
    wrongNext: newPreCycleWitness(f),
    forgedG0: newPreCycleWitness(f),
    wrongInitialOwner: newPreCycleWitness(f),
    wrongCompleted: newPreCycleWitness(f),
  };
  // REAL SQLite + MoodleClient + ACQ-1 + C2B1, not a fabricated cycle.
  const actual=await good.runCycle();
  contract(actual);
  assert.deepEqual(actual.sourceOutcome.sourceEvidence.records.map(x=>x.state),
    ["verified","unknown"]);
  assert.equal(actual.cycle.status,"stopped");
  assert.equal(actual.cycle.initialOwnerGeneration,0);
  assert.equal(actual.cycle.finalOwnerGeneration,1);
  assert.equal(actual.cycle.outcomes[0].generationBefore,1);
  assert.equal(actual.cycle.outcomes[0].generationAfter,1);
  assert.equal(actual.cycle.outcomes[0].previousReplayDigest,actual.cycle.finalReplayDigest);
  assert.equal(actual.sourceOutcome.sourceEvidence.ownerGeneration,0);
  assert.equal(actual.sourceOutcome.sourceEvidence.initialStateBinding.replayDigest,
    f.initialStateBinding.replayDigest);
  assert.equal(actual.sourceOutcome.cycleStatus,"recovery_required");
  assert.equal(actual.sourceOutcome.finalStateBinding,null);
  assert.equal(inspectWorldStateAccess(f.dbPath).owner,null);
  assert.equal(inspectWorldStateAccess(f.dbPath).publication,null);
  assert.equal(verifyReplay(f.dbPath).matched,true);
  // A second independent witness captured BEFORE the original execution
  // must also pass FULL C2B1 on the genuine owner-released partial.
  const independently=actualC2B1(f,good,actual.cycle,originals.g1);
  assert.equal(independently.trust,"untrusted");
  assert.equal(independently.authoritative,false);
  assert.equal(independently.sourceSuccessorBindingMatched,false);
  const G0=f.initialStateBinding.replayDigest;
  const R1=actual.cycle.finalReplayDigest;
  const row=actual.cycle.outcomes[0];
  const variants=[
    ["wrongBefore",{generationBefore:0}],
    ["wrongPrevious",{previousReplayDigest:G0}],
    ["wrongAfter",{generationAfter:0}],
    ["wrongNext",{nextReplayDigest:G0}],
    ["forgedG0",{generationBefore:0,previousReplayDigest:G0}],
  ];
  for(const [key,changes] of variants){
    const forged={...actual.cycle,outcomes:[{...row,...changes},
      ...actual.cycle.outcomes.slice(1)]};
    assert.throws(()=>actualC2B1(f,good,forged,originals[key]),{
      code:"moodle_source_evidence_invalid",
    },key);
  }
  for(const [key,changes] of [
    ["wrongInitialOwner",{initialOwnerGeneration:1}],
    ["wrongCompleted",{completedAtUnix:actual.cycle.startedAtUnix+3}],
  ]){
    assert.throws(()=>actualC2B1(f,good,{...actual.cycle,...changes},originals[key]),{
      code:"moodle_source_evidence_invalid",
    },key);
  }
  assert.equal(journal(f).budgetWindow.httpAttempts,f.prepaidTotal);
});
