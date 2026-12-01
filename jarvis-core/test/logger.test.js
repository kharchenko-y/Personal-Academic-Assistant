import assert from "node:assert/strict";
import test from "node:test";
import { createLogger } from "../src/logger.js";

test("structured logs redact secret fields, exact secrets and URL tokens", () => {
  const lines = [];
  const logger = createLogger({
    sink: (line) => lines.push(line),
    secrets: ["super-secret-value"],
  });
  logger.info("test", {
    token: "super-secret-value",
    message: "value super-secret-value",
    url: "https://example.test/file?token=abcdef&x=1",
  });
  const output = lines.join("\n");
  assert.equal(output.includes("super-secret-value"), false);
  assert.equal(output.includes("token=abcdef"), false);
  assert.equal(JSON.parse(lines[0]).token, "[REDACTED]");
});

