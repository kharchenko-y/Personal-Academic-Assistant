import assert from "node:assert/strict";
import test from "node:test";
import { buildLocalAcademicReadModel } from "../src/academic/local-read-model.js";

const nowUnix = 2_000_000_000;
const freshIso = new Date((nowUnix - 60) * 1000).toISOString();

function storeFixture() {
  const payloads = {
    academic_course: [{ id: 1, name: "Course", endUnix: null }],
    academic_assignment: [{ id: 10, courseId: 1, courseName: "Course", name: "Task", dueUnix: nowUnix + 86_400 }],
    academic_submission_state: [{ assignmentId: 10, completionState: "not_submitted", providerStatus: "new" }],
    academic_quiz: [],
    academic_activity_completion: [],
    academic_announcement: [],
    academic_course_update: [],
    academic_course_update_gap: [],
    source_capability_snapshot: [{
      capabilities: {
        courses: { status: "available", missing_functions: [] },
        assignments: { status: "available", missing_functions: [] },
        assignment_status: { status: "available", missing_functions: [] },
        quizzes: { status: "available", missing_functions: [] },
        grades: { status: "available", missing_functions: [] },
        activity_completion: { status: "available", missing_functions: [] },
        announcements: { status: "available", missing_functions: [] },
        course_updates: { status: "available", missing_functions: [] },
        upcoming: { status: "unavailable", missing_functions: ["core_calendar_get_calendar_upcoming"] },
      },
    }],
  };

  return {
    getProjectionScope() {
      return { status: "verified", updatedAt: freshIso };
    },
    getCheckpoint() {
      return { updatedAt: freshIso };
    },
    getCurrentEntities({ entityType }) {
      return (payloads[entityType] || []).map((payload, index) => ({
        entityKey: String(index + 1),
        payload,
        evidence: {},
      }));
    },
    getLatestRunForScope({ scope }) {
      if (scope === "active_grade_items") {
        return {
          id: "grade-denied",
          status: "failed",
          startedAt: freshIso,
          finishedAt: freshIso,
          errorCode: "nopermissions",
        };
      }
      return {
        id: `verified-${scope}`,
        status: "verified",
        startedAt: freshIso,
        finishedAt: freshIso,
        errorCode: null,
      };
    },
  };
}

test("local read model produces one coherent offline brief, freshness view, capability view and shadow plan", () => {
  const model = buildLocalAcademicReadModel({
    store: storeFixture(),
    account: "emokymai.vu.lt",
    nowUnix,
    horizonDays: 14,
  });

  assert.equal(model.freshness.state, "fresh");
  assert.equal(model.brief.freshness, "fresh");
  assert.equal(model.brief.summary.actionRequired, 1);
  assert.equal(model.brief.coverage.calendar, "unavailable");
  assert.equal(model.brief.coverage.grades, "runtime_denied");
  assert.equal(model.effectiveCapabilities.grades.effectiveStatus, "runtime_denied");
  assert.equal(model.effectiveCapabilities.upcoming.effectiveStatus, "unavailable");
  assert.equal(model.shadowPlan.executionAuthorized, false);
  assert.equal(model.shadowPlan.summary.refreshNow, 0);
  assert.equal(model.shadowPlan.steps.every((step) => step.decision === "skip"), true);
  assert.equal(model.shadowPlan.blockedCapabilities.some((item) => item.capability === "grades"), true);
  assert.equal(model.shadowPlan.blockedCapabilities.some((item) => item.capability === "upcoming"), true);
});
