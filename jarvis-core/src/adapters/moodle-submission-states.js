// Bounded provider load: one status read per submittable assignment, at most
// 5 concurrent. 50 was exceeded by a real course load (51 on 2026-11-12) and
// failed every scheduled refresh; 200 keeps the bound with headroom.
const MAX_ASSIGNMENTS = 200;
const DEFAULT_CONCURRENCY = 3;

export function createMoodleSubmissionStatesAdapter({
  client,
  account,
  assignments,
  now = Date.now,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  if (!client || typeof client.getAssignmentStatus !== "function") {
    throw new TypeError("Moodle client with assignment status reads is required");
  }
  if (!account) throw new TypeError("Moodle account identifier is required");
  if (!Array.isArray(assignments)) throw new TypeError("Verified assignment projection is required");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) {
    throw new RangeError("Submission status concurrency must be between 1 and 5");
  }

  const submittable = assignments
    .filter((assignment) => assignment?.noSubmissions !== true)
    .map((assignment) => ({
      id: Number(assignment.id),
      courseId: assignment.courseId ?? null,
      courseName: assignment.courseName || "",
      name: assignment.name || "",
    }));
  if (submittable.length > MAX_ASSIGNMENTS) throw new RangeError(`Submission status refresh is limited to ${MAX_ASSIGNMENTS} assignments`);
  if (submittable.some((assignment) => !Number.isInteger(assignment.id) || assignment.id <= 0)) {
    throw new TypeError("Assignment projection contains an invalid provider id");
  }

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      const payloads = await mapLimit(submittable, concurrency, async (assignment) => ({
        assignment,
        payload: await client.getAssignmentStatus(assignment.id),
      }));
      return {
        complete: true,
        cursor: {
          observed_unix: observedUnix,
          assignment_ids: submittable.map((assignment) => assignment.id),
          source_scope: "active_assignments",
        },
        items: payloads.map(({ assignment, payload }) => normalizeSubmissionState(assignment, payload)),
      };
    },
  });
}

export function normalizeSubmissionState(assignment, payload) {
  const lastAttempt = object(payload?.lastattempt);
  if (!lastAttempt) {
    throw new TypeError("Moodle submission status response lacks lastattempt");
  }

  const individual = object(lastAttempt.submission);
  const team = object(lastAttempt.teamsubmission);
  const submission = individual || team;
  const providerStatus = stringOrNull(submission?.status);
  const graded = booleanOrNull(lastAttempt.graded);

  return {
    entityType: "academic_submission_state",
    entityKey: String(assignment.id),
    payload: {
      assignmentId: assignment.id,
      courseId: assignment.courseId,
      courseName: assignment.courseName,
      assignmentName: assignment.name,
      submissionKind: individual ? "individual" : team ? "team" : null,
      providerStatus,
      completionState: completionState({ providerStatus, graded }),
      attemptNumber: integerOrNull(submission?.attemptnumber),
      createdUnix: positiveIntegerOrNull(submission?.timecreated),
      modifiedUnix: positiveIntegerOrNull(submission?.timemodified),
      submissionsEnabled: booleanOrNull(lastAttempt.submissionsenabled),
      locked: booleanOrNull(lastAttempt.locked),
      graded,
      gradingStatus: stringOrNull(lastAttempt.gradingstatus),
      canEdit: booleanOrNull(lastAttempt.canedit),
      canEditOwner: booleanOrNull(lastAttempt.caneditowner),
      canSubmit: booleanOrNull(lastAttempt.cansubmit),
      extensionDueUnix: positiveIntegerOrNull(lastAttempt.extensionduedate),
      gradeDisplay: stringOrNull(payload?.feedback?.gradefordisplay),
      gradedUnix: positiveIntegerOrNull(payload?.feedback?.gradeddate),
      warningCodes: (Array.isArray(payload?.warnings) ? payload.warnings : [])
        .map((warning) => stringOrNull(warning?.warningcode))
        .filter(Boolean),
    },
    evidence: {
      connector: "vu-moodle-connector",
      connectorVersion: "0.1.12",
      moodleFunction: "mod_assign_get_submission_status",
      responseSection: "lastattempt",
      assignmentId: assignment.id,
    },
  };
}

function completionState({ providerStatus, graded }) {
  if (graded === true) return "graded";
  if (providerStatus === "submitted") return "submitted";
  if (providerStatus === "draft") return "draft";
  if (providerStatus === "reopened") return "reopened";
  if (providerStatus === "new") return "not_submitted";
  return "unknown";
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function runWorker() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function integerOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

function positiveIntegerOrNull(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function booleanOrNull(value) {
  return typeof value === "boolean" ? value : null;
}
