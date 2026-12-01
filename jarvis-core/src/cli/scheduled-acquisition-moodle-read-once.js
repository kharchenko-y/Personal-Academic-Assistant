#!/usr/bin/env node
/** Offline fixture only. NO production credential resolution, network or task path. */
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createOfflineTrustedMoodleSession, runOfflineTrustedMoodleReadOnce } from "../academic/scheduled-acquisition-moodle-trusted-cycle.js";
import { disposeTrustedMoodleDisposableWorkspace } from "../academic/scheduled-acquisition-journal.js";

export async function main(args=process.argv.slice(2)) {
  if(process.env.JARVIS_OPERATION_MODE!=="halt"||process.env.JARVIS_ALLOW_NETWORK!=="false"||
    args.length!==1||args[0]!=="--offline-fixture") {
    return Object.freeze({simulationOnly:true,trust:"simulation_only",status:"blocked",reason:"fixture_only_no_live_authority"});
  }
  let session;
  try{
    session=createOfflineTrustedMoodleSession();
    const result=await runOfflineTrustedMoodleReadOnce({session});
    return Object.freeze({simulationOnly:true,trust:"simulation_only",status:result.status,
      reason:result.reason??null,httpAttempts:result.httpAttempts,oauthAttempts:0});
  }catch{
    return Object.freeze({simulationOnly:true,trust:"simulation_only",status:"recovery_required",reason:"fixture_failed"});
  }finally{if(session)disposeTrustedMoodleDisposableWorkspace(session);}
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const result=await main();
  process.stdout.write(JSON.stringify(result)+"\n");
  if(result.status==="blocked"||result.status==="recovery_required")process.exitCode=2;
}
