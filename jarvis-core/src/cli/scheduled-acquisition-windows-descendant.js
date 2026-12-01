// Fixed synthetic process-tree fixture; never uses providers, credentials or external services.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { assertAcq2bOfflineBoundary } from "../academic/scheduled-acquisition-windows-task.js";

export function runSyntheticDescendant({
  env = process.env,
  argv = process.argv.slice(2),
} = {}) {
  assertAcq2bOfflineBoundary(env);
  if (!Array.isArray(argv) || (argv.length !== 0 && !(argv.length === 1 && argv[0] === "--grandchild"))) {
    throw new Error("acq2b_descendant_args_invalid");
  }
  const root = env.ACQ2B_SYNTH_HEARTBEAT_DIR;
  if (typeof root !== "string" || !path.isAbsolute(root) || root.length > 4096) {
    throw new Error("acq2b_heartbeat_path_invalid");
  }
  const resolved = path.resolve(root);
  const rel = path.relative(path.resolve(os.tmpdir()), resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)
    || !path.basename(resolved).startsWith("jarvis-acq2b-")) {
    throw new Error("acq2b_heartbeat_path_invalid");
  }
  fs.mkdirSync(resolved, { recursive: true });
  const isGrandchild = argv[0] === "--grandchild";
  if (!isGrandchild) {
    const child = spawn(process.execPath, [path.resolve(process.argv[1]), "--grandchild"], {
      stdio: "ignore", windowsHide: true, shell: false, env,
    });
    child.on("error", () => { process.exitCode = 2; });
    if (env.ACQ2B_SYNTH_PARENT_EXIT === "1") {
      setTimeout(() => process.exit(0), 450);
    }
  }
  const name = isGrandchild ? "grandchild" : "child";
  const beat = path.join(resolved, name + ".heartbeat");
  setInterval(() => {
    fs.appendFileSync(beat, String(Date.now()) + "\n", { encoding: "utf8" });
  }, 100);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { runSyntheticDescendant(); }
  catch (error) {
    process.stderr.write(JSON.stringify({status:"failed",code: /^acq2b_[a-z_]+$/.test(error.message)?error.message:"acq2b_descendant_failed"})+"\n");
    process.exitCode=1;
  }
}
