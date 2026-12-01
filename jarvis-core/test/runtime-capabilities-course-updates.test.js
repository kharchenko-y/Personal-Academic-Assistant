import assert from "node:assert/strict";
import test from "node:test";
import { getRuntimeCapabilityEvidence } from "../src/runtime-capabilities.js";

test("course updates use the rolling recent-course-updates runtime scope", () => {
  const runtime = getRuntimeCapabilityEvidence({
    store: { getLatestRunForScope: () => null },
    sourceAccount: "emokymai.vu.lt",
    capability: "course_updates",
  });
  assert.equal(runtime.scope, "recent_course_updates");
  assert.equal(runtime.status, "unproven");
});
