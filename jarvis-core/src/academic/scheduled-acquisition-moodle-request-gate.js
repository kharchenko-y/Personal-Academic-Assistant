import { READ_ONLY_FUNCTIONS } from "../../../vu-moodle-connector/src/moodle-client.js";

/**
 * C2A CODE-ONLY. This object can admit only a locally generated simulated
 * fetch. There is NO trusted provider invocation / current-grant producer or
 * World State ownership bridge in this task. Neither callback observations
 * nor the receipts below authorize a production HTTP request.
 */
export const SCHEDULED_MOODLE_GATE_VERSION = "scheduled-moodle-offline-attempt-gate-v1";
const APPROVED = Object.freeze([
  "version", "operationId", "grantRef", "installationId", "sourceAccount", "runId",
  "planDigest", "worldStateDigest", "runtimeEpoch", "unitId",
  "allowedFunctions", "totalHttpLimit", "unitHttpLimit", "deadlineUnix",
  "startedMonotonicMs", "runtimeLimitMs",
]);
const DESCRIPTOR = Object.freeze(["kind", "functionName", "attemptIndex", "method", "operationId"]);
const CURRENT = Object.freeze([
  "grantRef", "installationId", "sourceAccount", "runId", "planDigest",
  "runtimeEpoch", "status", "expiresAtUnix", "totalHttpLimit", "unitHttpLimit",
]);
const WORLD = Object.freeze(["state", "installationId", "sourceAccount", "runId",
  "planDigest", "worldStateDigest"]);
const KILL = Object.freeze(["state", "installationId", "sourceAccount", "operationId"]);
const CLOCK = Object.freeze(["utcUnix", "monotonicMs", "runtimeEpoch"]);
const MAX_ATTEMPTS = 100;
const CODE_READ_ONLY_FUNCTIONS = new Set(READ_ONLY_FUNCTIONS);
const IDENT = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const SAFE_REASONS = Object.freeze([
  "invalid_configuration", "invalid_descriptor", "unsafe_function",
  "identity_mismatch", "grant_unavailable", "grant_inactive",
  "world_state_unavailable", "world_state_unsafe", "kill_switch_off",
  "clock_uncertain", "deadline_expired", "budget_exhausted",
  "concurrent_admission", "offline_transport_unpaired",
]);

export class ScheduledMoodleRequestGateError extends Error {
  constructor(code) {
    super("Scheduled Moodle offline attempt refused");
    this.name = "ScheduledMoodleRequestGateError";
    this.code = SAFE_REASONS.includes(code) ? code : "invalid_configuration";
  }
}
function fail(code) { throw new ScheduledMoodleRequestGateError(code); }
function exact(x, fields) {
  return x !== null && typeof x === "object" && !Array.isArray(x) &&
    Object.getPrototypeOf(x) === Object.prototype &&
    Object.keys(x).length === fields.length &&
    fields.every(k => Object.hasOwn(x, k));
}
function safeId(x) { return typeof x === "string" && IDENT.test(x); }
function safeInt(x, min, max) { return Number.isSafeInteger(x) && x >= min && x <= max; }
function safeClock(x) {
  return exact(x, CLOCK) && safeInt(x.utcUnix, 0, 4_102_444_800) &&
    typeof x.monotonicMs === "number" && Number.isFinite(x.monotonicMs) &&
    x.monotonicMs >= 0 && Number.isSafeInteger(Math.trunc(x.monotonicMs)) &&
    safeId(x.runtimeEpoch);
}
function requireApproved(a) {
  if (!exact(a, APPROVED) || !Object.isFrozen(a) ||
    a.version !== SCHEDULED_MOODLE_GATE_VERSION ||
    !safeId(a.operationId) || !safeId(a.grantRef) || !safeId(a.installationId) ||
    !safeId(a.sourceAccount) || !safeId(a.runId) ||
    !safeId(a.runtimeEpoch) || !safeId(a.unitId) ||
    !DIGEST.test(a.planDigest) || !DIGEST.test(a.worldStateDigest) ||
    !Array.isArray(a.allowedFunctions) || !Object.isFrozen(a.allowedFunctions) ||
    a.allowedFunctions.length === 0 || a.allowedFunctions.length > 25 ||
    new Set(a.allowedFunctions).size !== a.allowedFunctions.length ||
    !a.allowedFunctions.every(f => f === "download_file" ||
      (CODE_READ_ONLY_FUNCTIONS.has(f) && READ_ONLY_FUNCTIONS.has(f))) ||
    !safeInt(a.totalHttpLimit, 1, MAX_ATTEMPTS) ||
    !safeInt(a.unitHttpLimit, 1, MAX_ATTEMPTS) ||
    a.unitHttpLimit > a.totalHttpLimit ||
    !safeInt(a.deadlineUnix, 1, 4_102_444_800) ||
    !Number.isFinite(a.startedMonotonicMs) ||
    a.startedMonotonicMs < 0 ||
    !Number.isSafeInteger(Math.trunc(a.startedMonotonicMs)) ||
    !safeInt(a.runtimeLimitMs, 1, 86_400_000)) fail("invalid_configuration");
}
function cloneSafeReply(x) {
  if (!x || typeof x !== "object" || Array.isArray(x)) fail("invalid_configuration");
  if (Object.hasOwn(x, "throwCode")) {
    if (!exact(x, ["throwCode"]) || !["timeout", "network"].includes(x.throwCode)) fail("invalid_configuration");
    return Object.freeze({ throwCode: x.throwCode });
  }
  if (!exact(x, ["status", "body", "retryAfter"]) ||
    !safeInt(x.status, 200, 599) || ![200, 201, 400, 401, 403, 404, 429, 500, 502, 503, 504].includes(x.status) ||
    (x.retryAfter !== null && (!safeInt(x.retryAfter, 0, 5))) ||
    typeof x.body !== "string" || x.body.length > 4096 ||
    /(?:wstoken|secret-token|bearer|password|authorization)/i.test(x.body)) fail("invalid_configuration");
  return Object.freeze({ status: x.status, body: x.body, retryAfter: x.retryAfter });
}

/**
 * Inputs are EXPLICIT, source of grant/kill/World State observations injected.
 * Their claims remain simulation-only; this function has no real fetch path.
 *
 * All counter and request state lives in private closure. The returned fetch
 * can ONLY synthesize bounded Response fixtures, not invoke network or a
 * caller-supplied fetch callback.
 */
export function createScheduledAcquisitionMoodleRequestGate({
  approved, currentGrant, currentKillSwitch, currentWorldState,
  readClock, offlineReplies,
} = {}) {
  requireApproved(approved);
  for (const f of [currentGrant, currentKillSwitch, currentWorldState, readClock]) {
    if (typeof f !== "function") fail("invalid_configuration");
  }
  if (!Array.isArray(offlineReplies) || offlineReplies.length > MAX_ATTEMPTS ||
    offlineReplies.length === 0) fail("invalid_configuration");
  const replies = offlineReplies.map(cloneSafeReply);
  let charged = 0, lastMono = null, firstClock = null, observing = false;
  let pending = null, delivered = 0, lastRefusal = null;
  const refusal = (code) => { lastRefusal = code; fail(code); };

  const beforeHttpAttempt = async (descriptor) => {
    if (!exact(descriptor, DESCRIPTOR) ||
      !Object.isFrozen(descriptor) ||
      !safeInt(descriptor.attemptIndex, 0, 4) ||
      !["api", "file"].includes(descriptor.kind) ||
      descriptor.method !== (descriptor.kind === "api" ? "POST" : "GET") ||
      (descriptor.kind === "file" && (descriptor.functionName !== "download_file" || descriptor.attemptIndex !== 0)) ||
      !safeId(descriptor.functionName) ||
      descriptor.operationId !== approved.operationId) refusal("invalid_descriptor");
    if (!approved.allowedFunctions.includes(descriptor.functionName) ||
      (descriptor.kind === "api" && !(CODE_READ_ONLY_FUNCTIONS.has(descriptor.functionName) &&
        READ_ONLY_FUNCTIONS.has(descriptor.functionName)))) {
      refusal("unsafe_function");
    }
    if (observing || pending !== null) refusal("concurrent_admission");
    observing = true;
    try {
      let g,k,w,c;
      try {
        // Independent observations on EACH attempt, not one admission for
        // the whole MoodleClient.call() or retry loop.
        [g,k,w,c] = await Promise.all([
          currentGrant(), currentKillSwitch(), currentWorldState(), readClock(),
        ]);
      } catch { refusal("grant_unavailable"); }
      if (!exact(g, CURRENT) || g.grantRef !== approved.grantRef ||
        !safeInt(g.totalHttpLimit, 0, MAX_ATTEMPTS) ||
        !safeInt(g.unitHttpLimit, 0, MAX_ATTEMPTS) ||
        !safeInt(g.expiresAtUnix, 0, 4_102_444_800)) refusal("grant_unavailable");
      for (const id of ["installationId", "sourceAccount", "runId", "planDigest", "runtimeEpoch"]) {
        if (g[id] !== approved[id]) refusal("identity_mismatch");
      }
      if (g.status !== "active") refusal("grant_inactive");
      if (!exact(k, KILL) || k.state !== "enabled" ||
        k.operationId !== approved.operationId ||
        k.installationId !== approved.installationId ||
        k.sourceAccount !== approved.sourceAccount) refusal("kill_switch_off");
      if (!exact(w, WORLD)) refusal("world_state_unavailable");
      if (w.state !== "safe" || w.installationId !== approved.installationId ||
        w.sourceAccount !== approved.sourceAccount || w.runId !== approved.runId ||
        w.planDigest !== approved.planDigest ||
        w.worldStateDigest !== approved.worldStateDigest) refusal("world_state_unsafe");
      if (!safeClock(c) || c.runtimeEpoch !== approved.runtimeEpoch ||
        (lastMono !== null && c.monotonicMs <= lastMono) ||
        c.monotonicMs < approved.startedMonotonicMs) refusal("clock_uncertain");
      if (firstClock) {
        const wall = (c.utcUnix - firstClock.utcUnix) * 1000;
        const mono = c.monotonicMs - firstClock.monotonicMs;
        if (Math.abs(wall - mono) > 2_000) refusal("clock_uncertain");
      }
      const elapsed = c.monotonicMs - approved.startedMonotonicMs;
      if (elapsed >= approved.runtimeLimitMs ||
        c.utcUnix >= approved.deadlineUnix || c.utcUnix >= g.expiresAtUnix) refusal("deadline_expired");
      const maxDeferMs = Math.floor(Math.min(
        approved.runtimeLimitMs - elapsed,
        (approved.deadlineUnix - c.utcUnix) * 1000,
        (g.expiresAtUnix - c.utcUnix) * 1000,
      ));
      if (charged >= approved.totalHttpLimit || charged >= approved.unitHttpLimit ||
        charged >= g.totalHttpLimit || charged >= g.unitHttpLimit || charged >= replies.length) {
        refusal("budget_exhausted");
      }
      // Debit before even the offline simulated transport can be invoked.
      charged += 1;
      lastMono = c.monotonicMs;
      if (!firstClock) firstClock = { utcUnix: c.utcUnix, monotonicMs: c.monotonicMs };
      pending = Object.freeze({
        kind: descriptor.kind, functionName: descriptor.functionName,
        method: descriptor.method,
      });
      return Object.freeze({ allowed: true, maxDeferMs });
    } finally {
      observing = false;
    }
  };

  const fetchImpl = async (url, init = {}) => {
    // No network path exists. A forged caller may request a synthetic response
    // but this function never delegates to a caller-supplied fetch.
    if (!pending) refusal("offline_transport_unpaired");
    const p = pending;
    pending = null;
    const requestUrl = new URL(String(url));
    const method = init.method ?? "GET";
    if (method !== p.method ||
      (p.kind === "api" && (
        requestUrl.pathname !== "/webservice/rest/server.php" ||
        init.body?.get?.("wsfunction") !== p.functionName
      )) ||
      (p.kind === "file" && (
        !["/webservice/pluginfile.php/", "/tokenpluginfile.php/", "/pluginfile.php/"]
          .some(prefix => requestUrl.pathname.startsWith(prefix))
      ))) refusal("offline_transport_unpaired");
    const reply = replies[delivered++];
    if (reply.throwCode === "timeout") throw new DOMException("Synthetic timeout", "TimeoutError");
    if (reply.throwCode === "network") throw new TypeError("Synthetic network failure");
    const headers = reply.retryAfter === null ? {} : { "retry-after": String(reply.retryAfter) };
    return new Response(reply.body, { status: reply.status, headers });
  };
  Object.defineProperty(beforeHttpAttempt, "offlineFetch", { value: fetchImpl });
  Object.freeze(beforeHttpAttempt);

  const snapshot = () => Object.freeze({
    version: SCHEDULED_MOODLE_GATE_VERSION,
    trust: "simulation_only", authoritative: false,
    attemptedHttp: charged, remainingHttp: Math.max(0, Math.min(
      approved.totalHttpLimit, approved.unitHttpLimit) - charged),
    simulatedResponses: delivered, lastRefusal,
  });
  return Object.freeze({ beforeHttpAttempt, fetchImpl, snapshot });
}
