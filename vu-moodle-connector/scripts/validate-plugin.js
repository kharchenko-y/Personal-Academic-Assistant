import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";

const requiredFiles = [
  ".codex-plugin/plugin.json",
  ".env.example",
  ".gitignore",
  "README.md",
  "package-lock.json",
  "package.json",
  "src/moodle-client.js",
  "src/server.js",
];

await Promise.all(requiredFiles.map((file) => access(file)));

const [manifest, packageJson, packageLock, gitignore] = await Promise.all([
  json(".codex-plugin/plugin.json"),
  json("package.json"),
  json("package-lock.json"),
  readFile(".gitignore", "utf8"),
]);

assert.match(packageJson.version, /^\d+\.\d+\.\d+$/, "package version must use semantic versioning");
assert.equal(manifest.version, packageJson.version, "plugin and package versions must match");
assert.equal(packageLock.version, packageJson.version, "lockfile and package versions must match");
assert.equal(packageLock.packages?.[""]?.version, packageJson.version, "root lockfile package version must match");
assert.equal(manifest.name, packageJson.name.replace(/-connector$/, ""), "plugin name must match the package identity");
assert.deepEqual(manifest.interface?.capabilities, ["Read"], "plugin must expose only the Read capability");
assert.ok(manifest.interface?.defaultPrompt?.length > 0, "plugin must include at least one default prompt");
assert.match(gitignore, /(^|\r?\n)\.env($|\r?\n)/, ".env must be excluded from the archive and version control");

const forbiddenMoodleVerbs = /(?:^|_)(?:add|create|delete|grade|save|send|submit|unenrol|update|upload)(?:_|$)/i;
const verifiedReadOnlyNameExceptions = new Set([
  // Moodle declares this function as type "read" and includes it in the official mobile service.
  "gradereport_user_get_grade_items",
  // Despite its name, Moodle declares this course change query as type "read".
  "core_course_get_updates_since",
]);
for (const functionName of READ_ONLY_FUNCTIONS) {
  if (!verifiedReadOnlyNameExceptions.has(functionName)) {
    assert.doesNotMatch(functionName, forbiddenMoodleVerbs, `write-like Moodle function is not allowed: ${functionName}`);
  }
}

console.log(`Plugin structure valid: ${manifest.name} ${manifest.version}, ${READ_ONLY_FUNCTIONS.size} read-only Moodle functions.`);

async function json(file) {
  return JSON.parse(await readFile(file, "utf8"));
}
