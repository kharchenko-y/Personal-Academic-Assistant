import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAcademicBrief } from "../jarvis-core/src/academic/brief.js";
import { renderAcademicBriefText } from "../jarvis-core/src/academic/brief-text.js";
import { runIngestion } from "../jarvis-core/src/ingest.js";
import { verifyReplay } from "../jarvis-core/src/replay.js";
import { openStore } from "../jarvis-core/src/store.js";

const now = new Date("2030-01-15T10:00:00Z");
const nowUnix = now.getTime() / 1000;
const course = { id: 1, name: "Synthetic Systems Course" };
const assignment = {
  id: 1,
  courseId: course.id,
  courseName: course.name,
  name: "Trace a failed refresh",
  dueUnix: nowUnix + 86_400,
};
const submission = { assignmentId: assignment.id, completionState: "not_submitted" };
const fixtures = {
  courses: ["academic_course", [course]],
  assignments: ["academic_assignment", [assignment]],
  submissions: ["academic_submission_state", [submission]],
  quizzes: ["academic_quiz", []],
};
const identity = { sourceType: "fixture", sourceAccount: "synthetic.example.test" };
const logger = { info() {}, warn() {}, error() {} };
const temp = mkdtempSync(join(tmpdir(), "jarvis-academic-example-"));
const dbPath = join(temp, "state.sqlite");
let store;

try {
  store = openStore(dbPath);
  for (const [scope, [entityType, payloads]] of Object.entries(fixtures)) {
    const items = payloads.map((payload, index) => ({
      entityType, entityKey: String(index + 1), payload, evidence: { origin: "synthetic" },
    }));
    await runIngestion({
      store,
      scope,
      logger,
      now: () => now,
      config: { operationMode: "read_only", allowNetwork: false },
      adapter: { ...identity, readOnly: true, read: async () => ({ complete: true, items }) },
    });
  }

  const records = {};
  const projections = {};
  const checkpoints = {};
  for (const [scope, [entityType]] of Object.entries(fixtures)) {
    const query = { ...identity, scope };
    records[scope === "submissions" ? "submissionStates" : scope] =
      store.getCurrentEntities({ ...query, entityType }).map(({ payload }) => payload);
    projections[scope] = store.getProjectionScope(query);
    checkpoints[scope] = store.getCheckpoint(query);
  }
  const brief = buildAcademicBrief({ ...records, projections, checkpoints, nowUnix, horizonDays: 14 });
  store.close();
  store = undefined;

  const replay = verifyReplay(dbPath);
  if (!replay.matched) throw new Error("The synthetic database did not pass replay verification");
  process.stdout.write("Synthetic fixture | Replay verified\n\n");
  process.stdout.write(renderAcademicBriefText(brief));
} finally {
  store?.close();
  rmSync(temp, { recursive: true, force: true });
}
