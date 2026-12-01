import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient } from "../../vu-moodle-connector/src/moodle-client.js";
import {
  SCHEDULED_MOODLE_GATE_VERSION as VERSION,
  ScheduledMoodleRequestGateError,
  createScheduledAcquisitionMoodleRequestGate as create,
} from "../src/academic/scheduled-acquisition-moodle-request-gate.js";

const DIGEST = "a".repeat(64);
const WORLD = "b".repeat(64);
const approval = (overrides={}) => Object.freeze({
  version: VERSION, operationId: "academic-moodle-only",
  grantRef: "grant-1",
  installationId: "local-installation", sourceAccount: "emokymai.vu.lt",
  runId: "offline-run-1", planDigest: DIGEST, worldStateDigest: WORLD,
  runtimeEpoch: "epoch-1", unitId: "moodle:capabilities",
  allowedFunctions: Object.freeze([
    "core_webservice_get_site_info", "core_enrol_get_users_courses",
    "mod_assign_get_assignments", "mod_assign_get_submission_status",
    "download_file",
  ]),
  totalHttpLimit: 9, unitHttpLimit: 9, deadlineUnix: 1_800_000_060,
  startedMonotonicMs: 1000, runtimeLimitMs: 50_000, ...overrides,
});
const success = (body='{"userid":17}') => ({status:200,body,retryAfter:null});
const failure = (status,after=null) => ({status,body:"offline failure",retryAfter:after});
const offline = (overrides={}) => {
  let tick = 0;
  const a = overrides.approved ?? approval();
  let grant = {
    grantRef:a.grantRef,installationId:a.installationId,sourceAccount:a.sourceAccount,
    runId:a.runId,planDigest:a.planDigest,runtimeEpoch:a.runtimeEpoch,
    status:"active",expiresAtUnix:1_800_000_055,
    totalHttpLimit:9,unitHttpLimit:9,
  };
  let kill = {state:"enabled",installationId:a.installationId,
    sourceAccount:a.sourceAccount,operationId:a.operationId};
  let world = {state:"safe",installationId:a.installationId,
    sourceAccount:a.sourceAccount,runId:a.runId,
    planDigest:a.planDigest,worldStateDigest:a.worldStateDigest};
  let clock = {utcUnix:1_800_000_000,monotonicMs:1001,runtimeEpoch:"epoch-1"};
  const log = [];
  const gate = create({
    approved:a,
    currentGrant:async()=>{log.push("grant");return grant;},
    currentKillSwitch:async()=>{log.push("kill");return kill;},
    currentWorldState:async()=>{log.push("world");return world;},
    readClock:()=>{
      log.push("clock");
      const observed=clock;
      // Model independent calls while retaining explicit override cases
      // for equality/reversal/discontinuity adversaries.
      clock={...clock,monotonicMs:clock.monotonicMs+1};
      return observed;
    },
    offlineReplies:overrides.replies??[success(),success(),success(),success(),success(),success(),success(),success(),success()],
  });
  const client = new MoodleClient({
    baseUrl:"https://moodle.test",token:"offline-only-dummy-token",
    beforeHttpAttempt:gate.beforeHttpAttempt,fetchImpl:gate.fetchImpl,
    requestOperationId:a.operationId,
    cacheTtlMs:overrides.cacheTtlMs??0,maxRetries:overrides.maxRetries??2,
    sleepImpl:async ms=>{log.push("sleep:"+ms);tick += ms; clock={...clock,monotonicMs:clock.monotonicMs+Math.max(1,ms)};},
  });
  return {gate,client,log,setGrant:f=>grant={...grant,...f},setKill:f=>kill={...kill,...f},
    setWorld:f=>world={...world,...f},setClock:f=>clock={...clock,...f},
    getClock:()=>clock,tick:()=>tick};
};
const denied = (err,code="request_guard_denied")=>{
  assert.equal(err.code,code);
  assert.ok(["Moodle HTTP attempt refused",
    "Moodle retry exceeds guarded deadline"].includes(err.message));
  assert.ok(!JSON.stringify({message:err.message,code:err.code}).includes("offline-only-dummy-token"));
  return true;
};
const descriptor = (fn="core_webservice_get_site_info",index=0)=>Object.freeze({
  kind:"api",functionName:fn,attemptIndex:index,method:"POST",
  operationId:"academic-moodle-only",
});
test("C2A explicit frozen closed configuration and callbacks are mandatory",()=>{
  const a=approval();
  assert.ok(Object.isFrozen(a));
  for(const value of [
    {...a},approval({allowedFunctions:["mod_assign_save_submission"]}),
    approval({allowedFunctions:Object.freeze(["mod_assign_save_submission"])}),
    approval({allowedFunctions:Object.freeze(["core_webservice_get_site_info","core_webservice_get_site_info"])}),
    approval({unitHttpLimit:1000}),approval({totalHttpLimit:0}),
    approval({runtimeLimitMs:NaN}),approval({deadlineUnix:-1}),
    approval({unexpected:true}),
  ])assert.throws(()=>create({
    approved:value,currentGrant:()=>({}),currentKillSwitch:()=>({}),
    currentWorldState:()=>({}),readClock:()=>({}),offlineReplies:[success()],
  }),{code:"invalid_configuration"});
  assert.throws(()=>create({
    approved:a,currentGrant:null,currentKillSwitch:()=>({}),
    currentWorldState:()=>({}),readClock:()=>({}),offlineReplies:[success()],
  }),{code:"invalid_configuration"});
});
test("C2A every simulated request passes 4 independent observations and debit first",async()=>{
  const f=offline({replies:[success(),success('{"courses":[]}')]});
  const item=await f.client.listCourses();
  assert.deepEqual(item,{courses:[]});
  assert.equal(f.gate.snapshot().attemptedHttp,2);
  assert.equal(f.gate.snapshot().simulatedResponses,2);
  assert.deepEqual(f.log,["grant","kill","world","clock","grant","kill","world","clock"]);
  const snap=f.gate.snapshot(); assert.equal(snap.authoritative,false);
  assert.equal(snap.trust,"simulation_only");
  assert.ok(Object.isFrozen(snap));
  assert.throws(()=>{snap.attemptedHttp=0;},TypeError);
});
test("C2A guarded cache hit makes no new admission or provider-fresh proof",async()=>{
  const f=offline({replies:[success()],cacheTtlMs:30000});
  const first=await f.client.getSiteInfo(),n=f.gate.snapshot().attemptedHttp;
  const second=await f.client.getSiteInfo();
  assert.deepEqual(first,second);
  assert.equal(n,1);assert.equal(f.gate.snapshot().attemptedHttp,1);
  assert.equal(f.gate.snapshot().authoritative,false);
});
test("C2A retry after 503 and 429 has separately charged fresh observations",async()=>{
  for(const status of [429,503,500,502,504]){
    const f=offline({replies:[failure(status,1),success()]});
    assert.deepEqual(await f.client.getSiteInfo(),{userid:17});
    assert.equal(f.gate.snapshot().attemptedHttp,2);
    assert.equal(f.gate.snapshot().simulatedResponses,2);
    assert.equal(f.log.filter(x=>x==="grant").length,2);
    assert.equal(f.tick(),1000);
  }
});
test("C2A thrown network/timeout before retry consumes full attempt and rechecks grant",async()=>{
  for(const kind of ["timeout","network"]){
    const f=offline({replies:[{throwCode:kind},success()]});
    assert.deepEqual(await f.client.getSiteInfo(),{userid:17});
    assert.equal(f.gate.snapshot().attemptedHttp,2);
    assert.equal(f.gate.snapshot().simulatedResponses,2);
  }
});
test("C2A revocation or pause between 429 retries prevents second fetch without refund",async()=>{
  for(const status of ["revoked","paused"]){
    const f=offline({replies:[failure(429,1),success()]});
    f.client.sleep=async()=>{f.setGrant({status});f.setClock({
      monotonicMs:f.getClock().monotonicMs+1000,
      utcUnix:1_800_000_001,
    });};
    await assert.rejects(()=>f.client.getSiteInfo(),err=>denied(err));
    assert.equal(f.gate.snapshot().attemptedHttp,1);
    assert.equal(f.gate.snapshot().simulatedResponses,1);
    assert.equal(f.gate.snapshot().lastRefusal,"grant_inactive");
  }
});
test("C2A limit equality prevents the next request, including a hidden 5xx retry",async()=>{
  const a=approval({totalHttpLimit:1,unitHttpLimit:1});
  const f=offline({approved:a,replies:[failure(503,0),success()]});
  await assert.rejects(()=>f.client.getSiteInfo(),err=>denied(err));
  assert.equal(f.gate.snapshot().attemptedHttp,1);
  assert.equal(f.gate.snapshot().simulatedResponses,1);
  assert.equal(f.gate.snapshot().lastRefusal,"budget_exhausted");
});
test("C2A retry defer cannot sleep past guarded deadline",async()=>{
  const f=offline({approved:approval({runtimeLimitMs:500}),replies:[failure(429,5),success()]});
  await assert.rejects(()=>f.client.getSiteInfo(),err=>denied(err));
  assert.equal(f.tick(),0);
  assert.equal(f.gate.snapshot().attemptedHttp,1);
});
test("C2A downloads use guard before token-bearing fetch and reject external URLs",async()=>{
  const f=offline({replies:[success("offline file")],maxRetries:4});
  const file=await f.client.downloadFile("https://moodle.test/webservice/pluginfile.php/1/notes.txt");
  assert.equal(new TextDecoder().decode(file.bytes),"offline file");
  assert.equal(f.gate.snapshot().attemptedHttp,1);
  await assert.rejects(()=>f.client.downloadFile("https://outside.test/pluginfile.php/file"),
    e=>e.code==="blocked_file_url");
  assert.equal(f.gate.snapshot().attemptedHttp,1);
});
test("C2A direct assignment, course and submission helpers have independent per-call guards",async()=>{
  const f=offline({replies:[
    success('{"assignments":[]}'),
    success('{"status":"submitted"}'),
  ]});
  const assignments=await f.client.listAssignments([7,8]);
  const status=await f.client.getAssignmentStatus(42);
  assert.deepEqual(assignments,{assignments:[]});
  assert.deepEqual(status,{status:"submitted"});
  assert.equal(f.gate.snapshot().attemptedHttp,2);
  assert.equal(f.log.filter(x=>x==="grant").length,2);
});

test("C2A paired guarded client rejects post-construction fetch/hook/operation reassignment",async()=>{
  const f=offline({replies:[success()]});
  for(const [property,replacement] of [
    ["fetch",globalThis.fetch],
    ["beforeHttpAttempt",async()=>({allowed:true,maxDeferMs:99_999})],
    ["requestOperationId","foreign-operation"],
  ]){
    assert.throws(()=>{f.client[property]=replacement;},TypeError);
  }
  assert.equal(f.client.fetch,f.gate.fetchImpl);
  assert.equal(f.client.beforeHttpAttempt,f.gate.beforeHttpAttempt);
  assert.equal((await f.client.getSiteInfo()).userid,17);
  assert.equal(f.gate.snapshot().attemptedHttp,1);
});

test("C2A permitted API cannot widen Moodle's read-only function allowlist",async()=>{
  const f=offline();
  await assert.rejects(()=>f.client.call("mod_assign_save_submission"),
    e=>e.code==="read_only_violation");
  assert.equal(f.gate.snapshot().attemptedHttp,0);
  await assert.rejects(()=>f.gate.beforeHttpAttempt(descriptor("mod_assign_save_submission")),
    {code:"unsafe_function"});
  assert.equal(f.gate.snapshot().attemptedHttp,0);
});
test("C2A source/plan/install/run/epoch mismatch, missing World State and kill switch reject",async()=>{
  for(const [dimension,mutate,code] of [
    ["installation",f=>f.setGrant({installationId:"foreign"}),"identity_mismatch"],
    ["source",f=>f.setGrant({sourceAccount:"foreign"}),"identity_mismatch"],
    ["run",f=>f.setGrant({runId:"foreign"}),"identity_mismatch"],
    ["plan",f=>f.setWorld({planDigest:"f".repeat(64)}),"world_state_unsafe"],
    ["world",f=>f.setWorld({worldStateDigest:"f".repeat(64)}),"world_state_unsafe"],
    ["unknown",f=>f.setWorld({state:"unknown"}),"world_state_unsafe"],
    ["kill",f=>f.setKill({state:"disabled"}),"kill_switch_off"],
    ["epoch",f=>f.setClock({runtimeEpoch:"reboot-2"}),"clock_uncertain"],
    ["expired",f=>f.setGrant({expiresAtUnix:1_800_000_000}),"deadline_expired"],
    ["deadline",f=>f.setClock({utcUnix:1_800_000_060}),"deadline_expired"],
    ["monotonic",f=>f.setClock({monotonicMs:1000+50000}),"deadline_expired"],
    ["negative",f=>f.setClock({monotonicMs:-1}),"clock_uncertain"],
    ["infinite",f=>f.setClock({monotonicMs:Infinity}),"clock_uncertain"],
  ]){
    const f=offline({replies:[success()]});mutate(f);
    await assert.rejects(()=>f.client.getSiteInfo(),err=>denied(err));
    assert.equal(f.gate.snapshot().lastRefusal,code,dimension);
    assert.equal(f.gate.snapshot().attemptedHttp,0,dimension);
  }
});
test("C2A frozen and backward monotonic/UTC jump between independent attempts fail closed",async()=>{
  for(const next of [
    {monotonicMs:1001}, {monotonicMs:999},
    {monotonicMs:2001,utcUnix:1_800_003_600},
    {monotonicMs:2001,utcUnix:1_799_996_400},
  ]){
    const f=offline({replies:[success(),success()]});
    await f.client.getSiteInfo();
    f.setClock(next);
    await assert.rejects(()=>f.client.getSiteInfo(),err=>denied(err));
    assert.equal(f.gate.snapshot().attemptedHttp,1);
    assert.equal(f.gate.snapshot().simulatedResponses,1);
    assert.equal(f.gate.snapshot().lastRefusal,"clock_uncertain");
  }
});
test("C2A missing callbacks and thrown secrets stay sanitized and do not retry",async()=>{
  const a=approval();
  const gate=create({
    approved:a, currentGrant:()=>{throw new Error("Bearer offline-only-dummy-token");},
    currentKillSwitch:()=>({}),currentWorldState:()=>({}),readClock:()=>({}),
    offlineReplies:[success(),success()],
  });
  const c=new MoodleClient({baseUrl:"https://moodle.test",
    token:"offline-only-dummy-token",fetchImpl:gate.fetchImpl,
    beforeHttpAttempt:gate.beforeHttpAttempt,maxRetries:4,
    requestOperationId:a.operationId});
  await assert.rejects(()=>c.getSiteInfo(),err=>denied(err));
  assert.equal(gate.snapshot().attemptedHttp,0);
  assert.equal(gate.snapshot().simulatedResponses,0);
  assert.equal(gate.snapshot().lastRefusal,"grant_unavailable");
});
test("C2A simulated fetch never sends an unapproved request and cannot be rebound to live fetch",async()=>{
  const f=offline();
  await assert.rejects(()=>f.gate.fetchImpl("https://moodle.test/pluginfile.php/1/file"),{
    code:"offline_transport_unpaired",
  });
  assert.throws(()=>new MoodleClient({
    baseUrl:"https://moodle.test",token:"offline-only-dummy-token",
    fetchImpl:globalThis.fetch,beforeHttpAttempt:f.gate.beforeHttpAttempt,
  }),{code:"configuration_error"});
  const s=f.gate.snapshot();
  assert.equal(s.trust,"simulation_only");
  assert.equal(s.authoritative,false);
});
