import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

for (const relative of [
  "../src/cli/ingest-local-email-semantic-reviews.js",
  "../src/cli/current-email-semantic-review-status.js",
]) {
  test(`syntax checks ${relative}`, () => {
    const filePath = fileURLToPath(new URL(relative, import.meta.url));
    const result = spawnSync(process.execPath, ["--check", filePath], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
}
