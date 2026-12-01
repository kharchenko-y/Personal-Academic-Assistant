import { quizTiming, summarizeQuizTimings } from "../academic/quizzes.js";
import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = {
    sourceType: "vu_moodle",
    sourceAccount: account,
    scope: "active_quizzes",
  };
  store = openStore(config.dbPath);
  const projection = store.getProjectionScope(identity);
  const nowUnix = Math.floor(Date.now() / 1000);
  const quizzes = store.getCurrentEntities({ ...identity, entityType: "academic_quiz" })
    .map((entity) => ({
      id: entity.payload.id ?? entity.entityKey,
      courseId: entity.payload.courseId,
      courseName: entity.payload.courseName,
      name: entity.payload.name,
      timing: quizTiming(entity.payload, nowUnix),
      opens: iso(entity.payload.opensUnix),
      closes: iso(entity.payload.closesUnix),
      timeLimitSeconds: entity.payload.timeLimitSeconds,
      attemptsAllowed: entity.payload.attemptsAllowed,
      gradeMax: entity.payload.gradeMax,
      gradeMethod: entity.payload.gradeMethod,
      questionsPerPage: entity.payload.questionsPerPage,
      shuffleAnswers: entity.payload.shuffleAnswers,
      descriptionPreview: entity.payload.descriptionPreview,
      lastVerifiedAt: entity.lastVerifiedAt,
      verificationStatus: entity.verificationStatus,
    }))
    .sort((left, right) => {
      const leftClose = left.closes ? Date.parse(left.closes) : Number.POSITIVE_INFINITY;
      const rightClose = right.closes ? Date.parse(right.closes) : Number.POSITIVE_INFINITY;
      return leftClose - rightClose
        || String(left.courseName || "").localeCompare(String(right.courseName || ""))
        || String(left.name || "").localeCompare(String(right.name || ""));
    });

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    summary: summarizeQuizTimings(quizzes),
    quizzes,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_quizzes_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function iso(unix) {
  return unix ? new Date(unix * 1000).toISOString() : null;
}
