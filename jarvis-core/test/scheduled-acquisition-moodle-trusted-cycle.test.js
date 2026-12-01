import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { createOfflineTrustedMoodleSession, runOfflineTrustedMoodleReadOnce, inspectOfflineTrustedMoodleJournal } from "../src/academic/scheduled-acquisition-moodle-trusted-cycle.js";
import { disposeTrustedMoodleDisposableWorkspace } from "../src/academic/scheduled-acquisition-journal.js";
import { verifyReplay } from "../src/replay.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";
import { inspectWorldStateAccess } from "../src/world-state-access-ownership.js";
import { openReadOnlyStore } from "../src/read-only-store.js";

process.env.JARVIS_OPERATION_MODE="halt";
process.env.JARVIS_ALLOW_NETWORK="false";
const NOW=1800000000;
const id={sourceType:"vu_moodle",sourceAccount:"emokymai.vu.lt",scope:"source_capabilities"};
function fixture(t){const s=createOfflineTrustedMoodleSession();t.after(()=>disposeTrustedMoodleDisposableWorkspace(s));return s;}
test("genuine ACQ-2A -> guarded MoodleClient -> ACQ-1 SQLite -> journal -> Academic Refresh v2",async t=>{
  const s=fixture(t), r=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW});
  assert.equal(r.status,"completed");
  assert.equal(r.httpAttempts,1);
  assert.equal(r.terminal.httpAttempts,1);
  assert.equal(r.terminal.oauthAttempts,0);
  assert.equal(r.readSide.kind,"academic_refresh");
  assert.equal(r.readSide.academicRefresh.outcome,"success");
  const j=inspectOfflineTrustedMoodleJournal(s);
  const run=j.runs.at(-1);
  assert.equal(run.state,"completed");
  assert.equal(run.uncertain,false);
  assert.deepEqual(run.unitIds,["moodle:capabilities"]);
  assert.equal(run.outcomeProvenance,"trusted_moodle_verified");
  assert.equal(run.reservedBudget.httpAttempts,1);
  assert.equal(run.reservedBudget.oauthAttempts,0);
  assert.equal(j.budgetWindow.httpAttempts,1);
  assert.equal(j.units["moodle:capabilities"].lastOutcome,"completed");
  const store=openReadOnlyStore(r.dbPath);
  try{
    const latest=store.getLatestRunForScope(id);
    assert.equal(latest.status,"verified");
    assert.equal(latest.id,r.terminal.sourceRunId);
    assert.equal(store.getProjectionScope(id).lastCompleteRunId,latest.id);
    assert.equal(store.getCheckpoint(id).lastCompleteRunId,latest.id);
    assert.equal(store.getStatus().scopeCommits,1);
  }finally{store.close();}
  assert.equal(verifyReplay(r.dbPath).matched,true);
  assert.equal(computeWorldStateDurableFingerprint(r.dbPath),run.finalStateBinding.durableFingerprint);
  const access=inspectWorldStateAccess(r.dbPath);
  assert.equal(access.owner,null);assert.equal(access.publication,null);
  assert.deepEqual(access.leases,[]);
});
test("fresh capabilities naturally yield zero-attempt no-op; no new journal debit",async t=>{
  const s=fixture(t);
  assert.equal((await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW})).status,"completed");
  const before=inspectOfflineTrustedMoodleJournal(s);
  const after=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW+2});
  assert.equal(after.status,"no_op");
  assert.equal(after.httpAttempts,0);
  const j=inspectOfflineTrustedMoodleJournal(s);
  assert.equal(j.budgetWindow.httpAttempts,before.budgetWindow.httpAttempts);
  assert.equal(j.runs.length,1);
  assert.equal(j.receipts.length,1);
});
for(const state of ["paused","revoked","expired","not_yet_active","budget_exhausted"])test(`${state} grant never constructs transport or reserves`,async t=>{
  const s=fixture(t);
  const r=await runOfflineTrustedMoodleReadOnce({session:s,grantState:state,nowUnix:NOW});
  assert.equal(r.status,"no_op");
  assert.equal(r.httpAttempts,0);
  assert.equal(inspectOfflineTrustedMoodleJournal(s).runs.length,0);
});
for(const crash of ["after_admission","after_start","after_dispatch","after_acq1","before_journal"])test(`crash at ${crash} remains charged and cannot redispatch`,async t=>{
  const s=fixture(t);
  const r=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW,stopAfter:crash});
  assert.equal(r.status,"recovery_required");
  const before=inspectOfflineTrustedMoodleJournal(s);
  assert.equal(before.budgetWindow.httpAttempts,1);
  assert.equal(before.runs.length,1);
  assert.ok(["reserved","started"].includes(before.runs[0].state));
  const repeat=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW+2});
  assert.equal(repeat.status,"recovery_required");
  assert.equal(repeat.httpAttempts,0);
  assert.equal(inspectOfflineTrustedMoodleJournal(s).budgetWindow.httpAttempts,1);
});
test("independent replay attestation blocks forged durable projection edits",async t=>{
  const s=fixture(t);
  const r=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW,beforeJournal:({dbPath})=>{
    const db=new DatabaseSync(dbPath);
    try{db.prepare(`UPDATE projection_scope SET status='stale' WHERE scope='source_capabilities'`).run();}
    finally{db.close();}
  }});
  assert.equal(r.status,"recovery_required");
  assert.notEqual(inspectOfflineTrustedMoodleJournal(s).runs[0].outcomeProvenance,"trusted_moodle_verified");
});
test("source scoped run failure cannot mint trusted journal completion",async t=>{
  const s=fixture(t),r=await runOfflineTrustedMoodleReadOnce({session:s,scenario:"http_503",nowUnix:NOW});
  assert.equal(r.status,"recovery_required");
  const run=inspectOfflineTrustedMoodleJournal(s).runs[0];
  assert.equal(run.state,"started");
  assert.equal(run.outcomeProvenance,null);
});

for (const tamper of ["missing", "foreign_run", "foreign_epoch", "changed_acquisition_time", "wrong_journal_hash", "malformed"]) {
  test(`pre-terminal ${tamper} single-flight lock refuses trusted journal completion`,async t=>{
    const s=fixture(t);
    const r=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW,beforeJournal:({journalPath})=>{
      const lockPath=`${journalPath}.scheduler-lock`;
      if(tamper==="missing"){fs.unlinkSync(lockPath);return;}
      if(tamper==="malformed"){fs.writeFileSync(lockPath,"{invalid");return;}
      const lock=JSON.parse(fs.readFileSync(lockPath,"utf8"));
      if(tamper==="foreign_run")lock.runId="foreign-run";
      else if(tamper==="foreign_epoch")lock.runtimeEpoch="foreign-epoch";
      else if(tamper==="changed_acquisition_time")lock.acquiredAtUnix+=1;
      else lock.journalPathHash="0".repeat(64);
      fs.writeFileSync(lockPath,JSON.stringify(lock));
    }});
    assert.equal(r.simulationOnly,true);
    assert.equal(r.status,"recovery_required");
    assert.equal(r.reason,tamper==="changed_acquisition_time"
      ?"trusted_moodle_single_flight_mismatch":"scheduler_single_flight_release_uncertain");
    assert.equal(r.httpAttempts,1);
    const j=inspectOfflineTrustedMoodleJournal(s);
    assert.equal(j.runs[0].state,"started");
    assert.equal(j.runs[0].outcomeProvenance,null);
    assert.equal(j.budgetWindow.httpAttempts,1);
    assert.equal(j.units["moodle:capabilities"].lastOutcome,null);
    const repeat=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW+2});
    assert.equal(repeat.status,"recovery_required");
    assert.equal(repeat.httpAttempts,0);
    assert.equal(inspectOfflineTrustedMoodleJournal(s).runs.length,1);
  });
}

for(const releaseFault of ["malformed", "missing"]) {
  test(`post-terminal ${releaseFault} lock-release failure returns lifecycle recovery without rewriting verified journal`,async t=>{
    const s=fixture(t);
    const r=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW,afterJournal:({journalPath})=>{
      const lockPath=`${journalPath}.scheduler-lock`;
      if(releaseFault==="missing")fs.unlinkSync(lockPath);
      else fs.writeFileSync(lockPath,"{invalid");
    }});
    assert.equal(r.simulationOnly,true);
    assert.equal(r.trust,"simulation_only");
    assert.equal(r.status,"recovery_required");
    assert.equal(r.reason,"scheduler_single_flight_release_uncertain");
    assert.equal(r.lifecycleRecoveryRequired,true);
    assert.equal(r.httpAttempts,1);
    const j=inspectOfflineTrustedMoodleJournal(s);
    assert.equal(j.runs.length,1);
    assert.equal(j.runs[0].state,"completed");
    assert.equal(j.runs[0].outcomeProvenance,"trusted_moodle_verified");
    assert.equal(j.runs[0].uncertain,false);
    assert.equal(j.units["moodle:capabilities"].lastOutcome,"completed");
    assert.equal(j.budgetWindow.httpAttempts,1);
    assert.equal(j.budgetWindow.attempts,1);
    const repeat=await runOfflineTrustedMoodleReadOnce({session:s,nowUnix:NOW+2});
    assert.equal(repeat.status,"recovery_required");
    assert.equal(repeat.httpAttempts,0);
    assert.equal(inspectOfflineTrustedMoodleJournal(s).runs.length,1);
    assert.equal(inspectOfflineTrustedMoodleJournal(s).budgetWindow.httpAttempts,1);
  });
}
