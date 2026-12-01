import assert from "node:assert/strict";
import test from "node:test";
import { createOfflineTrustedMoodleTransport, consumeTrustedMoodleFixtureReceipt } from "../src/academic/scheduled-acquisition-moodle-trusted-transport.js";
import { createOfflineTrustedMoodleSession, runOfflineTrustedMoodleReadOnce } from "../src/academic/scheduled-acquisition-moodle-trusted-cycle.js";
import { disposeTrustedMoodleDisposableWorkspace } from "../src/academic/scheduled-acquisition-journal.js";

process.env.JARVIS_OPERATION_MODE="halt";
process.env.JARVIS_ALLOW_NETWORK="false";
const NOW=1800000000;
async function run(t,scenario="success",extra={}){
  const s=createOfflineTrustedMoodleSession();t.after(()=>disposeTrustedMoodleDisposableWorkspace(s));
  const result=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW,scenario,...extra});
  assert.equal(result.simulationOnly,true);
  assert.equal(result.trust,"simulation_only");
  assert.equal(result.oauthAttempts,0);
  return result;
}
test("live/fetch transport is never exportable or usable without a started disposable session",()=>{
  assert.throws(()=>createOfflineTrustedMoodleTransport({}),{code:"fixture_boundary_denied"});
  assert.throws(()=>consumeTrustedMoodleFixtureReceipt({},{session:{},runId:"fake",account:"emokymai.vu.lt"}),{code:"trusted_moodle_receipt_invalid"});
});
test("exact one guarded MoodleClient POST; fixture never has provider authority",async t=>{
  const r=await run(t);
  assert.equal(r.status,"completed");
  assert.equal(r.httpAttempts,1);
  assert.equal(r.terminal.outcomeProvenance,"trusted_moodle_verified");
});
for(const [scenario,attempt] of [
  ["wrong_site",1],["wrong_user",1],["redirect",1],
  ["http_401",1],["http_403",1],["http_429",1],["http_503",1],
  ["network_error",1],["malformed",1],
  ["kill_at_fetch",1],["deadline_expired",0],
])test(`provider fixture ${scenario}: no verified terminal and no retry`,async t=>{
  const r=await run(t,scenario);
  assert.equal(r.status,"recovery_required");
  assert.equal(r.httpAttempts,attempt);
  assert.notEqual(r.reason,"completed");
});
test("unknown scenario cannot manufacture a transport or call any provider",async t=>{
  const r=await run(t,"https://real-provider.example");
  assert.equal(r.status,"recovery_required");
  assert.equal(r.httpAttempts,0);
});
test("kill-switch prevents dispatch after admission and preserves prepaid reservation",async t=>{
  process.env.JARVIS_T4A1_FIXTURE_KILL="disabled";
  try{
    const r=await run(t);
    assert.equal(r.status,"recovery_required");
    assert.equal(r.httpAttempts,0);
  } finally{delete process.env.JARVIS_T4A1_FIXTURE_KILL;}
});
test("wrong runtime environment cannot be promoted to network authority",()=>{
  const before=process.env.JARVIS_ALLOW_NETWORK;
  process.env.JARVIS_ALLOW_NETWORK="true";
  try{assert.throws(()=>createOfflineTrustedMoodleSession(),{code:"fixture_environment_invalid"});}
  finally{process.env.JARVIS_ALLOW_NETWORK=before;}
});

test("closed factory rejects method, token, host, wsfunction and unpaired fetch injection", async t=>{
  const session=createOfflineTrustedMoodleSession();
  t.after(()=>disposeTrustedMoodleDisposableWorkspace(session));
  for(const injected of [{token:"unsafe"},{baseUrl:"https://external.example"},
    {wsfunction:"core_user_update_users"},{method:"GET"},{fetchImpl:()=>{throw Error("injected")}}]){
    await assert.rejects(async()=>runOfflineTrustedMoodleReadOnce({session,nowUnix:NOW,...injected}),
      {code:"fixture_input_invalid"});
    // `runOffline...` rejects unknown attributes at entry, before admission.
  }
});
test("transport factory has a closed export surface and exposes no raw fetch/client",async()=>{
  const m=await import("../src/academic/scheduled-acquisition-moodle-trusted-transport.js");
  assert.deepEqual(Object.keys(m).sort(),["consumeTrustedMoodleFixtureReceipt","createOfflineTrustedMoodleTransport"]);
  assert.equal(Object.hasOwn(m,"fetch"),false);
  assert.equal(Object.hasOwn(m,"MoodleClient"),false);
});
