import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ACQ2B_SYNTHETIC_TASK_NAME,
  ACQ2B_ENTRYPOINT_RELATIVE,
  ACQ2B_DAILY_START_BOUNDARY,
  ACQ2B_DAILY_REPETITION_DURATION,
  createScheduledAcquisitionWindowsTaskDefinition,
  verifyScheduledAcquisitionWindowsTaskDefinition,
  assertAcq2bOfflineBoundary,
} from "../src/academic/scheduled-acquisition-windows-task.js";
import { runAcq2bSyntheticWorker, ACQ2B_STANDALONE_RECEIPT_LIMIT } from "../src/cli/scheduled-acquisition-windows-worker.js";

// CI-R1: the two hosted Task Scheduler lifecycle proofs below register a real
// task on the hosted Windows runner and are timing-sensitive (launch latency
// against the task's own 5-minute UTC grid). The public workflows leave the
// opt-in JARVIS_CI_WINDOWS_LIFECYCLE flag unset. The RUNNER_ENVIRONMENT guards
// inside these tests keep an authorized lifecycle run on a disposable hosted runner.
function hostedLifecycleSkip() {
  if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true") return true;
  if (process.env.JARVIS_CI_WINDOWS_LIFECYCLE !== "1") {
    return "Hosted lifecycle proof requires a separate opt-in Windows run";
  }
  return false;
}
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const launcher = path.join(repoRoot, "scripts/acq2b-windows/launch-contained.ps1");
const manager = path.join(repoRoot, "scripts/acq2b-windows/manage-synthetic-task.ps1");
const syntheticEnv = {
  ...process.env,
  JARVIS_OPERATION_MODE: "halt",
  JARVIS_ALLOW_NETWORK: "false",
};
for (const name of [
  "VU_MOODLE_TOKEN", "GMAIL_ACCESS_TOKEN", "GMAIL_REFRESH_TOKEN",
  "GMAIL_READONLY_REFRESH_TOKEN","GMAIL_OAUTH_CLIENT_ID","GMAIL_OAUTH_CLIENT_SECRET",
  "GOOGLE_GMAIL_REFRESH_TOKEN","GOOGLE_CALENDAR_REFRESH_TOKEN",
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED","JARVIS_ALLOW_WRITES","JARVIS_ALLOW_EXTERNAL_WRITES",
]) delete syntheticEnv[name];

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-acq2b-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function powershell() {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function runPowerShell(script, params = [], env = syntheticEnv) {
  return spawnSync(powershell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...params], {
    env, cwd: repoRoot, encoding: "utf8", timeout: 60_000, windowsHide: true,
  });
}

async function waitUntil(predicate, ms=7000) {
  const stop = Date.now()+ms;
  while (Date.now()<stop) {
    if (predicate()) return;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.fail("timed out waiting for synthetic lifecycle signal");
}

// Evidence is failure-only, bounded and fixed-category: never emit raw child output,
// paths, environment values or credential-bearing PowerShell exception messages.
const LIFECYCLE_STDERR_CAPTURE_LIMIT = 1024;
function lifecycleStderrEvidence(captured) {
  const text = captured.toString("utf8");
  const families = [
    ["parser_error", /ParserError|ParseException|Unexpected token/i],
    ["command_missing", /CommandNotFoundException|not recognized as the name of a cmdlet/i],
    ["path_missing", /ItemNotFoundException|Cannot find path|FileNotFoundException/i],
    ["permission_denied", /UnauthorizedAccessException|Access is denied|PermissionDenied/i],
    ["native_invocation_failed", /NativeCommandError|MethodInvocationException/i],
    ["powershell_error_record", /FullyQualifiedErrorId|CategoryInfo/i],
  ];
  // Only fixed, source-defined synthetic launcher error codes are permitted.
  // Never pass through arbitrary stderr tokens, substrings or file paths.
  const syntheticCodes = [
    "acq2b_unsafe_environment", "acq2b_forbidden_environment",
    "acq2b_entrypoint_missing", "acq2b_path_invalid", "acq2b_timeout_invalid",
    "acq2b_job_create_failed", "acq2b_job_handle_inherit_invalid",
    "acq2b_job_limit_structure_invalid", "acq2b_job_limit_failed",
    "acq2b_job_limit_unverified", "acq2b_child_create_failed",
    "acq2b_job_assignment_failed", "acq2b_child_resume_failed",
    "acq2b_runtime_timeout", "acq2b_wait_failed",
    "acq2b_child_exit_unknown", "acq2b_worker_failed",
  ];
  return [...families.filter(([,pattern]) => pattern.test(text)).map(([name]) => name),
    ...syntheticCodes.filter(code => text.includes(code))];
}

async function waitForLifecycleReadiness(proc, dir, readyFiles, spawnedAt) {
  const heartbeatFiles = ["child.heartbeat", "grandchild.heartbeat"];
  const firstSeenMs = Object.fromEntries(heartbeatFiles.map(name => [name, null]));
  let launchErrorCode = null, exitObserved = false, exitCode = null, exitSignal = null;
  let stderrBytesObserved = 0, stderrKept = Buffer.alloc(0);
  proc.once("error", error => {
    // Only a bounded OS error CODE is safe to report, never error.message.
    const code = error?.code;
    launchErrorCode = typeof code === "string" && /^[A-Z0-9_]{1,24}$/.test(code)
      ? code : "other";
  });
  proc.once("exit", (code, signal) => {
    exitObserved = true;
    exitCode = Number.isInteger(code) ? code : null;
    exitSignal = typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/.test(signal)
      ? signal : null;
  });
  // Pipe and drain stderr even when no diagnostic is emitted; cap retained bytes.
  proc.stderr?.on("data", chunk => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderrBytesObserved = Math.min(Number.MAX_SAFE_INTEGER, stderrBytesObserved + bytes.length);
    if (stderrKept.length < LIFECYCLE_STDERR_CAPTURE_LIMIT) {
      stderrKept = Buffer.concat([stderrKept,
        bytes.subarray(0, LIFECYCLE_STDERR_CAPTURE_LIMIT - stderrKept.length)]);
    }
  });
  const elapsedMs = () => Math.round(Number(process.hrtime.bigint() - spawnedAt) / 1e6);
  const observe = () => {
    const now = elapsedMs();
    const present = Object.fromEntries(heartbeatFiles.map(name =>
      [name, fs.existsSync(path.join(dir, name))]));
    for (const name of heartbeatFiles) {
      if (present[name] && firstSeenMs[name] === null) firstSeenMs[name] = now;
    }
    // Preserve the original readiness predicate: all required files exist NOW,
    // not merely at some earlier point during polling.
    return readyFiles.every(name => present[name]);
  };
  try {
    // Preserve the original waitUntil default: EXACTLY 7000 ms, 100 ms polling.
    await waitUntil(observe);
  } catch (error) {
    if (!(error instanceof assert.AssertionError)
        || error.message !== "timed out waiting for synthetic lifecycle signal") throw error;
    const presentAtTimeout = Object.fromEntries(heartbeatFiles.map(name =>
      [name, fs.existsSync(path.join(dir, name))]));
    const observed = Object.values(firstSeenMs).filter(ms => ms !== null);
    const evidence = {
      version: "acq2b-readiness-diagnostic-v1", stage: "initial_heartbeat_readiness",
      limitMs: 7000, elapsedMs: elapsedMs(),
      firstHeartbeatObservedMs: observed.length ? Math.min(...observed) : null,
      firstObservedMsByFile: firstSeenMs,
      expected: readyFiles, presentAtTimeout,
      launcher: {errorCode: launchErrorCode, exitedBeforeReady: exitObserved,
        exitCode: exitObserved ? exitCode : proc.exitCode,
        signal: exitObserved ? exitSignal : proc.signalCode},
      stderr: {observedBytes: stderrBytesObserved,
        capturedBytes: stderrKept.length,
        truncated: stderrBytesObserved > stderrKept.length,
        categories: lifecycleStderrEvidence(stderrKept)},
    };
    assert.fail("timed out waiting for synthetic lifecycle signal; ACQ2B_READINESS "
      + JSON.stringify(evidence));
  }
}

function runWorker(dir, mode, more = []) {
  return runAcq2bSyntheticWorker({
    env: syntheticEnv,
    argv: ["--fixture-root", dir, "--mode", mode, ...more],
  });
}

test("task definition is deterministic, fixed, current-user interactive and IgnoreNew", () => {
  const user = "LOCAL\\SyntheticUser";
  const a = createScheduledAcquisitionWindowsTaskDefinition({
    repoRoot, userId: user, syntheticIntervalMinutes: 5,
  });
  const b = createScheduledAcquisitionWindowsTaskDefinition({
    repoRoot, userId: user, syntheticIntervalMinutes: 5,
  });
  assert.deepEqual(a,b);
  assert.equal(a.taskName, ACQ2B_SYNTHETIC_TASK_NAME);
  assert.ok(a.entrypoint.endsWith(path.join(...ACQ2B_ENTRYPOINT_RELATIVE.split("/"))));
  assert.deepEqual(a.principal,{userId:user,logonType:"Interactive",runLevel:"Limited"});
  assert.equal(a.settings.multipleInstances,"IgnoreNew");
  assert.equal(a.settings.restartCount,0);
  assert.equal(a.settings.wakeToRun,false);
  assert.equal(a.settings.startWhenAvailable,true);
  assert.equal(a.settings.runOnlyIfIdle,false);
  assert.equal(a.settings.disallowStartIfOnBatteries,false);
  assert.equal(a.settings.stopIfGoingOnBatteries,false);
  assert.ok(a.settings.executionTimeLimitSeconds>0&&a.settings.executionTimeLimitSeconds<=120);
  assert.deepEqual(a.trigger,{
    type:"Daily",
    startBoundary:ACQ2B_DAILY_START_BOUNDARY,
    endBoundary:null,
    daysInterval:1,
    repetitionIntervalMinutes:5,
    repetitionDuration:ACQ2B_DAILY_REPETITION_DURATION,
    stopAtDurationEnd:false,
    enabled:true,
  });
  assert.equal(verifyScheduledAcquisitionWindowsTaskDefinition(a,a).status,"verified");
});
test("production task name, arbitrary task action, extra keys and principal expansion rejected",()=>{
  const a=createScheduledAcquisitionWindowsTaskDefinition({repoRoot,userId:"LOCAL\\SyntheticUser"});
  for (const override of [
    {taskName:"Jarvis Academic Refresh MCP"},
    {entrypoint:"C:\\Windows\\System32\\cmd.exe"},
    {principal:{...a.principal,logonType:"S4U"}},
    {settings:{...a.settings,multipleInstances:"Parallel"}},
    {settings:{...a.settings,restartCount:1}},
    {settings:{...a.settings,wakeToRun:true}},
    {trigger:{...a.trigger,type:"Once"}},
    {trigger:{...a.trigger,daysInterval:2}},
    {trigger:{...a.trigger,startBoundary:"2020-01-02T00:00:00"}},
    {trigger:{...a.trigger,endBoundary:"2020-01-02T00:00:00"}},
    {trigger:{...a.trigger,repetitionDuration:"PT1H"}},
    {trigger:{...a.trigger,repetitionIntervalMinutes:1}},
    {trigger:{...a.trigger,repetitionIntervalMinutes:60}},
    {trigger:{...a.trigger,stopAtDurationEnd:true}},
    {trigger:{...a.trigger,enabled:false}},
    {unexpectedCommand:"cmd /c taskkill"},
  ]) {
    assert.throws(()=>verifyScheduledAcquisitionWindowsTaskDefinition({...a,...override},a));
  }
});
test("synthetic interval is bounded and production cadence unspecified",()=>{
  for(const minutes of [0,61,-1,1.5,Infinity]) {
    assert.throws(()=>createScheduledAcquisitionWindowsTaskDefinition({repoRoot,userId:"LOCAL\\SyntheticUser",syntheticIntervalMinutes:minutes}));
  }
  assert.equal(createScheduledAcquisitionWindowsTaskDefinition({repoRoot,userId:"LOCAL\\SyntheticUser",syntheticIntervalMinutes:1}).syntheticIntervalMinutes,1);
});
test("perpetual Daily trigger covers day two and later without reinstall or production cadence binding",()=>{
  const config=createScheduledAcquisitionWindowsTaskDefinition({
    repoRoot,userId:"LOCAL\\SyntheticUser",syntheticIntervalMinutes:5,
  });
  const anchor=new Date(config.trigger.startBoundary);
  assert.equal(config.trigger.type,"Daily");
  assert.equal(config.trigger.endBoundary,null);
  assert.equal(config.trigger.daysInterval,1);
  assert.equal(config.trigger.repetitionDuration,"P1D");
  for(const hoursAfterAnchor of [25,49,73,24*365]){
    const future=new Date(anchor.getTime()+hoursAfterAnchor*3_600_000);
    assert.ok(future.getTime()>anchor.getTime()+86_400_000);
    assert.equal(config.trigger.endBoundary,null);
    assert.equal(verifyScheduledAcquisitionWindowsTaskDefinition(config,config).status,"verified");
  }
  const intervalChanged=createScheduledAcquisitionWindowsTaskDefinition({
    repoRoot,userId:"LOCAL\\SyntheticUser",syntheticIntervalMinutes:60,
  });
  assert.throws(()=>verifyScheduledAcquisitionWindowsTaskDefinition(intervalChanged,config));
});


test("DST StartBoundary contract accepts only exact anchor instant with trusted offsets",
  {skip:process.platform!=="win32"},()=>{
  const helper=path.join(repoRoot,"scripts/acq2b-windows/start-boundary-contract.ps1");
  const quotedHelper=helper.replace(/'/g,"''");
  const script=[
    ". '"+quotedHelper+"'",
    "$expected='2020-01-01T00:00:00+02:00'",
    "$offsets=[TimeSpan[]]@([TimeSpan]::FromHours(2),[TimeSpan]::FromHours(3))",
    "$cases=@(",
    "  @{v='2020-01-01T00:00:00+02:00';ok=$true},",
    "  @{v='2020-01-01T01:00:00+03:00';ok=$true},",
    "  @{v='2020-01-01T00:01:00+02:00';ok=$false},",
    "  @{v='2020-01-01T01:01:00+03:00';ok=$false},",
    "  @{v='2020-01-01T02:00:00+04:00';ok=$false},",
    "  @{v='2020-01-02T00:00:00+02:00';ok=$false},",
    "  @{v='2020-01-01T00:00:00';ok=$false},",
    "  @{v='2020-01-01T01:00:00Z';ok=$false},",
    "  @{v='2020-01-01T01:00:00+03:00 ';ok=$false},",
    "  @{v='2020-01-32T01:00:00+03:00';ok=$false},",
    "  @{v='2020-01-01T01:00:00+03:15';ok=$false}",
    ")",
    "foreach($case in $cases){",
    "  $got=Test-Acq2bStartBoundary -Actual $case.v -Expected $expected -PermittedOffsets $offsets",
    "  if([bool]$got -ne [bool]$case.ok){throw ('acq2b_dst_regression_failed:'+ $case.v)}",
    "}",
    "$onlyWinter=[TimeSpan[]]@([TimeSpan]::FromHours(2))",
    "if(Test-Acq2bStartBoundary -Actual '2020-01-01T01:00:00+03:00' -Expected $expected -PermittedOffsets $onlyWinter){throw 'acq2b_untrusted_dst_offset_accepted'}"
  ].join("\n");
  const result=spawnSync(powershell(),["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-Command",script],{
    env:syntheticEnv,cwd:repoRoot,encoding:"utf8",windowsHide:true,timeout:15000
  });
  assert.equal(result.status,0,result.stderr||result.stdout);
});

test("Windows headless fixed WSH wrapper rejects arguments and propagates launch failures",
  {skip:process.platform!=="win32"},()=>{
  const gui=path.join(process.env.SystemRoot||"C:\\Windows","System32","wscript.exe");
  const wrapper=path.join(repoRoot,"scripts/acq2b-windows/launch-headless.js");
  const invoke=(extra=[],env=syntheticEnv)=>spawnSync(gui,["//B","//Nologo",wrapper,...extra],{
    cwd:repoRoot,env,encoding:"utf8",windowsHide:true,timeout:20000,
  });
  assert.notEqual(invoke(["untrusted-script-argument"]).status,0,
    "headless action accepted arbitrary arguments");
  const denied=invoke([],{...syntheticEnv,JARVIS_ALLOW_NETWORK:"true"});
  assert.notEqual(denied.status,0,"PowerShell failure falsely returned success through WSH");
  assert.notEqual(denied.status,null,"headless launch never returned an exit code");
});

test("unsafe mode, network, secrets and external-write flag are blocked",()=>{
  assert.doesNotThrow(()=>assertAcq2bOfflineBoundary(syntheticEnv));
  for(const mutation of [
    {JARVIS_OPERATION_MODE:"read_only"}, {JARVIS_ALLOW_NETWORK:"true"},
    {GMAIL_OAUTH_CLIENT_SECRET:"synthetic-secret"},
    {JARVIS_ALLOW_WRITES:"false"},
  ]) assert.throws(()=>assertAcq2bOfflineBoundary({...syntheticEnv,...mutation}));
});
test("worker all-fresh creates bounded no-op with zero synthetic dispatch",async(t)=>{
  const dir=temp(t);
  const out=await runWorker(dir,"fresh");
  assert.equal(out.schedulerStatus,"no_op");
  assert.equal(out.executorCalls,0);
  assert.equal(out.providerCalls,0);
  assert.equal(out.oauthCalls,0);
  assert.equal(out.productionWorldStateMutated,false);
  assert.ok(fs.readdirSync(dir).some(p=>p.startsWith("receipt-")));
});
test("worker admitted synthetic cycle uses ACQ-2A single-use local runner",async(t)=>{
  const dir=temp(t);
  const out=await runWorker(dir,"due");
  assert.equal(out.schedulerStatus,"admitted");
  assert.equal(out.status,"completed");
  assert.equal(out.executorCalls,1);
  assert.equal(out.providerCalls,0);
  assert.equal(out.modelAuthorized,false);
  assert.equal(out.semanticGmailAuthorized,false);
});
test("huge synthetic missed backlog performs at most one current reconciliation",async(t)=>{
  const dir=temp(t);
  const out=await runWorker(dir,"fresh",["--missed-ticks","1000000000"]);
  assert.equal(out.missedTickCountObserved,1_000_000_000);
  assert.equal(out.missedRunsReplayed,0);
  assert.equal(out.executorCalls,0);
});
test("pause fixture cannot mint synthetic dispatch",async(t)=>{
  const dir=temp(t);
  const out=await runWorker(dir,"paused");
  assert.equal(out.executorCalls,0);
  assert.equal(out.providerCalls,0);
});
test("worker never accepts arbitrary executable flags or fixture outside temp root",async(t)=>{
  const dir=temp(t);
  await assert.rejects(()=>runWorker(dir,"due",["--execute","powershell.exe"]));
  await assert.rejects(()=>runAcq2bSyntheticWorker({
    argv:["--mode","fresh","--fixture-root",repoRoot],env:syntheticEnv
  }));
});

test("two manual synthetic wakes race under ACQ-2A cross-process single-flight",
  {skip:process.platform!=="win32"}, async(t)=>{
  const dir=temp(t);
  const worker=path.join(repoRoot,"jarvis-core/src/cli/scheduled-acquisition-windows-worker.js");
  const first=spawn(process.execPath,[worker,"--fixture-root",dir,"--mode","due","--hold-ms","2200"],{
    env:syntheticEnv,cwd:repoRoot,windowsHide:true,stdio:["ignore","pipe","pipe"],
  });
  try {
    await waitUntil(()=>fs.existsSync(path.join(dir,"scheduler-journal.json.scheduler-lock")));
    const loser=spawnSync(process.execPath,[worker,"--fixture-root",dir,"--mode","due"],{
      env:syntheticEnv,cwd:repoRoot,windowsHide:true,encoding:"utf8",timeout:15_000,
    });
    assert.equal(loser.status,0,loser.stderr);
    const loserReceipt=JSON.parse(loser.stdout.trim());
    assert.equal(loserReceipt.executorCalls,0);
    assert.equal(loserReceipt.providerCalls,0);
    assert.ok(["no_op","recovery_required"].includes(loserReceipt.status));
    await new Promise((resolve,reject)=>{first.once("exit",code=>code===0?resolve():reject(new Error("winner failed")));first.once("error",reject);});
    const receipts=fs.readdirSync(dir).filter(n=>n.startsWith("receipt-"));
    const completed=receipts.map(n=>JSON.parse(fs.readFileSync(path.join(dir,n),"utf8"))).filter(r=>r.executorCalls===1);
    assert.equal(completed.length,1);
  }finally {if(first.exitCode===null)first.kill();}
});


test("B3: synthetic standalone receipts remain bounded while durable ACQ-2A journal survives wakes",async(t)=>{
  const dir=temp(t);
  const count=ACQ2B_STANDALONE_RECEIPT_LIMIT+9;
  for(let i=0;i<count;i++){
    const result=await runWorker(dir,"fresh");
    assert.equal(result.providerCalls,0);
    assert.equal(result.oauthCalls,0);
    assert.ok(fs.existsSync(path.join(dir,"scheduler-journal.json")));
    assert.ok(fs.readdirSync(dir).filter(n=>n.startsWith("receipt-")).length<=ACQ2B_STANDALONE_RECEIPT_LIMIT);
    assert.deepEqual(fs.readdirSync(dir).filter(n=>n.startsWith("active-")),[]);
  }
  const names=fs.readdirSync(dir);
  assert.equal(names.filter(n=>n.startsWith("receipt-")).length,ACQ2B_STANDALONE_RECEIPT_LIMIT);
  const journal=JSON.parse(fs.readFileSync(path.join(dir,"scheduler-journal.json"),"utf8"));
  assert.equal(journal.version,"scheduled-acquisition-journal-v3");
  assert.ok(Object.hasOwn(journal.budgetWindow,"lastChargeAtUnix"));
  assert.equal(journal.installationId,"acq2b.synthetic.local");
  assert.ok(journal.receipts.length>0,"journal no-op evidence was preserved");
  assert.ok(journal.budgetWindow,"durable ACQ-2A budget accounting was preserved");
  assert.equal(names.some(n=>n.includes("scheduler-lock")||n.includes("write-lock")),false);
});

test("B3: active-worker marker covers the complete admitted synthetic execution",async(t)=>{
  const dir=temp(t);
  const worker=path.join(repoRoot,"jarvis-core/src/cli/scheduled-acquisition-windows-worker.js");
  const child=spawn(process.execPath,[worker,"--fixture-root",dir,"--mode","due","--hold-ms","1500"],{
    cwd:repoRoot,env:syntheticEnv,windowsHide:true,stdio:["ignore","pipe","pipe"],
  });
  try{
    await waitUntil(()=>fs.readdirSync(dir).some(n=>n.startsWith("active-acq2b-")));
    assert.equal(fs.readdirSync(dir).filter(n=>n.startsWith("active-acq2b-")).length,1);
    const end=await new Promise((resolve,reject)=>{
      let stderr="";
      child.stderr.on("data",chunk=>{stderr+=chunk;});
      child.once("exit",code=>resolve({code,stderr}));
      child.once("error",reject);
    });
    assert.equal(end.code,0,end.stderr);
    assert.deepEqual(fs.readdirSync(dir).filter(n=>n.startsWith("active-")),[]);
  }finally{if(child.exitCode===null)child.kill();}
});

test("Windows job: ordinary parent exit kills surviving synthetic descendants",
  {skip:process.platform!=="win32"}, async(t)=>{
    const dir=temp(t);
    const env={...syntheticEnv,ACQ2B_CONTAINMENT_PROOF:"1",ACQ2B_SYNTH_HEARTBEAT_DIR:dir,
      ACQ2B_SYNTH_PARENT_EXIT:"1",ACQ2B_SYNTH_TIMEOUT_MS:"6000"};
    const spawnedAt=process.hrtime.bigint();
    const proc=spawn(powershell(),["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",launcher],{
      cwd:repoRoot,env,windowsHide:true,stdio:["ignore","ignore","pipe"]
    });
    try {
      await waitForLifecycleReadiness(proc,dir,["grandchild.heartbeat"],spawnedAt);
      await new Promise((resolve,reject)=>{proc.once("exit",resolve);proc.once("error",reject);});
      const file=path.join(dir,"grandchild.heartbeat");
      const before=fs.readFileSync(file,"utf8");
      await new Promise(r=>setTimeout(r,550));
      assert.equal(fs.readFileSync(file,"utf8"),before);
    }finally {if(proc.exitCode===null)proc.kill();}
});

test("Windows job: forcibly terminating launcher stops both child and grandchild heartbeats",
  {skip:process.platform!=="win32"},async(t)=>{
  const dir=temp(t);
  const env={...syntheticEnv,ACQ2B_CONTAINMENT_PROOF:"1",ACQ2B_SYNTH_HEARTBEAT_DIR:dir,ACQ2B_SYNTH_TIMEOUT_MS:"10000"};
  const spawnedAt=process.hrtime.bigint();
  const proc=spawn(powershell(),["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",launcher],{
    cwd:repoRoot,env,windowsHide:true,stdio:["ignore","ignore","pipe"]
  });
  try{
    await waitForLifecycleReadiness(proc,dir,["child.heartbeat","grandchild.heartbeat"],spawnedAt);
    const kill=spawnSync("taskkill",["/PID",String(proc.pid),"/F"],{encoding:"utf8",windowsHide:true});
    assert.equal(kill.status,0,kill.stderr);
    // taskkill may return before the process-exit notification is delivered.
    // Judge containment only after the exact launcher parent has really exited.
    await new Promise((resolve,reject)=>{
      if (proc.exitCode!==null) return resolve();
      proc.once("exit",resolve);
      proc.once("error",reject);
    });
    // Kernel Job teardown may be observed slightly after taskkill's process-exit
    // notification. Allow a bounded 1.5s termination window, then require
    // zero continuing writes over another 750ms for BOTH real descendants.
    await new Promise(r=>setTimeout(r,1500));
    const before=["child","grandchild"].map(n=>fs.readFileSync(path.join(dir,n+".heartbeat"),"utf8"));
    await new Promise(r=>setTimeout(r,750));
    const after=["child","grandchild"].map(n=>fs.readFileSync(path.join(dir,n+".heartbeat"),"utf8"));
    assert.deepEqual(after,before);
  } finally {
    if(proc.exitCode===null) proc.kill();
  }
});
test("Windows job: timeout terminates real child and grandchild heartbeats",
  {skip:process.platform!=="win32"},async(t)=>{
  const dir=temp(t);
  const env={...syntheticEnv,ACQ2B_CONTAINMENT_PROOF:"1",ACQ2B_SYNTH_HEARTBEAT_DIR:dir,ACQ2B_SYNTH_TIMEOUT_MS:"1800"};
  const proc=spawn(powershell(),["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",launcher],{
    cwd:repoRoot,env,windowsHide:true,stdio:"ignore"
  });
  try{
    await waitUntil(()=>fs.existsSync(path.join(dir,"grandchild.heartbeat")));
    await new Promise((resolve,reject)=>{proc.once("exit",resolve);proc.once("error",reject);});
    const file=path.join(dir,"grandchild.heartbeat");
    const before=fs.readFileSync(file,"utf8");
    await new Promise(r=>setTimeout(r,550));
    assert.equal(fs.readFileSync(file,"utf8"),before);
  } finally {if(proc.exitCode===null)proc.kill();}
});
test("Windows synthetic task install inspect idempotent update remove never affects other task inventory",
  {skip:hostedLifecycleSkip()},async(t)=>{
  // Hosted CI runner only; a local workstation lifecycle proof is separately authorized.
  if(process.env.RUNNER_ENVIRONMENT!=="github-hosted") return;
  const run=(mode,interval="5")=>runPowerShell(manager,["-Mode",mode,"-IntervalMinutes",interval]);
  let installed=false;
  let primaryError=null;
  try{
    const fixture=path.join(os.tmpdir(),"jarvis-acq2b-default");
    const first=run("Install");assert.equal(first.status,0,first.stderr||first.stdout);installed=true;
    const firstObj=JSON.parse(first.stdout);
    assert.equal(firstObj.otherTaskInventoryUnchanged,true);
    assert.equal(firstObj.triggerType,"Daily");
    assert.equal(firstObj.repetitionDuration,"P1D");
    assert.equal(firstObj.configuredIntervalMinutes,5);
    assert.equal(firstObj.lifetimeUnbounded,true);
    // The verifier must reject a valid-looking but substituted cadence.
    for(const minutes of ["1","60"]){
      const mismatch=run("Inspect",minutes);
      assert.notEqual(mismatch.status,0,"Inspect accepted substituted "+minutes+"m cadence");
    }
    for(const mode of ["Inspect","Install","Update","Inspect"]){
      const result=run(mode);assert.equal(result.status,0,result.stderr||result.stdout);
      const receipt=JSON.parse(result.stdout);
      assert.equal(receipt.otherTaskInventoryUnchanged,true);
      assert.equal(receipt.triggerType,"Daily");
      assert.equal(receipt.repetitionDuration,"P1D");
      assert.equal(receipt.configuredIntervalMinutes,5);
      assert.equal(receipt.lifetimeUnbounded,true);
    }
    // The registered task, not just the pure definition, must survive the
    // one-day boundary without a reinstall or finite EndBoundary.
    const driftProof=runPowerShell(path.join(repoRoot,"scripts/acq2b-windows/prove-trigger-exactness.ps1"));
    assert.equal(driftProof.status,0,driftProof.stderr||driftProof.stdout);
    const driftResult=JSON.parse(driftProof.stdout);
    assert.equal(driftResult.status,"verified");
    assert.equal(driftResult.shortDurationRejected,true);
    assert.equal(driftResult.onceTriggerRejected,true);
    assert.equal(driftResult.cadenceSubstitutionRejected,true);
    assert.equal(driftResult.futureDayCovered,true);
    const proof = runPowerShell(path.join(repoRoot,"scripts/acq2b-windows/prove-ignore-new.ps1"));
    assert.equal(proof.status,0,proof.stderr||proof.stdout);
    const outcome=JSON.parse(proof.stdout);
    assert.equal(outcome.status,"verified");
    assert.equal(outcome.scheduledDispatches,1);
    assert.equal(outcome.manualLoserDispatches,0);
    assert.equal(outcome.productionTasksTouched,0);
    // Repeated synthetic wakes must compact standalone diagnostics without
    // resetting or deleting the independent ACQ-2A accounting journal.
    for(let i=0;i<ACQ2B_STANDALONE_RECEIPT_LIMIT+8;i++){
      const tick=spawnSync(process.execPath,[
        path.join(repoRoot,"jarvis-core/src/cli/scheduled-acquisition-windows-worker.js"),
        "--mode","fresh","--fixture-root",fixture,
      ],{cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15_000});
      assert.equal(tick.status,0,tick.stderr);
    }
    assert.ok(fs.existsSync(path.join(fixture,"scheduler-journal.json")));
    assert.ok(fs.readdirSync(fixture).filter(n=>n.startsWith("receipt-")).length<=ACQ2B_STANDALONE_RECEIPT_LIMIT);
    // B3 probes fixture liveness, not an incidental OS Task Scheduler Running
    // refusal. A pre-spawn NextRunTime snapshot cannot reserve future task
    // state: a delayed/catch-up hosted OS wake may still interleave with Remove.
    // Keep the synthetic task enabled and require a fresh, phase-local attested
    // Ready/unchanged-LastRunTime state *after* the 30s manual holder is live.
    const b3TaskCmd=(statement)=>spawnSync(powershell(),[
      "-NoProfile","-NonInteractive","-Command",statement
    ],{cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:20000});
    const b3Timing=()=>{
      const probe=b3TaskCmd(
        "$t=Get-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath '\\'; "+
        "$i=$t | Get-ScheduledTaskInfo; "+
        "[pscustomobject]@{state=[string]$t.State;"+
        "nextUnixMs=([DateTimeOffset]$i.NextRunTime).ToUnixTimeMilliseconds();"+
        "lastUnixMs=([DateTimeOffset]$i.LastRunTime).ToUnixTimeMilliseconds()} | ConvertTo-Json -Compress"
      );
      assert.equal(probe.status,0,"B3 exact-task timing unavailable: "+probe.stderr);
      const value=JSON.parse(probe.stdout);
      assert.ok(Number.isSafeInteger(value.nextUnixMs)&&Number.isSafeInteger(value.lastUnixMs),
        "B3 Task Scheduler returned non-integer timing evidence");
      return value;
    };
    const b3Xml=()=>{
      const xml=b3TaskCmd("Export-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath '\\'");
      assert.equal(xml.status,0,"B3 exact-task XML unavailable: "+xml.stderr);
      return xml.stdout;
    };
    const b3NoLive=()=>!fs.readdirSync(fixture).some(n=>
      n.startsWith("active-")||n===".lifecycle-guard"||
      n.endsWith(".scheduler-lock")||n.endsWith(".write-lock"));
    const b3Pause=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
    const b3AwaitReady=async()=>{
      const deadline=Date.now()+360000; // finite one-recurrence phase
      while(Date.now()<deadline){
        const before=b3Timing();
        if(before.state==="Ready" && before.nextUnixMs-Date.now()>85000 && b3NoLive()){
          await b3Pause(250);
          const after=b3Timing();
          if(after.state==="Ready" && after.nextUnixMs===before.nextUnixMs &&
              after.lastUnixMs===before.lastUnixMs &&
              after.nextUnixMs-Date.now()>80000 && b3NoLive()){
            return after;
          }
        }
        await b3Pause(250);
      }
      assert.fail("acq2b_b3_ready_phase_unavailable: no stable enabled-task window");
    };
    const worker=path.join(repoRoot,"jarvis-core/src/cli/scheduled-acquisition-windows-worker.js");
    let b3Verified=false;
    const b3Blockers=[];
    for(let attempt=1;attempt<=3&&!b3Verified;attempt++){
      const before=await b3AwaitReady();
      const originalXml=b3Xml();
      // Keep the original real, 30-second held manual worker. It must be
      // allowed to remove its active marker even when a B3 assertion fails.
      const held=spawn(process.execPath,[
        worker,"--fixture-root",fixture,"--mode","fresh","--hold-ms","30000",
      ],{cwd:repoRoot,env:syntheticEnv,windowsHide:true,stdio:["ignore","pipe","pipe"]});
      let heldStderr="";
      held.stderr.on("data",data=>{heldStderr+=data.toString();});
      held.stdout.on("data",()=>{});
      const holderExit=new Promise((resolve,reject)=>{
        held.once("error",reject);
        held.once("exit",code=>resolve(code));
      });
      let b3Collision=null;
      try {
        await waitUntil(()=>fs.readdirSync(fixture).some(n=>n.startsWith("active-acq2b-")));
        const current=b3Timing();
        // A due-free preflight before spawning is NOT a fence. Refuse to
        // mistake an already-observed OS wake for a B3 marker assertion.
        if(current.state!=="Ready"||current.lastUnixMs!==before.lastUnixMs||
            current.nextUnixMs!==before.nextUnixMs||
            current.nextUnixMs-Date.now()<=45000){
          b3Collision="phase_state_changed";
        }else{
          const denied=run("Remove");
          assert.notEqual(denied.status,null,"B3 Remove subprocess timed out: "+denied.stderr);
          assert.notEqual(denied.status,0,"Remove unregistered an active synthetic worker");
          if(/acq2b_task_running/.test(denied.stderr)){
            // The exact manager guard at line 759/763 attests Running at the
            // Remove decision, but does not identify the originating PID.
            // This is a typed, non-passing collision; NOT fixture-liveness proof.
            assert.match(denied.stderr,/FullyQualifiedErrorId\s*:\s*acq2b_task_running/);
            assert.match(denied.stderr,/manage-synthetic-task\.ps1:(759|763)/);
            b3Collision="manager_attested_os_running";
          }else{
            assert.match(denied.stderr,/FullyQualifiedErrorId\s*:\s*acq2b_fixture_unexpected_entry/,
              "B3 denied for unrelated reason: "+denied.stderr);
            assert.ok(fs.readdirSync(fixture).some(n=>n.startsWith("active-acq2b-")),
              "worker finished before the B3 refusal was observed");
            b3Verified=true;
          }
        }
        assert.equal(run("Inspect").status,0,"B3 refusal lost the synthetic registration");
        assert.equal(b3Xml(),originalXml,"B3 refusal mutated the registered task XML");
        assert.ok(fs.readdirSync(fixture).some(n=>n.startsWith("active-acq2b-")),
          "B3 phase lost the held worker marker before its normal completion");
      }finally{
        // Critical for B4 independence: never kill an in-flight 30s holder
        // merely because an assertion failed. A killed worker strands the
        // fail-closed active-*.json marker and B4 then correctly refuses Install.
        const drained=await Promise.race([holderExit,b3Pause(45000).then(()=>null)]);
        if(drained===null){
          held.kill();
          assert.fail("acq2b_b3_held_worker_exit_timeout: preserving uncertain fixture");
        }
        assert.equal(drained,0,"B3 held synthetic worker failed: "+heldStderr);
      }
      assert.ok(b3NoLive(),"B3 holder left unexpected active/lock evidence");
      if(b3Collision!==null){
        b3Blockers.push(b3Collision);
        // Only a fully identified, finite phase collision is retryable.
        // No unrelated denial, disappearance, unknown artifact, or uncertainty
        // is accepted as success. Every attempt keeps the real task enabled.
        console.error("B3_BLOCKED_BY_OS_TASK_PHASE attempt="+attempt+" reason="+b3Collision);
      }
    }
    assert.ok(b3Verified,
      "acq2b_b3_phase_blocked: no causal fixture-liveness refusal; blockers="+b3Blockers.join(","));
    // Confirm OS readiness again after the holder has completed; subsequent
    // unknown-file tests must not inherit an unrelated Running refusal.
    await b3AwaitReady();
    // Confirm that an unknown file is not deleted and blocks teardown.
    for(let n=0;n<80;n++){
      const state=spawnSync(powershell(),[
        "-NoProfile","-NonInteractive","-Command",
        "(Get-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle').State",
      ],{cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15_000});
      if(state.stdout.trim()!=="Running" && !fs.readdirSync(fixture).some(n=>n.startsWith("active-"))) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
    }
    const unknown=path.join(fixture,"user-owned-file.txt");
    fs.writeFileSync(unknown,"do not remove");
    const refused=run("Remove");
    assert.notEqual(refused.status,0,"Remove deleted unexpected user-owned contents");
    assert.equal(fs.readFileSync(unknown,"utf8"),"do not remove");
    fs.unlinkSync(unknown);
    // An ambiguous active marker also blocks unregistration.
    const marker=path.join(fixture,"active-acq2b-00000000-0000-4000-8000-000000000000.json");
    fs.writeFileSync(marker,"synthetic liveness uncertain");
    assert.notEqual(run("Remove").status,0);
    assert.ok(fs.existsSync(marker));
    fs.unlinkSync(marker);
    // Hosted v3 provenance gate: NEVER remove synthetic registration/evidence
    // after substituting legacy, foreign, malformed or uncertain journal data.
    // Each refusal must keep both task and original artifact byte-for-byte.
    const journalFile=path.join(fixture,"scheduler-journal.json");
    // A live five-minute enabled OS task can legitimately rotate the 16
    // bounded standalone receipts. Gate #861 shows one-for-one UUID receipt
    // substitution in BOTH Windows lanes, but no PID attribution. Do not
    // permit this possible separate worker to race journal corruption and do
    // not treat an incidental Running/mutex refusal as validator coverage.
    const taskCmd=(statement)=>spawnSync(powershell(),[
      "-NoProfile","-NonInteractive","-Command",statement
    ],{cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:20000});
    const exactTaskPath="'\\'";
    const readTaskTiming=()=>{
      const r=taskCmd(
        "$t=Get-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath "+exactTaskPath+
        "; $i=$t | Get-ScheduledTaskInfo; "+
        "[pscustomobject]@{state=[string]$t.State;nextUnixMs=([DateTimeOffset]$i.NextRunTime).ToUnixTimeMilliseconds();"+
        "lastUnixMs=([DateTimeOffset]$i.LastRunTime).ToUnixTimeMilliseconds();"+
        "lastResult=[int]$i.LastTaskResult} | ConvertTo-Json -Compress"
      );
      assert.equal(r.status,0,"cannot attest exact synthetic task timing: "+r.stderr);
      const value=JSON.parse(r.stdout);
      assert.equal(typeof value.nextUnixMs,"number");
      assert.ok(Number.isSafeInteger(value.nextUnixMs) && value.nextUnixMs>Date.now()-300000,
        "Task Scheduler did not supply a credible next due time");
      return value;
    };
    const readTaskXml=()=>{
      const result=taskCmd("Export-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath "+exactTaskPath);
      assert.equal(result.status,0,result.stderr);
      return result.stdout;
    };
    const receiptNames=()=>fs.readdirSync(fixture).filter(n=>/^receipt-acq2b-[0-9a-f-]{36}\.json$/.test(n)).sort();
    const noLiveWorker=()=>!fs.readdirSync(fixture).some(n=>
      n.startsWith("active-")||n===".lifecycle-guard"||
      n.endsWith(".scheduler-lock")||n.endsWith(".write-lock"));
    const pause=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
    // A finite full recurrence-period admission window, NOT a generic
    // timeout increase for subprocesses or an enabled-task bypass.
    const quiescent=async()=>{
      const stop=Date.now()+360000;
      while(Date.now()<stop){
        const t0=readTaskTiming();
        if(t0.state==="Ready" && t0.nextUnixMs-Date.now()>45000 && noLiveWorker()){
          const names=fs.readdirSync(fixture).sort();
          const receiptProof=receiptNames().map(n=>[n,fs.readFileSync(path.join(fixture,n)).toString("base64")]);
          const journalProof=fs.readFileSync(journalFile);
          await pause(250);
          const t1=readTaskTiming();
          if(t1.state==="Ready" && t1.lastUnixMs===t0.lastUnixMs &&
              t1.nextUnixMs-Date.now()>40000 && noLiveWorker() &&
              t1.nextUnixMs===t0.nextUnixMs &&
              JSON.stringify(names)===JSON.stringify(fs.readdirSync(fixture).sort()) &&
              JSON.stringify(receiptProof)===JSON.stringify(
                receiptNames().map(n=>[n,fs.readFileSync(path.join(fixture,n)).toString("base64")])
              ) && fs.readFileSync(journalFile).equals(journalProof)){
            return t1;
          }
        }
        await pause(250);
      }
      assert.fail("acq2b_ci_quiescence_unavailable: exact enabled task could not establish a stable next-wake window");
    };
    const assertDenied=(r,code,label)=>{
      assert.notEqual(r.status,null,label+" subprocess timed out: "+r.stderr);
      assert.notEqual(r.status,0,label+" unexpectedly authorized mutation");
      // The merged PowerShell 5.1 manager's Assert-C0Object accesses
      // .PSObject.Properties.Name under StrictMode; an empty object has no
      // Name member and yields an exact PropertyNotFoundStrict at line 261.
      // This is a known fail-closed NESTED schema-validation path, not
      // permission to count an arbitrary nonzero or scheduler/liveness error.
      if(/^(empty-units|empty-unitAttempts) /.test(label)){
        assert.match(r.stderr,/The property 'Name'\s+cannot be found on this object/);
        assert.match(r.stderr,/FullyQualifiedErrorId\s*:\s*PropertyNotFoundStrict/);
        if(/ Remove$/.test(label)){
          // Direct -File invocation supplies exact nested-schema source line.
          assert.match(r.stderr,/manage-synthetic-task\.ps1:261 char:5/);
          assert.match(r.stderr,/\$names = @\(\$obj\.PSObject\.Properties\.Name\)/);
        }else{
          // Install/Update wrap the same StrictMode error through the script
          // top level and preserve the error ID + exact script origin instead
          // of the original line. Neither Task State nor mutex code matches.
          assert.match(r.stderr,/\[manage-synthetic-task\.ps1\], RuntimeException/);
          assert.match(r.stderr,/PropertyNotFoundStrict,manage-synthetic-task\.ps1/);
        }
      }else{
        assert.match(r.stderr,new RegExp("\\b"+code+"\\b"),
          label+" denied for unrelated reason: "+r.stderr);
      }
    };
    const exactSnapshot=()=>new Map(fs.readdirSync(fixture).map(name=>[
      name,fs.readFileSync(path.join(fixture,name))
    ]));
    const assertSnapshot=(baseline,label,journalOverride=null)=>{
      assert.deepEqual(fs.readdirSync(fixture).sort(),[...baseline.keys()].sort(),
        label+" changed fixture inventory");
      for(const [name,bytes] of baseline){
        assert.deepEqual(fs.readFileSync(path.join(fixture,name)),
          name==="scheduler-journal.json" && journalOverride!==null?journalOverride:bytes,
          label+" changed/deleted artifact "+name);
      }
    };
    // Real Task Scheduler-controlled wake, not a simulated JS writer. Prove
    // it can legitimately rotate a bounded receipt while the task remains
    // enabled, before the adversarial journal window.
    await quiescent();
    const preWake=receiptNames();
    assert.equal(preWake.length,ACQ2B_STANDALONE_RECEIPT_LIMIT);
    const forced=taskCmd("Start-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath "+exactTaskPath);
    assert.equal(forced.status,0,"hosted synthetic scheduled wake could not start: "+forced.stderr);
    await waitUntil(()=>receiptNames().some(name=>!preWake.includes(name)),30000);
    const postWake=receiptNames();
    assert.equal(postWake.length,ACQ2B_STANDALONE_RECEIPT_LIMIT);
    const additions=postWake.filter(name=>!preWake.includes(name));
    const removals=preWake.filter(name=>!postWake.includes(name));
    assert.equal(additions.length,1,"expected one independently attested scheduled receipt");
    assert.equal(removals.length,1,"bounded receipt rotation removed unexpected evidence");
    const newReceipt=JSON.parse(fs.readFileSync(path.join(fixture,additions[0]),"utf8"));
    assert.equal(additions[0],"receipt-"+newReceipt.runId+".json");
    assert.equal(newReceipt.version,"scheduled-acquisition-windows-worker-v1");
    assert.equal(newReceipt.providerCalls,0);
    assert.equal(newReceipt.oauthCalls,0);
    assert.equal(newReceipt.productionWorldStateMutated,false);
    await quiescent();
    const nestedCases=[
      ["empty-units","acq2b_journal_nested_shape_invalid",(j)=>{j.units={};}],
      ["missing-unit-flag","acq2b_journal_nested_shape_invalid",(j)=>{delete j.units["calendar:grouped"].authenticationRequired;}],
      ["wrong-unit-flag-type","acq2b_journal_nested_value_invalid",(j)=>{j.units["calendar:grouped"].authorizationBlocked="false";}],
      ["empty-unitAttempts","acq2b_journal_nested_shape_invalid",(j)=>{j.budgetWindow.unitAttempts={};}],
      ["negative-unit-debit","acq2b_journal_nested_value_invalid",(j)=>{j.budgetWindow.unitAttempts["calendar:grouped"]=-1;}],
      ["incomplete-completed-run","acq2b_journal_nested_shape_invalid",(j)=>{j.runs.push({state:"completed",uncertain:false});}],
      ["incomplete-noop-receipt","acq2b_journal_nested_shape_invalid",(j)=>{j.receipts.push({kind:"reconciliation",status:"no_op"});}],
      ["invalid-receipt-digest","acq2b_journal_nested_value_invalid",(j)=>{j.receipts[0].effectivePlanDigest="not-a-digest";}],
      ["legacy-v1","acq2b_journal_provenance_invalid",(j)=>{j.version="scheduled-acquisition-journal-v1";delete j.budgetWindow.lastChargeAtUnix;}],
      ["legacy-v2","acq2b_journal_provenance_invalid",(j)=>{j.version="scheduled-acquisition-journal-v2";}],
      ["foreign-id","acq2b_journal_provenance_invalid",(j)=>{j.databaseIdentity="foreign.database";}],
      ["uncertain","acq2b_journal_nested_shape_invalid",(j)=>{j.runs.push({state:"completed",uncertain:true});}],
      ["unresolved","acq2b_journal_nested_shape_invalid",(j)=>{j.runs.push({state:"started",uncertain:false});}],
      ["unknown-budget","acq2b_journal_provenance_invalid",(j)=>{delete j.budgetWindow.lastChargeAtUnix;}],
    ];
    for(const [label,expectedCode,transform] of nestedCases){
      const beforeTiming=await quiescent();
      const baseline=exactSnapshot();
      const good=baseline.get("scheduler-journal.json");
      const validJournal=JSON.parse(good.toString("utf8"));
      assert.ok(validJournal.receipts.length>0,"hosted baseline must include retained no-op receipts");
      const xml=readTaskXml();
      const changed=structuredClone(validJournal);
      transform(changed);
      const bytes=Buffer.from(JSON.stringify(changed)+"\n");
      fs.writeFileSync(journalFile,bytes);
      try{
        assertDenied(run("Remove"),expectedCode,label+" Remove");
        if(["empty-units","empty-unitAttempts","incomplete-completed-run",
            "incomplete-noop-receipt","legacy-v1","legacy-v2"].includes(label)){
          assertDenied(run("Update"),expectedCode,label+" Update");
          assertDenied(run("Install"),expectedCode,label+" Install");
        }
        assert.equal(readTaskXml(),xml,label+" changed exact scheduled task XML");
        assertSnapshot(baseline,label,bytes);
        const afterTiming=readTaskTiming();
        assert.equal(afterTiming.lastUnixMs,beforeTiming.lastUnixMs,
          label+" overlapped a real scheduled wake; cannot attribute the refusal");
        assert.equal(afterTiming.state,"Ready",label+" left a running/disabled task");
        assert.ok(afterTiming.nextUnixMs>Date.now(),
          label+" ran into next due boundary; fail closed, do not overwrite uncertain journal");
      } finally {
        // Never overwrite evidence if any other writer changed this file.
        if(!fs.readFileSync(journalFile).equals(bytes)){
          assert.fail(label+" journal changed during negative probe; no implicit recovery");
        }
        fs.writeFileSync(journalFile,good);
      }
    }
    // Separate valid-journal adversarial sentinel: an incidental malformed
    // journal cannot mask the exact unexpected-entry teardown refusal.
    await quiescent();
    const sentinelBaseline=exactSnapshot();
    const sentinelXml=readTaskXml();
    const sentinel=path.join(fixture,"unknown-user-owned.txt");
    fs.writeFileSync(sentinel,"retain-unknown-artifact");
    try{
      assertDenied(run("Remove"),"acq2b_fixture_unexpected_entry","unknown file");
      assert.equal(fs.readFileSync(sentinel,"utf8"),"retain-unknown-artifact");
      assert.deepEqual(fs.readdirSync(fixture).filter(n=>n!=="unknown-user-owned.txt").sort(),
        [...sentinelBaseline.keys()].sort(),"unknown sentinel changed original inventory");
      for(const [name,bytes] of sentinelBaseline){
        assert.deepEqual(fs.readFileSync(path.join(fixture,name)),bytes,
          "unknown sentinel changed original evidence "+name);
      }
      assert.equal(readTaskXml(),sentinelXml);
    }finally{fs.unlinkSync(sentinel);}
    await quiescent();
    const malformedBaseline=exactSnapshot();
    const validBytes=malformedBaseline.get("scheduler-journal.json");
    const malformedXml=readTaskXml();
    fs.writeFileSync(journalFile,"{invalid-json");
    try{
      assertDenied(run("Remove"),"acq2b_journal_provenance_invalid","malformed JSON");
      assert.equal(fs.readFileSync(journalFile,"utf8"),"{invalid-json");
      assert.equal(readTaskXml(),malformedXml);
      assertSnapshot(malformedBaseline,"malformed JSON",Buffer.from("{invalid-json"));
    }finally{
      if(fs.readFileSync(journalFile,"utf8")!=="{invalid-json"){
        assert.fail("malformed journal changed externally; preserving evidence");
      }
      fs.writeFileSync(journalFile,validBytes);
    }
    // Hosted-only task mutation regression: must never modify production task.
    // The existing IgnoreNew/daily/liveness tests already ran on the new
    // actual WSH action before this explicitly controlled migration scenario.
    const hostTask=(verb)=>spawnSync(powershell(),[
      "-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
      "-Command",verb+"-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath '\\' | Out-Null"
    ],{cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15000});
    const escaped=(v)=>v.replace(/'/g,"''");
    const setAction=(which,corrupt=false)=>{
      const root=escaped(repoRoot);
      const script=escaped(path.join(repoRoot,"scripts/acq2b-windows/launch-contained.ps1"));
      const wrapper=escaped(path.join(repoRoot,"scripts/acq2b-windows/launch-headless.js"));
      const exe=which==="legacy"
        ? path.join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe")
        : path.join(process.env.SystemRoot,"System32","wscript.exe");
      const args=which==="legacy"
        ? '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+script+'"'
        : '//B //Nologo "'+wrapper+'"'+(corrupt?" unexpected":"");
      const cmd="$a=New-ScheduledTaskAction -Execute '"+escaped(exe)+
        "' -Argument '"+escaped(args)+"' -WorkingDirectory '"+root+
        "'; Set-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath '\\' -Action $a | Out-Null";
      return spawnSync(powershell(),["-NoProfile","-NonInteractive","-Command",cmd],{
        cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:20000
      });
    };
    assert.notEqual(run("InspectDisabledRecovery").status,0,"enabled task passed disabled recovery");
    const disabled=hostTask("Disable");
    assert.equal(disabled.status,0,disabled.stderr);
    try {
      assert.notEqual(run("Inspect").status,0,"disabled task accepted by ordinary Inspect");
      assert.notEqual(run("Update").status,0,"disabled task accepted by generic Update");
      assert.notEqual(run("Remove").status,0,"disabled task removed");
      const newRecovery=run("InspectDisabledRecovery");
      assert.equal(newRecovery.status,0,newRecovery.stderr);
      assert.equal(JSON.parse(newRecovery.stdout).status,"verified_disabled_recovery");
      const altered=setAction("headless",true);
      assert.equal(altered.status,0,altered.stderr);
      assert.notEqual(run("InspectDisabledRecovery").status,0,"tampered WSH args passed strict action identity");
      assert.notEqual(run("InspectDisabledLegacy").status,0,"tampered WSH args passed legacy identity");
      const restore=setAction("headless");
      assert.equal(restore.status,0,restore.stderr);
      assert.equal(run("InspectDisabledRecovery").status,0);

      const legacy=setAction("legacy");
      assert.equal(legacy.status,0,legacy.stderr);
      assert.notEqual(run("InspectDisabledRecovery").status,0,"legacy action passed new identity");
      const legacyInspect=run("InspectDisabledLegacy");
      assert.equal(legacyInspect.status,0,legacyInspect.stderr);
      const legacyReceipt=JSON.parse(legacyInspect.stdout);
      assert.match(legacyReceipt.taskXmlSha256,/^[a-f0-9]{64}$/);
      const journalBefore=fs.readFileSync(path.join(fixture,"scheduler-journal.json"));
      // Disabled-only migration refuses legacy impersonation before writing
      // any task action, preserving the exact operator/hosted evidence.
      const impersonated=JSON.parse(journalBefore.toString("utf8"));
      impersonated.version="scheduled-acquisition-journal-v1";
      delete impersonated.budgetWindow.lastChargeAtUnix;
      const legacyBytes=Buffer.from(JSON.stringify(impersonated)+"\n");
      fs.writeFileSync(journalFile,legacyBytes);
      try{
        const denied=runPowerShell(manager,["-Mode","MigrateDisabledHeadless",
          "-ExpectedTaskXmlSha256",legacyReceipt.taskXmlSha256]);
        assert.notEqual(denied.status,0,"legacy v1 fixture permitted mutating migration");
        assert.deepEqual(fs.readFileSync(journalFile),legacyBytes);
        assert.equal(run("InspectDisabledLegacy").status,0,"legacy-v1 refusal changed task action");
      }finally{fs.writeFileSync(journalFile,journalBefore);}
      const receiptsBefore=fs.readdirSync(fixture).filter(n=>n.startsWith("receipt-")).sort();
      const wrong=runPowerShell(manager,["-Mode","MigrateDisabledHeadless",
        "-ExpectedTaskXmlSha256","0".repeat(64)]);
      assert.notEqual(wrong.status,0,"wrong XML preflight hash mutated task");
      assert.equal(run("InspectDisabledLegacy").status,0,"failed migration modified legacy action");
      const migrated=runPowerShell(manager,["-Mode","MigrateDisabledHeadless",
        "-ExpectedTaskXmlSha256",legacyReceipt.taskXmlSha256]);
      assert.equal(migrated.status,0,migrated.stderr||migrated.stdout);
      const migration=JSON.parse(migrated.stdout);
      assert.equal(migration.status,"migrated_disabled_headless");
      assert.equal(migration.migrationOnly,true);
      assert.equal(migration.preTaskXmlSha256,legacyReceipt.taskXmlSha256);
      assert.match(migration.postTaskXmlSha256,/^[a-f0-9]{64}$/);
      assert.notEqual(migration.postTaskXmlSha256,migration.preTaskXmlSha256);
      assert.equal(run("InspectDisabledRecovery").status,0,"postmigration task did not remain disabled");
      assert.notEqual(run("InspectDisabledLegacy").status,0,"legacy task survived migration");
      assert.deepEqual(fs.readFileSync(path.join(fixture,"scheduler-journal.json")),journalBefore);
      assert.deepEqual(fs.readdirSync(fixture).filter(n=>n.startsWith("receipt-")).sort(),receiptsBefore);
      const replay=runPowerShell(manager,["-Mode","MigrateDisabledHeadless",
        "-ExpectedTaskXmlSha256",legacyReceipt.taskXmlSha256]);
      assert.notEqual(replay.status,0,"migration re-applied over new action");

      // Deterministic injected failure: no write yet means an exact legacy
      // action requires identity/journal proof but NO compensation write.
      const reset=setAction("legacy");
      assert.equal(reset.status,0,reset.stderr);
      const inspectBefore=run("InspectDisabledLegacy");
      assert.equal(inspectBefore.status,0,inspectBefore.stderr);
      const initialHash=JSON.parse(inspectBefore.stdout).taskXmlSha256;
      const journalForFaults=fs.readFileSync(path.join(fixture,"scheduler-journal.json"));
      const migrationArgs=["-Mode","MigrateDisabledHeadless",
        "-ExpectedTaskXmlSha256",initialHash];
      const beforeWrite=runPowerShell(manager,migrationArgs,{
        ...syntheticEnv,ACQ2B_CI_MIGRATION_FAIL_AT:"before-write"
      });
      assert.notEqual(beforeWrite.status,0,"pre-write injected failure accepted");
      assert.match(beforeWrite.stderr,/acq2b_migration_failed:/);
      const unchanged=run("InspectDisabledLegacy");
      assert.equal(unchanged.status,0,unchanged.stderr);
      assert.equal(JSON.parse(unchanged.stdout).taskXmlSha256,initialHash,
        "pre-write failure changed exact legacy task XML");

      // Exact intended new action + injected failure: full provenance
      // validation permits rollback to the original XML and durable journal.
      const afterWrite=runPowerShell(manager,migrationArgs,{
        ...syntheticEnv,ACQ2B_CI_MIGRATION_FAIL_AT:"after-write"
      });
      assert.notEqual(afterWrite.status,0,"post-write injected failure accepted");
      assert.match(afterWrite.stderr,/acq2b_migration_failed:/);
      const rolledBack=run("InspectDisabledLegacy");
      assert.equal(rolledBack.status,0,rolledBack.stderr);
      assert.equal(JSON.parse(rolledBack.stdout).taskXmlSha256,initialHash,
        "exact new headless action did not rollback to legacy XML");
      assert.deepEqual(fs.readFileSync(path.join(fixture,"scheduler-journal.json")),journalForFaults);

      // Adversarial concurrency: pause AFTER Set-ScheduledTask has installed
      // headless, replace ONLY the hosted synthetic action with an unexpected
      // one, then release migration into catch. Compensation must NOT overwrite
      // the substituted action, even though task remains Disabled.
      const barrier=temp(t);
      const migrating=spawn(powershell(),[
        "-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
        "-File",manager,...migrationArgs,
      ],{
        cwd:repoRoot,env:{
          ...syntheticEnv,
          ACQ2B_CI_MIGRATION_FAIL_AT:"after-write",
          ACQ2B_CI_MIGRATION_BARRIER:barrier,
        },windowsHide:true,stdio:["ignore","pipe","pipe"],
      });
      const migratingResult=new Promise((resolve,reject)=>{
        let stdout="",stderr="";
        migrating.stdout.on("data",chunk=>{stdout+=chunk;});
        migrating.stderr.on("data",chunk=>{stderr+=chunk;});
        migrating.once("error",reject);
        migrating.once("exit",code=>resolve({code,stdout,stderr}));
      });
      try {
        await waitUntil(()=>fs.existsSync(path.join(barrier,"after-write-ready")),30000);
        const unexpected=setAction("headless",true);
        assert.equal(unexpected.status,0,unexpected.stderr);
        const readExactXml=()=>{
          const r=spawnSync(powershell(),["-NoProfile","-NonInteractive",
            "-Command","Export-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle' -TaskPath '\\'"],{
            cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15000,
          });
          assert.equal(r.status,0,r.stderr);
          return r.stdout;
        };
        const foreignXml=readExactXml();
        assert.notEqual(run("InspectDisabledRecovery").status,0,
          "foreign injected action passed new disabled inspection");
        assert.notEqual(run("InspectDisabledLegacy").status,0,
          "foreign injected action passed legacy disabled inspection");
        fs.writeFileSync(path.join(barrier,"release-after-write"),"go");
        const failure=await migratingResult;
        assert.notEqual(failure.code,0,"foreign action was silently compensated");
        assert.match(failure.stderr,/acq2b_migration_recovery_required:unexpected_action/);
        assert.equal(readExactXml(),foreignXml,
          "migration rollback overwrote a foreign action/configuration");
        assert.deepEqual(fs.readFileSync(path.join(fixture,"scheduler-journal.json")),
          journalForFaults,"adversarial rollback touched durable accounting");
      }finally{
        fs.writeFileSync(path.join(barrier,"release-after-write"),"go");
        if(migrating.exitCode===null) migrating.kill();
      }
    } finally {
      // Hosted runner only: restore exact new action before enabling/teardown.
      const restore=setAction("headless");
      assert.equal(restore.status,0,restore.stderr);
      const enabled=hostTask("Enable");
      assert.equal(enabled.status,0,enabled.stderr);
    }
    assert.equal(run("Inspect").status,0,"hosted task was not restored after recovery");
    await waitUntil(()=>{
      const probe=spawnSync(powershell(),["-NoProfile","-NonInteractive","-Command",
        "(Get-ScheduledTask -TaskName 'Jarvis ACQ2B Synthetic Lifecycle').State"],{
        cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15000});
      return probe.status===0 && probe.stdout.trim()!=="Running"
        && !fs.readdirSync(fixture).some(n=>n.startsWith("active-"));
    },30000);
  }catch(error){
    primaryError=error;
    throw error;
  }finally{
    if(installed){
      const exists=run("Inspect");
      if(exists.status!==0){
        if(!primaryError) assert.fail("synthetic task disappeared before verified teardown");
      }else{
        const last=run("Remove");
        if(!primaryError){
          assert.equal(last.status,0,last.stderr||last.stdout);
          const cleaned=JSON.parse(last.stdout);
          assert.equal(cleaned.otherTaskInventoryUnchanged,true);
          assert.equal(cleaned.syntheticFixtureAbsent,true);
          assert.equal(fs.existsSync(path.join(os.tmpdir(),"jarvis-acq2b-default")),false);
          // Hosted Scheduled Task environment may select TEMP rather than
          // the spawning Node process's TMP. Neither dedicated fixture may
          // survive a successful synthetic uninstall.
          if(process.env.TEMP){
            assert.equal(fs.existsSync(path.join(process.env.TEMP,"jarvis-acq2b-default")),false,
              "Task Scheduler TEMP synthetic fixture survived Remove");
          }
          const absent=run("Inspect");
          assert.notEqual(absent.status,0,"synthetic task registration survived Remove");
        }
      }
    }
  }
});


// B4-F: Do not render child stderr/stdout, file contents, process environment,
// arbitrary error messages or paths as forensic telemetry. Only enum/boolean/
// numeric states from the CI-owned fixture and bounded process outcomes.
const B4_FORENSIC_PHASES=new Set([
  "install", "seed-worker", "seed-journal", "foreign-retired-sentinel",
  "foreign-remove-refusal", "teardown-spawn", "gate-held", "contender-spawn",
  "contender-queued", "release-gate-held", "retired", "retired-root",
  "late-worker", "release-retired", "teardown-exit", "teardown-verified",
  "queued-exit", "retirement-absent", "task-absent", "post-remove-worker",
  "cleanup-release-gate-held", "cleanup-release-retired", "cleanup-queued",
  "cleanup-teardown", "cleanup-inspect", "cleanup-remove", "unknown",
]);
const B4_KNOWN_REFUSALS=Object.freeze([
  "acq2b_retired_fixture_requires_review",
  "acq2b_fixture_unexpected_entry",
  "acq2b_task_running",
  "acq2b_closed_teardown_incomplete_task_absent",
  "acq2b_remove_unverified",
]);
function b4SafeRefusal(text) {
  if(typeof text!=="string") return null;
  return B4_KNOWN_REFUSALS.find(code=>text.includes(code))??null;
}
function b4SafeCode(code) {
  return Number.isSafeInteger(code) && code>=-1 && code<=65535 ? code : null;
}
function b4SafeSignal(signal) {
  return typeof signal==="string" && /^SIG[A-Z]{2,12}$/.test(signal) ? signal : null;
}
function b4ChildForensics(child, result, timeoutObserved=false) {
  return Object.freeze({
    spawned:!!child,
    exitCode:b4SafeCode(result?.code??child?.exitCode),
    signal:b4SafeSignal(child?.signalCode),
    killed:child?.killed===true,
    timeoutObserved:timeoutObserved===true,
    refusal:b4SafeRefusal(result?.stderr),
  });
}
function b4PathPresent(location) {
  try { return fs.existsSync(location); } catch { return null; }
}
function b4CaptureForensics({
  iteration, phase, cleanupPhase, timedOutSignal, fixture, retired, barrier,
  teardown, queued, teardownOutcome, queuedOutcome,
  seed, late, after, cleanupInspect, cleanupRemove, bodyRemoveRefusal,
}) {
  const safePhase=value=>B4_FORENSIC_PHASES.has(value)?value:"unknown";
  const paths=Object.freeze({
    expectedFixture:b4PathPresent(fixture),
    retiredFixture:b4PathPresent(retired),
    originalGuard:b4PathPresent(path.join(fixture,".lifecycle-guard")),
    retiredGuard:b4PathPresent(path.join(retired,".lifecycle-guard")),
    gateHeld:b4PathPresent(path.join(barrier,"gate-held")),
    contenderQueued:b4PathPresent(path.join(barrier,"contender-queued")),
    retiredSignal:b4PathPresent(path.join(barrier,"retired")),
    releaseGateHeld:b4PathPresent(path.join(barrier,"release-gate-held")),
    releaseRetired:b4PathPresent(path.join(barrier,"release-retired")),
  });
  return Object.freeze({
    version:"acq2b-b4-forensic-v1",
    iteration:iteration===0||iteration===1?iteration:null,
    phase:safePhase(phase),
    cleanupPhase:safePhase(cleanupPhase),
    timedOutSignal:safePhase(timedOutSignal??"unknown"),
    paths,
    taskInspect:Object.freeze({
      attempted:cleanupInspect!==null,
      exitCode:b4SafeCode(cleanupInspect?.status),
      timedOut:cleanupInspect?.error?.code==="ETIMEDOUT",
      refusal:b4SafeRefusal(cleanupInspect?.stderr),
    }),
    processes:Object.freeze({
      teardown:b4ChildForensics(teardown,teardownOutcome),
      queued:b4ChildForensics(queued,queuedOutcome),
      seed:Object.freeze({exitCode:b4SafeCode(seed?.status),timedOut:seed?.error?.code==="ETIMEDOUT"}),
      late:Object.freeze({exitCode:b4SafeCode(late?.status),timedOut:late?.error?.code==="ETIMEDOUT"}),
      postRemove:Object.freeze({exitCode:b4SafeCode(after?.status),timedOut:after?.error?.code==="ETIMEDOUT"}),
    }),
    remove:Object.freeze({
      bodyRefusal:b4SafeRefusal(bodyRemoveRefusal?.stderr),
      cleanupAttempted:cleanupRemove!==null,
      cleanupExitCode:b4SafeCode(cleanupRemove?.status),
      cleanupTimedOut:cleanupRemove?.error?.code==="ETIMEDOUT",
      cleanupRefusal:b4SafeRefusal(cleanupRemove?.stderr),
    }),
  });
}
// The actual assertion/transport Error references remain in .errors, ordered
// primary body failure first, then ALL cleanup failures in encounter order.
// An unsafe cleanup-only run is still RED, never silently converted to PASS.
function b4PreserveFailures(bodyError, cleanupErrors, forensic) {
  if(bodyError===null && cleanupErrors.length===0) return null;
  const errors=bodyError===null?[...cleanupErrors]:[bodyError,...cleanupErrors];
  const serialized=JSON.stringify(forensic);
  // This must never be allowed to replace the original failure, even if
  // future instrumentation accidentally expands the record.
  const bounded=serialized.length<=2048?serialized:
    '{"version":"acq2b-b4-forensic-v1","truncated":true}';
  const result=new AggregateError(errors,
    "B4 lifecycle failure; primary="+(bodyError===null?"cleanup":"body")+
    "; cleanupFailures="+cleanupErrors.length+"; forensic="+bounded,
    {cause:errors[0]});
  result.name="B4ForensicFailure";
  Object.defineProperty(result,"forensic",{value:forensic,enumerable:false});
  return result;
}

test("B4-F primary body error and secondary cleanup error remain distinct, ordered, and failing",t=>{
  const dir=temp(t);
  const body=new Error("body-contender-signal-timeout private-token");
  const cleanup=new Error("cleanup-retired-fixture-refused private-token");
  const forensic=b4CaptureForensics({
    iteration:1,phase:"contender-queued",cleanupPhase:"cleanup-remove",
    timedOutSignal:"contender-queued",fixture:path.join(dir,"synthetic"),
    retired:path.join(dir,"synthetic.retiring"),barrier:dir,
    teardown:null,queued:null,teardownOutcome:null,queuedOutcome:null,
    seed:{status:0},late:null,after:null,
    cleanupInspect:{status:0},
    cleanupRemove:{status:1,stderr:"acq2b_retired_fixture_requires_review secret=password"},
    bodyRemoveRefusal:null,
  });
  const failed=b4PreserveFailures(body,[cleanup],forensic);
  assert.ok(failed instanceof AggregateError);
  assert.equal(failed.cause,body);
  assert.deepEqual(failed.errors,[body,cleanup]);
  assert.match(failed.message,/primary=body; cleanupFailures=1/);
  assert.match(failed.message,/acq2b_retired_fixture_requires_review/);
  assert.equal(failed.forensic.timedOutSignal,"contender-queued");
  assert.ok(failed.message.length<2400);
  assert.doesNotMatch(failed.message,/private-token|password|secret=/);
  assert.throws(()=>{throw failed;},e=>e===failed);
});
test("B4-F cleanup-only refusal is the primary failing Error, not a pass",t=>{
  const dir=temp(t),cleanup=new Error("cleanup failed");
  const forensic=b4CaptureForensics({
    iteration:0,phase:"task-absent",cleanupPhase:"cleanup-remove",
    fixture:path.join(dir,"fixture"),retired:path.join(dir,"fixture.retiring"),barrier:dir,
    teardown:null,queued:null,teardownOutcome:null,queuedOutcome:null,
    seed:null,late:null,after:null,cleanupInspect:{status:0},
    cleanupRemove:{status:1,stderr:"acq2b_retired_fixture_requires_review"},
    bodyRemoveRefusal:null,
  });
  const failed=b4PreserveFailures(null,[cleanup],forensic);
  assert.deepEqual(failed.errors,[cleanup]);
  assert.equal(failed.cause,cleanup);
  assert.match(failed.message,/primary=cleanup; cleanupFailures=1/);
  assert.equal(failed.forensic.remove.cleanupExitCode,1);
  assert.equal(failed.forensic.paths.retiredFixture,false);
});
test("B4-F normal body and verified cleanup preserve green result",()=>{
  assert.equal(b4PreserveFailures(null,[],Object.freeze({
    version:"acq2b-b4-forensic-v1",
  })),null);
});
test("B4-F forensic envelope is fixed, enum-clamped, secret-free, and bounded",t=>{
  const dir=temp(t),sensitive="Bearer-DO-NOT-LOG"+("x".repeat(20000));
  const record=b4CaptureForensics({
    iteration:999,phase:sensitive,cleanupPhase:sensitive,
    timedOutSignal:sensitive,fixture:path.join(dir,"synthetic"),
    retired:path.join(dir,"synthetic.retiring"),barrier:dir,
    teardown:{exitCode:0,signalCode:sensitive,killed:true},
    queued:{exitCode:null,signalCode:sensitive,killed:false},
    teardownOutcome:{code:80000,stderr:sensitive},
    queuedOutcome:{code:-500,stderr:sensitive},
    seed:{status:0,error:{code:"ETIMEDOUT"}},late:{status:null},after:null,
    cleanupInspect:{status:1,stderr:sensitive},
    cleanupRemove:{status:1,stderr:sensitive},
    bodyRemoveRefusal:{stderr:sensitive},
  });
  assert.ok(Object.isFrozen(record));
  assert.equal(record.iteration,null);
  assert.equal(record.phase,"unknown");
  assert.equal(record.cleanupPhase,"unknown");
  assert.equal(record.timedOutSignal,"unknown");
  assert.equal(record.processes.teardown.signal,null);
  assert.equal(record.processes.teardown.exitCode,null);
  assert.equal(record.processes.queued.exitCode,null);
  assert.equal(record.processes.seed.timedOut,true);
  assert.equal(record.remove.cleanupRefusal,null);
  assert.deepEqual(Object.keys(record.paths),[
    "expectedFixture","retiredFixture","originalGuard","retiredGuard",
    "gateHeld","contenderQueued","retiredSignal","releaseGateHeld","releaseRetired",
  ]);
  const failure=b4PreserveFailures(new Error("raw secret"),[],record);
  assert.ok(failure.message.length<2400);
  assert.doesNotMatch(failure.message,/Bearer-DO-NOT-LOG|raw secret/);
  assert.ok(!JSON.stringify(record).includes(sensitive));
  assert.equal(failure.errors.length,1);
});

test("B4: queued and late manual wakes cannot enter an atomically retired Windows fixture",
  {skip:hostedLifecycleSkip()},async(t)=>{
  if(process.env.RUNNER_ENVIRONMENT!=="github-hosted") return;
  const fixture=path.join(os.tmpdir(),"jarvis-acq2b-default");
  const retired=fixture+".retiring";
  const worker=path.join(repoRoot,"jarvis-core/src/cli/scheduled-acquisition-windows-worker.js");
  const run=(mode)=>runPowerShell(manager,["-Mode",mode]);
  const exitOf=(child)=>new Promise((resolve,reject)=>{
    let stderr="", stdout="";
    child.stderr.on("data",data=>{stderr+=data;});
    child.stdout.on("data",data=>{stdout+=data;});
    child.once("error",reject);
    child.once("exit",code=>resolve({code,stderr,stdout}));
  });
  for(let iteration=0;iteration<2;iteration++){
    const barrier=temp(t);
    let installed=false, teardown=null, queued=null;
    let bodyError=null, phase="install", cleanupPhase="unknown", timedOutSignal=null;
    const cleanupErrors=[];
    let teardownOutcome=null, queuedOutcome=null, seed=null, late=null, after=null;
    let cleanupInspect=null, cleanupRemove=null, bodyRemoveRefusal=null;
    const waitB4Signal=async(signal,predicate)=>{
      phase=signal;
      try { await waitUntil(predicate,15000); }
      catch(error) {
        if(error?.message==="timed out waiting for synthetic lifecycle signal") timedOutSignal=signal;
        throw error;
      }
    };
    try {
      const initial=run("Install");
      assert.equal(initial.status,0,initial.stderr);
      installed=true;
      phase="seed-worker";
      const journal=path.join(fixture,"scheduler-journal.json");
      seed=spawnSync(process.execPath,[worker,"--fixture-root",fixture,"--mode","fresh"],{
        cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15000,
      });
      assert.equal(seed.status,0,seed.stderr);
      phase="seed-journal";
      const journalBefore=fs.readFileSync(journal);
      // Ambiguous retired-state provenance refuses Remove without unregistering
      // or touching the durable scheduler journal.
      if(iteration===0){
        phase="foreign-retired-sentinel";
        fs.mkdirSync(retired);
        phase="foreign-remove-refusal";
        const refused=run("Remove");
        bodyRemoveRefusal=refused;
        assert.notEqual(refused.status,0,"foreign retirement path was accepted");
        assert.equal(run("Inspect").status,0);
        assert.deepEqual(fs.readFileSync(journal),journalBefore);
        fs.rmdirSync(retired);
      }
      phase="teardown-spawn";
      teardown=spawn(powershell(),[
        "-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
        "-File",manager,"-Mode","Remove",
      ],{cwd:repoRoot,env:{...syntheticEnv,ACQ2B_CI_TEARDOWN_BARRIER:barrier},
        windowsHide:true,stdio:["ignore","pipe","pipe"]});
      const result=exitOf(teardown).then(outcome=>{
        teardownOutcome=outcome;return outcome;
      });
      await waitB4Signal("gate-held",()=>fs.existsSync(path.join(barrier,"gate-held")));
      assert.ok(fs.existsSync(path.join(fixture,".lifecycle-guard")));
      phase="contender-spawn";
      queued=spawn(process.execPath,[worker,"--fixture-root",fixture,"--mode","fresh"],{
        cwd:repoRoot,env:{...syntheticEnv,ACQ2B_CI_MUTEX_CONTENDER_DIR:barrier},
        windowsHide:true,stdio:["ignore","pipe","pipe"]});
      const queuedResult=exitOf(queued).then(outcome=>{
        queuedOutcome=outcome;return outcome;
      });
      // A real worker has observed the occupied lifecycle gate. No guessed
      // scheduler timing or sleep-based race injection is used here.
      await waitB4Signal("contender-queued",()=>fs.existsSync(path.join(barrier,"contender-queued")));
      phase="release-gate-held";
      fs.writeFileSync(path.join(barrier,"release-gate-held"),"go");
      await waitB4Signal("retired",()=>fs.existsSync(path.join(barrier,"retired")));
      phase="retired-root";
      assert.equal(fs.existsSync(fixture),false,"admission root still exists after retirement");
      assert.ok(fs.existsSync(path.join(retired,".lifecycle-guard")));
      // A new manual wake after retirement cannot recreate the old root.
      phase="late-worker";
      late=spawnSync(process.execPath,[worker,"--fixture-root",fixture,"--mode","fresh"],{
        cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15000,
      });
      assert.notEqual(late.status,0,"late worker entered a retired installation");
      assert.equal(fs.existsSync(fixture),false);
      phase="release-retired";
      fs.writeFileSync(path.join(barrier,"release-retired"),"go");
      phase="teardown-exit";
      const removed=await result;
      assert.equal(removed.code,0,removed.stderr);
      phase="teardown-verified";
      const outcome=JSON.parse(removed.stdout.trim());
      assert.equal(outcome.status,"removed");
      assert.equal(outcome.otherTaskInventoryUnchanged,true);
      assert.equal(outcome.syntheticFixtureAbsent,true);
      installed=false;
      phase="queued-exit";
      const loser=await queuedResult;
      assert.notEqual(loser.code,0,"queued worker entered during fixture retirement");
      assert.equal(fs.existsSync(fixture),false);
      assert.equal(fs.existsSync(retired),false);
      phase="task-absent";
      assert.notEqual(run("Inspect").status,0,"Task Scheduler registration survived retirement");
      // A worker launched after complete teardown also fails closed.
      phase="post-remove-worker";
      after=spawnSync(process.execPath,[worker,"--fixture-root",fixture,"--mode","fresh"],{
        cwd:repoRoot,env:syntheticEnv,encoding:"utf8",windowsHide:true,timeout:15000,
      });
      assert.notEqual(after.status,0);
      assert.equal(fs.existsSync(fixture),false);
    } catch(error) {
      bodyError=error;
    } finally {
      // Every step is attempted separately. None can mask the earlier body
      // error, and any cleanup failure also makes this test RED. Only gates
      // owned by this CI test are released; uncertain retired roots stay.
      const cleanupStep=(name,action)=>{
        cleanupPhase=name;
        try { action(); } catch(error) { cleanupErrors.push(error); }
      };
      cleanupStep("cleanup-release-gate-held",()=>{
        fs.writeFileSync(path.join(barrier,"release-gate-held"),"go");
      });
      cleanupStep("cleanup-release-retired",()=>{
        fs.writeFileSync(path.join(barrier,"release-retired"),"go");
      });
      cleanupStep("cleanup-queued",()=>{
        if(queued && queued.exitCode===null) queued.kill();
      });
      cleanupStep("cleanup-teardown",()=>{
        if(teardown && teardown.exitCode===null) teardown.kill();
      });
      if(installed) {
        cleanupStep("cleanup-inspect",()=>{
          cleanupInspect=run("Inspect");
          assert.equal(cleanupInspect.status,0,
            "B4 synthetic task not safely inspectable before teardown");
        });
        if(cleanupInspect?.status===0) {
          cleanupStep("cleanup-remove",()=>{
            cleanupRemove=run("Remove");
            assert.equal(cleanupRemove.status,0,cleanupRemove.stderr);
          });
        }
      }
    }
    const forensic=b4CaptureForensics({
      iteration,phase,cleanupPhase,timedOutSignal,fixture,retired,barrier,
      teardown,queued,teardownOutcome,queuedOutcome,
      seed,late,after,cleanupInspect,cleanupRemove,bodyRemoveRefusal,
    });
    const failed=b4PreserveFailures(bodyError,cleanupErrors,forensic);
    if(failed) throw failed;
  }
});
