import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { sha256 } from "../src/canonical.js";
import { buildSupervisedAcademicAcquisitionPlan } from "../src/academic/supervised-acquisition-cycle.js";
import { MoodleClient } from "../../vu-moodle-connector/src/moodle-client.js";
import {
  createScheduledAcquisitionGrant, scheduledAcquisitionUnitDescriptor,
  SCHEDULED_ACQUISITION_POLICY_VERSION,
} from "../src/academic/scheduled-acquisition-grant.js";
import {
  initializeScheduledAcquisitionReconciliationJournal,reconcileScheduledAcquisitionTick,
} from "../src/academic/scheduled-acquisition-reconciliation.js";
import {
  readScheduledAcquisitionJournal,releaseScheduledAcquisitionSingleFlight,
  markScheduledAcquisitionRunStarted,
} from "../src/academic/scheduled-acquisition-journal.js";
import {
  createOfflineScheduledMoodlePrepaidBudget,SCHEDULED_MOODLE_PREPAID_BUDGET_VERSION,
} from "../src/academic/scheduled-acquisition-moodle-prepaid-attempt-budget.js";

process.env.JARVIS_OPERATION_MODE="halt";
process.env.JARVIS_ALLOW_NETWORK="false";
const NOW=1_800_000_000;
const ACCOUNT="emokymai.vu.lt";
const RUN="c2c-t2-offline-run";
const CAP="moodle:capabilities",COURSES="moodle:courses";
const SITE="core_webservice_get_site_info";
const ENROL="core_enrol_get_users_courses";
const BINDING={replayDigest:"a".repeat(64),durableFingerprint:"b".repeat(64)};
const reply=(body=JSON.stringify({userid:17,siteurl:"https://moodle.invalid"}))=>
  ({status:200,body,retryAfter:null});
const rate=(status=429)=>({status,body:"synthetic retry",retryAfter:0});
const fault=kind=>({throwCode:kind});

function fixture(t,{unitCaps={[CAP]:2,[COURSES]:3},selected=[CAP,COURSES],
  maxRolling=100}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-c2c-t2-"));

  const journalPath=path.join(dir,"journal.json");
  const descriptors=selected.map(scheduledAcquisitionUnitDescriptor);
  const unique=x=>[...new Set(x)];
  const grant=createScheduledAcquisitionGrant({
    installationId:"synthetic.install",databaseIdentity:"synthetic.database",
    accounts:{moodle:ACCOUNT,calendar:"synthetic.calendar",gmail:"synthetic.gmail"},
    admittedUnits:selected,
    allowedOperationIds:unique(descriptors.map(d=>d.operationId)),
    allowedQueryIds:unique(descriptors.map(d=>d.queryId)),
    allowedDependencyIds:unique(descriptors.flatMap(d=>d.dependencies)),
    codeIdentity:"synthetic.code",configIdentity:"synthetic.config",
    policyIdentity:SCHEDULED_ACQUISITION_POLICY_VERSION,refreshMode:"on_nonfresh",
    activeFromUnix:NOW-3600,expiresAtUnix:NOW+3600,
    paused:false,revoked:false,
    unitBudgets:Object.fromEntries(selected.map(u=>[u,{
      attemptLimit:10,httpAttemptLimit:unitCaps[u],
      oauthAttemptLimit:1,runtimeMsLimit:10000,
    }])),
    rollingBudget:{
      windowSeconds:86400,attemptLimit:100,httpAttemptLimit:maxRolling,
      oauthAttemptLimit:100,runtimeMsLimit:1000000,
    },
    journalPolicy:{maxBytes:1048576,maxRuns:128,maxNoopReceipts:32},
  });
  initializeScheduledAcquisitionReconciliationJournal({
    journalPath,grant,nowUnix:NOW-30,runtimeEpoch:"synthetic-epoch",
  });
  const sourceKeys=selected.map(u=>u==="moodle:capabilities"?"capabilities":"courses");
  const candidatePlan={
    version:"current-academic-acquisition-plan-v1",
    plan:structuredClone(buildSupervisedAcademicAcquisitionPlan({
      moodleRefreshSources:sourceKeys,
    })),
    initialReplayDigest:BINDING.replayDigest,
    initialDurableFingerprint:BINDING.durableFingerprint,
    evidence:{evaluatedAtUnix:NOW,providerContentUsedAsAuthority:false},
  };
  const reconciliation=reconcileScheduledAcquisitionTick({
    journalPath,candidatePlan,grant,schedulerRunId:RUN,
    runtimeIdentity:"synthetic.runtime",runtimeEpoch:"synthetic-epoch",
    installationId:grant.installationId,databaseIdentity:grant.databaseIdentity,
    accounts:grant.accounts,codeIdentity:grant.codeIdentity,
    configIdentity:grant.configIdentity,policyIdentity:grant.policyIdentity,
    initialStateBinding:{...BINDING},
    worldStateSafety:{
      version:"scheduled-acquisition-world-state-safety-v1",
      integrityOk:true,replayMatched:true,
      replayDigest:BINDING.replayDigest,durableFingerprint:BINDING.durableFingerprint,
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
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  });
  assert.equal(reconciliation.status,"admitted");
  const journal=readScheduledAcquisitionJournal({
    journalPath,maxBytes:grant.journalPolicy.maxBytes,
  });
  const expectedJournalDigest=sha256(journal);
  return {journalPath,grant,reconciliation,journal,expectedJournalDigest,
    observed:{status:"active",kill:"enabled",world:"safe",epoch:"synthetic-epoch"},
  };
}
function make(f,extra={}) {
  return createOfflineScheduledMoodlePrepaidBudget({
    simulationOnly:true,journalPath:f.journalPath,
    expectedJournalDigest:f.expectedJournalDigest,
    grant:f.grant,reconciliation:f.reconciliation,nowUnix:NOW,...extra,
  });
}
function source(f,unit,{offlineReplies=[reply(),reply(),reply(),reply()],
  sleep=async()=>{}}={}) {
  const op=scheduledAcquisitionUnitDescriptor(unit).operationId;
  let monotonic=10000;
  const observed=f.observed;
  const observations={
    currentGrant:async()=>({
      grantRef:f.grant.grantRef,installationId:f.grant.installationId,
      sourceAccount:ACCOUNT,runId:RUN,
      planDigest:f.reconciliation.effectivePlanDigest,
      runtimeEpoch:"synthetic-epoch",status:observed.status,
      expiresAtUnix:NOW+60,
      totalHttpLimit:f.grant.unitBudgets[unit].httpAttemptLimit,
      unitHttpLimit:f.grant.unitBudgets[unit].httpAttemptLimit,
    }),
    currentKillSwitch:async()=>({
      state:observed.kill,installationId:f.grant.installationId,
      sourceAccount:ACCOUNT,operationId:op,
    }),
    currentWorldState:async()=>({
      state:observed.world,installationId:f.grant.installationId,
      sourceAccount:ACCOUNT,runId:RUN,
      planDigest:f.reconciliation.effectivePlanDigest,
      worldStateDigest:BINDING.durableFingerprint,
    }),
    readClock:()=>({utcUnix:NOW,monotonicMs:++monotonic,
      runtimeEpoch:observed.epoch}),
  };
  return {spec:{unitId:unit,observations,offlineReplies},sleep};
}
function client(transport,sleep=async()=>{},extra={}) {
  return new MoodleClient({
    baseUrl:"https://moodle.invalid",token:"dummy-only-no-provider-secret",
    fetchImpl:transport.fetchImpl,beforeHttpAttempt:transport.beforeHttpAttempt,
    requestOperationId:transport.operationId,cacheTtlMs:0,maxRetries:2,
    retryBaseDelayMs:1,sleepImpl:sleep,...extra,
  });
}
function state(f) {
  return readScheduledAcquisitionJournal({
    journalPath:f.journalPath,maxBytes:f.grant.journalPolicy.maxBytes,
  });
}
function descriptor(unit,fn=SITE,op=scheduledAcquisitionUnitDescriptor(unit).operationId) {
  return Object.freeze({
    kind:"api",functionName:fn,attemptIndex:0,method:"POST",operationId:op,
  });
}
function denied(p) {
  return assert.rejects(p,e=>e.code==="request_guard_denied" &&
    e.message==="Moodle HTTP attempt refused");
}

test("C2C-T2 real v3 reservation funds 2 independent paired MoodleClient units, never provider evidence",async(t)=>{
  const f=fixture(t),originalFetch=globalThis.fetch;
  let touched=0;
  globalThis.fetch=()=>{touched++;throw Error("LIVE FETCH FORBIDDEN");};
  try {
    const arb=make(f);
    assert.equal(arb.version,SCHEDULED_MOODLE_PREPAID_BUDGET_VERSION);
    assert.equal(state(f).runs[0].state,"reserved");
    assert.equal(state(f).runs[0].reservedBudget.httpAttempts,5);
    assert.equal(state(f).budgetWindow.httpAttempts,5);
    const a=source(f,CAP,{offlineReplies:[reply()]});
    const b=source(f,COURSES,{offlineReplies:[reply(),reply("[]")]});
    const trA=arb.createUnitTransport(a.spec);
    const trB=arb.createUnitTransport(b.spec);
    assert.equal(Object.getOwnPropertyDescriptor(trA.beforeHttpAttempt,"offlineFetch").writable,false);
    assert.equal(Object.getOwnPropertyDescriptor(trA.beforeHttpAttempt,"offlineFetch").configurable,false);
    assert.equal(Object.isFrozen(trA.beforeHttpAttempt),true);
    const x=client(trA),y=client(trB);
    assert.equal((await x.getSiteInfo()).userid,17);
    assert.deepEqual(await y.listCourses(),[]);
    assert.equal(touched,0);
    const s=arb.snapshot();
    assert.equal(s.trust,"simulation_only");
    assert.equal(s.authoritative,false);
    assert.equal(s.attemptedHttp,3);
    assert.deepEqual(s.unitAttempts,{[CAP]:1,[COURSES]:2});
    assert.equal(s.journalReservationHttp,5);
    assert.equal(s.sourceHttpAttempts,null);
    assert.equal(s.sourceOauthAttempts,null);
    assert.equal(s.providerContact,"unknown");
    assert.equal(s.durablePerRequestAccounting,false);
    assert.equal(s.crossProcessExclusivity,false);
    assert.equal(state(f).budgetWindow.httpAttempts,5,"journal prepaid maximum stays charged");
    assert.equal(sha256(state(f)),f.expectedJournalDigest,
      "arbiter must never write durable v3 journal");
    assert.equal(JSON.stringify(s).includes("dummy-only"),false);
    assert.throws(()=>{trA.beforeHttpAttempt.offlineFetch=()=>{};},TypeError);
    assert.throws(()=>new MoodleClient({
      baseUrl:"https://moodle.invalid",token:"dummy-only-no-provider-secret",
      fetchImpl:globalThis.fetch,beforeHttpAttempt:trA.beforeHttpAttempt,
      requestOperationId:trA.operationId,
    }),{code:"configuration_error"});
  } finally {globalThis.fetch=originalFetch;}
});

test("C2C-T2 concurrent in-process cross-unit admissions cannot overspend smaller shared cap",async(t)=>{
  const f=fixture(t);
  const arb=make(f,{sharedHttpCap:1});
  const a=source(f,CAP,{offlineReplies:[reply()]});
  const b=source(f,COURSES,{offlineReplies:[reply()]});
  const ca=client(arb.createUnitTransport(a.spec));
  const cb=client(arb.createUnitTransport(b.spec));
  const results=await Promise.allSettled([ca.getSiteInfo(),cb.getSiteInfo()]);
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
  assert.equal(results.filter(x=>x.status==="rejected").length,1);
  assert.equal(results.find(x=>x.status==="rejected").reason.code,"request_guard_denied");
  assert.equal(arb.snapshot().attemptedHttp,1);
  assert.equal(arb.snapshot().remainingHttp,0);
  assert.equal(state(f).budgetWindow.httpAttempts,5,
    "lower local cap is not a refund of durable prepaid maximum");
});

test("C2C-T2 retries, 429, network and timeout debit shared cap before EACH simulated dispatch",async(t)=>{
  for(const first of [rate(429),rate(500),rate(503),fault("timeout"),fault("network")]){
    await t.test(JSON.stringify(first),async(t)=>{
      const f=fixture(t),arb=make(f,{sharedHttpCap:2});
      const s=source(f,CAP,{offlineReplies:[first,reply()]});
      const transport=arb.createUnitTransport(s.spec);
      assert.equal((await client(transport,s.sleep).getSiteInfo()).userid,17);
      assert.equal(arb.snapshot().attemptedHttp,2);
      assert.equal(transport.snapshot().attemptedHttp,2);
      assert.equal(transport.snapshot().simulatedResponses,2);
      assert.equal(state(f).budgetWindow.httpAttempts,5);
      const second=arb.createUnitTransport(source(f,COURSES,{offlineReplies:[reply()]}).spec);
      await denied(()=>client(second).getSiteInfo());
      assert.equal(second.snapshot().simulatedResponses,0);
      assert.equal(arb.snapshot().attemptedHttp,2);
    });
  }
});

test("C2C-T2 per-unit exhaustion applies independently of remaining shared budget",async(t)=>{
  const f=fixture(t,{unitCaps:{[CAP]:1,[COURSES]:3}});
  const arb=make(f);
  const a=arb.createUnitTransport(source(f,CAP,{offlineReplies:[reply(),reply()]}).spec);
  const b=arb.createUnitTransport(source(f,COURSES,{offlineReplies:[reply(),reply(),reply()]}).spec);
  assert.equal((await client(a,async()=>{},{maxRetries:0}).getSiteInfo()).userid,17);
  await denied(()=>client(a).getSiteInfo());
  assert.equal(arb.snapshot().unitAttempts[CAP],1);
  assert.equal(arb.snapshot().attemptedHttp,1);
  assert.equal(a.snapshot().simulatedResponses,1);
  assert.equal((await client(b).getSiteInfo()).userid,17);
  assert.equal(arb.snapshot().attemptedHttp,2);
  assert.equal(arb.snapshot().remainingHttp,2);
});

test("C2C-T2 revocation/kill/clock/World State refusal retains conservative shared debit",async(t)=>{
  for(const [label,mutation] of [
    ["revoked",f=>f.observed.status="revoked"],
    ["paused",f=>f.observed.status="paused"],
    ["kill",f=>f.observed.kill="disabled"],
    ["clock",f=>f.observed.epoch="restarted"],
    ["world",f=>f.observed.world="unsafe"],
  ]) {
    await t.test(label,async(t)=>{
      const f=fixture(t),arb=make(f,{sharedHttpCap:2});
      const s=source(f,CAP,{
        offlineReplies:[rate(429),reply()],
        sleep:async()=>{mutation(f);},
      });
      const tr=arb.createUnitTransport(s.spec);
      await denied(()=>client(tr,s.sleep).getSiteInfo());
      assert.equal(arb.snapshot().attemptedHttp,2,
        "second denied C2A attempt must still consume conservative prepaid charge");
      assert.equal(tr.snapshot().attemptedHttp,1);
      assert.equal(tr.snapshot().simulatedResponses,1);
      assert.equal(state(f).budgetWindow.httpAttempts,5);
      assert.equal(arb.snapshot().remainingHttp,0);
    });
  }
});

test("C2C-T2 rejects wrong operation, forbidden scope, unauthorized unit and unpaired fetch",async(t)=>{
  const f=fixture(t),arb=make(f);
  const tr=arb.createUnitTransport(source(f,CAP,{offlineReplies:[reply()]}).spec);
  await assert.rejects(()=>tr.beforeHttpAttempt(descriptor(CAP,SITE,"moodle.courses.read")),
    {code:"prepaid_unit_invalid"});
  await assert.rejects(()=>tr.beforeHttpAttempt(descriptor(CAP,"mod_assign_save_submission")),
    {code:"prepaid_unit_invalid"});
  assert.equal(arb.snapshot().attemptedHttp,0);
  assert.throws(()=>arb.createUnitTransport(source(f,CAP).spec),{
    code:"prepaid_unit_invalid",
  });
  assert.throws(()=>arb.createUnitTransport({
    ...source(f,COURSES).spec,unitId:"gmail:health_receipts",
  }),{code:"prepaid_unit_invalid"});
  await denied(()=>client(tr).call("core_enrol_get_users_courses",{userid:17}));
  assert.equal(arb.snapshot().attemptedHttp,0);
  assert.equal(tr.snapshot().simulatedResponses,0);
  assert.throws(()=>new MoodleClient({
    baseUrl:"https://moodle.invalid",token:"dummy-only-no-provider-secret",
    beforeHttpAttempt:tr.beforeHttpAttempt,
    fetchImpl:()=>{throw new Error("LIVE SENTINEL");},
    requestOperationId:tr.operationId,
  }),{code:"configuration_error"});
});

test("C2C-T2 duplicate in-process arbiter cannot reuse branded capability as independent ledger",t=>{
  const f=fixture(t);
  const arb=make(f);
  assert.equal(arb.snapshot().attemptedHttp,0);
  assert.throws(()=>make(f),{code:"prepaid_binding_invalid"});
  const forged={...f.reconciliation};
  assert.throws(()=>make(f,{reconciliation:forged}),{code:"prepaid_binding_invalid"});
  const fakeCap={...f.reconciliation.invocationCapability};
  assert.throws(()=>make(f,{reconciliation:Object.freeze({
    ...f.reconciliation,invocationCapability:fakeCap,
  })}),{code:"prepaid_binding_invalid"});
});

test("C2C-T2 journal edits, grant identity and reservation mismatches fail closed",async(t)=>{
  await t.test("digest mutation BEFORE construction",t=>{
    const f=fixture(t);
    const raw=JSON.parse(fs.readFileSync(f.journalPath,"utf8"));
    raw.updatedAtUnix+=1;
    fs.writeFileSync(f.journalPath,JSON.stringify(raw));
    assert.throws(()=>make(f),{code:"prepaid_binding_invalid"});
  });
  await t.test("reserved amount mismatch even with updated digest",t=>{
    const f=fixture(t);
    const raw=JSON.parse(fs.readFileSync(f.journalPath,"utf8"));
    raw.runs[0].reservedBudget.httpAttempts+=1;
    fs.writeFileSync(f.journalPath,JSON.stringify(raw));
    assert.throws(()=>make(f,{expectedJournalDigest:sha256(state(f))}),{
      code:"prepaid_binding_invalid",
    });
  });
  await t.test("other current grant",t=>{
    const f=fixture(t);
    assert.throws(()=>make(f,{grant:{...f.grant,revoked:true}}),{
      code:"prepaid_binding_invalid",
    });
  });
  await t.test("cross-run/journal digest",t=>{
    const a=fixture(t),b=fixture(t);
    assert.throws(()=>make(a,{journalPath:b.journalPath}),{
      code:"prepaid_binding_invalid",
    });
  });
  await t.test("single replay mismatch",t=>{
    const f=fixture(t);
    const c=f.reconciliation.invocationCapability;
    assert.throws(()=>make(f,{reconciliation:Object.freeze({
      ...f.reconciliation,
      candidatePlanDigest:"f".repeat(64),
      invocationCapability:c,
    })}),{code:"prepaid_binding_invalid"});
  });
});

test("C2C-T2 journal mutation AFTER first debit refuses next attempt without refund",async(t)=>{
  const f=fixture(t),arb=make(f);
  const a=arb.createUnitTransport(source(f,CAP,{offlineReplies:[reply()]}).spec);
  const b=arb.createUnitTransport(source(f,COURSES,{offlineReplies:[reply()]}).spec);
  await client(a).getSiteInfo();
  assert.equal(arb.snapshot().attemptedHttp,1);
  const raw=JSON.parse(fs.readFileSync(f.journalPath,"utf8"));
  raw.updatedAtUnix+=1;
  fs.writeFileSync(f.journalPath,JSON.stringify(raw));
  await denied(()=>client(b).getSiteInfo());
  assert.equal(arb.snapshot().attemptedHttp,1);
  assert.equal(b.snapshot().simulatedResponses,0);
});

test("C2C-T2 stale or stolen single-flight lock blocks additional prepaid attempt",async(t)=>{
  const f=fixture(t),arb=make(f);
  const a=arb.createUnitTransport(source(f,CAP,{offlineReplies:[reply()]}).spec);
  const b=arb.createUnitTransport(source(f,COURSES,{offlineReplies:[reply()]}).spec);
  await client(a).getSiteInfo();
  assert.equal(arb.snapshot().attemptedHttp,1);
  const lockPath=f.reconciliation.singleFlightLease.lockPath;
  const original=fs.readFileSync(lockPath,"utf8");
  try {
    const forged=JSON.parse(original);
    forged.runtimeEpoch="stolen-epoch";
    fs.writeFileSync(lockPath,JSON.stringify(forged));
    await denied(()=>client(b).getSiteInfo());
    assert.equal(arb.snapshot().attemptedHttp,1);
    assert.equal(b.snapshot().attemptedHttp,0);
    assert.equal(b.snapshot().simulatedResponses,0);
    assert.equal(state(f).runs[0].reservedBudget.httpAttempts,5);
  } finally { fs.writeFileSync(lockPath,original); }
});

test("C2C-T2 simulated interruption cannot refund durable prepaid reservation",async(t)=>{
  const f=fixture(t),arb=make(f);
  const tr=arb.createUnitTransport(source(f,CAP,{
    offlineReplies:[fault("timeout")],
    sleep:async()=>{},
  }).spec);
  await assert.rejects(()=>client(tr,async()=>{},{maxRetries:0}).getSiteInfo());
  assert.equal(arb.snapshot().attemptedHttp,1);
  assert.equal(state(f).runs[0].reservedBudget.httpAttempts,5);
  assert.equal(state(f).budgetWindow.httpAttempts,5);
  assert.equal(state(f).runs[0].state,"reserved");
  assert.throws(()=>make(f),{code:"prepaid_binding_invalid"});
  assert.equal(sha256(state(f)),f.expectedJournalDigest);
});

test("C2C-T2 no new durable authority after v3 started transition; conservatively fail closed",async(t)=>{
  const f=fixture(t),arb=make(f);
  markScheduledAcquisitionRunStarted({
    journalPath:f.journalPath,grant:f.grant,runId:RUN,
    runtimeEpoch:"synthetic-epoch",nowUnix:NOW+1,
  });
  const tr=arb.createUnitTransport(source(f,CAP,{offlineReplies:[reply()]}).spec);
  await denied(()=>client(tr).getSiteInfo());
  assert.equal(arb.snapshot().attemptedHttp,0);
  assert.equal(state(f).runs[0].reservedBudget.httpAttempts,5);
  assert.equal(state(f).runs[0].state,"started");
});
