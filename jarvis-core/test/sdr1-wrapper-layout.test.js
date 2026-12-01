// SDR-1 task wrapper layout (release folder, H1.3). Windows only; a stub stands in for
// node.exe and records the arguments it receives. No provider, no real state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const wrapper = fileURLToPath(new URL("../../scripts/sdr1/run-sdr1-refresh.cmd", import.meta.url));
const skip = process.platform !== "win32" ? "Windows cmd wrapper" : false;

function stubNode(dir) {
  const record = path.join(dir, "args.txt");
  const stub = path.join(dir, "stub-node.cmd");
  fs.writeFileSync(stub, `@echo off\r\n>"${record}" echo %*\r\necho {"stub":true}\r\nexit /b 0\r\n`);
  return { stub, record };
}

function runWrapper(args) {
  return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", wrapper, ...args], {
    encoding: "utf8",
    windowsVerbatimArguments: false,
    env: { ...process.env, JARVIS_OPERATION_MODE: "halt", JARVIS_ALLOW_NETWORK: "false" },
  });
}

test("SDR-1 wrapper: explicit state dir and Moodle env keep everything outside the code folder", { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sdr1-wrap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { stub, record } = stubNode(dir);
  const state = path.join(dir, "state");
  const moodleEnv = path.join(dir, "moodle.env");
  const result = runWrapper([stub, path.join(dir, "db.sqlite"), path.join(dir, "creds"), state, moodleEnv]);
  assert.equal(result.status, 0, result.stderr);
  const args = fs.readFileSync(record, "utf8");
  assert.match(args, /run-sdr1-supervised-refresh\.js/);
  assert.ok(args.includes(`--state-dir "${state}"`), args);
  assert.ok(args.includes(`--moodle-env "${moodleEnv}"`), args);
  assert.ok(args.includes(`--calendar-env "${path.join(dir, "creds")}\\google-calendar.env"`), args);
  assert.ok(fs.existsSync(path.join(state, "last-stdout.json")), "stdout is captured in the state dir");
  assert.equal(fs.readFileSync(path.join(state, "last-stdout.json"), "utf8").trim(), "{\"stub\":true}");
});

test("SDR-1 wrapper: a state dir without a Moodle env file is refused", { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sdr1-wrap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { stub, record } = stubNode(dir);
  const result = runWrapper([stub, path.join(dir, "db.sqlite"), path.join(dir, "creds"), path.join(dir, "state")]);
  assert.equal(result.status, 64);
  assert.equal(fs.existsSync(record), false, "node is never started");
});

test("SDR-1 wrapper: missing required arguments are refused", { skip }, () => {
  assert.equal(runWrapper([]).status, 64);
  assert.equal(runWrapper(["node.exe"]).status, 64);
});

test("SDR-1 wrapper: an optional publication root is passed through only when given (#181)", { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sdr1-wrap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { stub, record } = stubNode(dir);
  const state = path.join(dir, "state");
  const moodleEnv = path.join(dir, "moodle.env");
  const root = path.join(dir, "pub root with spaces");
  const withRoot = runWrapper([stub, path.join(dir, "db.sqlite"), path.join(dir, "creds"), state, moodleEnv, root]);
  assert.equal(withRoot.status, 0, withRoot.stderr);
  assert.ok(fs.readFileSync(record, "utf8").includes(`--generation-publication-root "${root}"`));
  const without = runWrapper([stub, path.join(dir, "db.sqlite"), path.join(dir, "creds"), state, moodleEnv]);
  assert.equal(without.status, 0, without.stderr);
  assert.equal(fs.readFileSync(record, "utf8").includes("--generation-publication-root"), false, "off unless given");
});
