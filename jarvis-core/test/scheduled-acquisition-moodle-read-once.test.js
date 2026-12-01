import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { main } from "../src/cli/scheduled-acquisition-moodle-read-once.js";

process.env.JARVIS_OPERATION_MODE="halt";
process.env.JARVIS_ALLOW_NETWORK="false";
test("CLI default is blocked; paths, live URL, credentials and unknown options are never accepted",async()=>{
  for(const args of [[],["--live"],["--offline-fixture","--db=/var/data/production.sqlite"],
    ["--token=secret"],["--host=https://real.example"]]){
    const r=await main(args);
    assert.deepEqual(r,{simulationOnly:true,trust:"simulation_only",status:"blocked",reason:"fixture_only_no_live_authority"});
  }
});
test("CLI one-shot disposable fixture is explicitly simulation_only",async()=>{
  const r=await main(["--offline-fixture"]);
  assert.equal(r.status,"completed");
  assert.equal(r.simulationOnly,true);
  assert.equal(r.trust,"simulation_only");
  assert.equal(r.httpAttempts,1);
  assert.equal(r.oauthAttempts,0);
});
test("standalone node CLI exit codes and JSON are bounded",()=>{
  const cli=fileURLToPath(new URL("../src/cli/scheduled-acquisition-moodle-read-once.js",import.meta.url));
  for(const [args,exit] of [[[],2],[["--offline-fixture"],0]]){
    const r=spawnSync(process.execPath,[cli,...args],{encoding:"utf8",timeout:15000,
      env:{...process.env,JARVIS_OPERATION_MODE:"halt",JARVIS_ALLOW_NETWORK:"false"}});
    assert.equal(r.status,exit,`stderr: ${r.stderr}`);
    const o=JSON.parse(r.stdout.trim());
    assert.equal(o.simulationOnly,true);
    assert.equal(o.trust,"simulation_only");
    assert.doesNotMatch(r.stdout,/wstoken|T4A1_OFFLINE_DUMMY|https:\/\/moodle.invalid/i);
  }
});
test("CLI cannot be enabled by network=true, even in fixture mode",async()=>{
  const prev=process.env.JARVIS_ALLOW_NETWORK;
  process.env.JARVIS_ALLOW_NETWORK="true";
  try{assert.equal((await main(["--offline-fixture"])).status,"blocked");}
  finally{process.env.JARVIS_ALLOW_NETWORK=prev;}
});
