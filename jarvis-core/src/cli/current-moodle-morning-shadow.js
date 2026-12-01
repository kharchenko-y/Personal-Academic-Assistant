import { buildLocalAcademicReadModel } from "../academic/local-read-model.js";
import { buildAcademicMorningShadowBrief } from "../academic/morning-shadow-brief.js";
import { renderAcademicMorningShadowText } from "../academic/morning-shadow-text.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Morning shadow view requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }

  const { horizonDays, format } = parseArgs(process.argv.slice(2));
  const account = new URL(config.moodleBaseUrl).host;
  const nowUnix = Math.floor(Date.now() / 1000);
  store = openStore(config.dbPath);
  const model = buildLocalAcademicReadModel({
    store,
    account,
    nowUnix,
    horizonDays,
  });
  const morning = buildAcademicMorningShadowBrief({ academicBrief: model.brief });

  if (format === "text") {
    process.stdout.write(renderAcademicMorningShadowText(morning));
  } else {
    process.stdout.write(`${JSON.stringify({
      instanceId: config.instanceId,
      operationMode: config.operationMode,
      networkUsed: false,
      externalWriteAuthorized: false,
      version: morning.version,
      generatedAt: iso(morning.generatedAtUnix),
      horizonDays: morning.horizonDays,
      freshness: morning.freshness,
      freshnessPolicyId: morning.freshnessPolicyId,
      health: morning.health,
      summary: morning.summary,
      nextActions: morning.nextActions.map(formatAction),
      urgentItems: morning.urgentItems.map(formatAction),
      announcements: morning.announcements,
      sourceConflicts: morning.sourceConflicts,
      signals: morning.signals,
      limitations: morning.limitations,
    }, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_morning_shadow_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function parseArgs(args) {
  let horizonDays = 14;
  let format = "json";
  for (const arg of args) {
    if (arg === "--text") {
      format = "text";
      continue;
    }
    if (arg === "--json") {
      format = "json";
      continue;
    }
    const parsed = Number(arg);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      throw new RangeError("Morning shadow horizon must be an integer between 1 and 90 days; format flags are --text or --json");
    }
    horizonDays = parsed;
  }
  return { horizonDays, format };
}

function formatAction(item) {
  return {
    ...item,
    timestamp: iso(item.timestampUnix),
    opens: iso(item.opensUnix),
    effectiveDeadline: iso(item.effectiveDeadlineUnix),
  };
}

function iso(unix) {
  return Number.isInteger(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;
}
