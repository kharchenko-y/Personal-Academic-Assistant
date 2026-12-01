/**
 * T4-A1 G1: exclusively offline, single-shot MoodleClient execution.
 * This module exports NO network-capable constructor, raw client, guard or fetch.
 * A fixture can prove a journal transition on a self-created disposable World State;
 * it is categorically not authority to dispatch a real provider request.
 */
import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { inspectWorldStateAccess } from "../world-state-access-ownership.js";
import { readScheduledAcquisitionJournal, assertTrustedMoodleDisposableSession } from "./scheduled-acquisition-journal.js";
import { evaluateScheduledAcquisitionGrant } from "./scheduled-acquisition-grant.js";

const receipts = new WeakMap();
const expectedOperation = Object.freeze({
  operationId:"moodle.capabilities.read",functionName:"core_webservice_get_site_info",
  method:"POST",endpoint:"https://moodle.invalid/webservice/rest/server.php",attemptIndex:0,
});
const consumed = new WeakSet();
const CAP = "moodle:capabilities";
const FN = "core_webservice_get_site_info";
const OP = "moodle.capabilities.read";
const ORIGIN = "https://moodle.invalid";
const TOKEN = "T4A1_OFFLINE_DUMMY_NOT_A_CREDENTIAL";
const allowedScenarios = new Set(["success", "deadline_expired", "kill_at_fetch", "http_401", "http_403", "http_429", "http_503", "redirect", "network_error", "malformed", "wrong_site", "wrong_user"]);

function deny(code = "trusted_moodle_transport_denied") {
  const error = new Error("T4-A1 offline Moodle transport refused");
  error.code = code;
  throw error;
}
function offline() {
  if (process.env.JARVIS_OPERATION_MODE !== "halt" || process.env.JARVIS_ALLOW_NETWORK !== "false") deny("fixture_environment_invalid");
}
function same(a, b) { return a?.replayDigest === b?.replayDigest && a?.durableFingerprint === b?.durableFingerprint; }

/** A receipt is an opaque, frozen identity and can only be consumed once by the journal. */
export function consumeTrustedMoodleFixtureReceipt(receipt, { session, runId, account }) {
  const value = receipts.get(receipt);
  if (!value || consumed.has(receipt) || value.session !== session || value.runId !== runId ||
    value.account !== account || value.attempts !== 1 || value.responses !== 1 ||
    value.complete !== true || value.ownerId === null || !value.tokenChecked ||
    value.ledger.length !== 1 || value.ledger[0].operationId !== OP ||
    value.ledger[0].functionName !== FN || value.ledger[0].method !== "POST" ||
    value.ledger[0].endpoint !== `${ORIGIN}/webservice/rest/server.php` ||
    value.ledger[0].attemptIndex !== 0 || value.ledger[0].preDebited !== true ||
    value.ledger[0].dispatched !== true) deny("trusted_moodle_receipt_invalid");
  assertTrustedMoodleDisposableSession(session);
  consumed.add(receipt);
  return Object.freeze({ attempts: 1, oauthAttempts: 0, ownerId: value.ownerId,
    fixture: true,ledger:Object.freeze(value.ledger.map(item=>Object.freeze({...item}))) });
}

export function createOfflineTrustedMoodleTransport(input = {}) {
  offline();
  const inputKeys = ["session","grant","runId","runtimeEpoch","account",
    "initialStateBinding","nowUnix","monotonicDeadlineMs","admittedMonotonicMs",
    "monotonicNow","scenario","crashAfterDispatch"];
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    Reflect.ownKeys(input).some(key => !inputKeys.includes(key) ||
      !Object.hasOwn(Object.getOwnPropertyDescriptor(input,key),"value"))) deny();
  const { session, grant, runId, runtimeEpoch, account,
    initialStateBinding, nowUnix, monotonicDeadlineMs, admittedMonotonicMs,
    monotonicNow = () => performance.now(), scenario = "success",crashAfterDispatch = false } = input;
  const workspace = assertTrustedMoodleDisposableSession(session);
  if (!allowedScenarios.has(scenario) || account !== grant?.accounts?.moodle ||
    !Number.isSafeInteger(nowUnix) || !Number.isFinite(monotonicDeadlineMs) ||
    !Number.isFinite(admittedMonotonicMs) || typeof crashAfterDispatch !== "boolean" ||
    !Number.isFinite(monotonicNow()) || grant?.unitBudgets?.[CAP]?.httpAttemptLimit !== 1 ||
    grant?.unitBudgets?.[CAP]?.oauthAttemptLimit !== 0) deny();
  let attempts = 0, responses = 0, ownerId = null, complete = false;
  const ledger = [];
  let pendingTicket = false, called = false;
  const journalRead = () => {
    const journal = readScheduledAcquisitionJournal({ journalPath: workspace.journalPath, maxBytes: grant.journalPolicy.maxBytes });
    const run = journal.runs.find(r => r.runId === runId);
    if (!run || run.state !== "started" || run.runtimeEpoch !== runtimeEpoch ||
      journal.grantRef !== grant.grantRef || journal.runtimeEpoch !== runtimeEpoch ||
      run.unitIds.length !== 1 || run.unitIds[0] !== CAP ||
      run.reservedBudget.httpAttempts !== 1 || run.reservedBudget.oauthAttempts !== 0 ||
      journal.budgetWindow.httpAttempts < 1 || !same(run.initialStateBinding, initialStateBinding)) deny("trusted_moodle_reservation_drift");
    return journal;
  };
  const livePreconditions = () => {
    offline();
    if (process.env.JARVIS_T4A1_FIXTURE_KILL === "disabled") deny("trusted_moodle_kill_switch");
    const current = nowUnix + Math.max(0, Math.floor((monotonicNow()-admittedMonotonicMs) / 1000));
    // The test clock may be pinned; the caller's NOW must be in an authorized grant window.
    const status = evaluateScheduledAcquisitionGrant({ grant, nowUnix:current,
      installationId: grant.installationId, databaseIdentity: grant.databaseIdentity,
      accounts: grant.accounts, codeIdentity: grant.codeIdentity,
      configIdentity: grant.configIdentity, policyIdentity: grant.policyIdentity });
    if (!status.active || grant.paused || grant.revoked || current < 0) deny("trusted_moodle_grant_inactive");
    if (scenario === "deadline_expired" || monotonicNow() >= monotonicDeadlineMs) deny("trusted_moodle_deadline");
    journalRead();
    const access = inspectWorldStateAccess(workspace.dbPath);
    if (!access.owner || access.owner.generation !== 0 || access.publication !== null ||
      access.owner.initialReplayDigest !== initialStateBinding.replayDigest ||
      access.leases.filter(l => l.kind === "write").length !== 1 ||
      !access.leases.some(l => l.kind === "write" && l.ownerId === access.owner.ownerId)) deny("trusted_moodle_world_state_drift");
    if (ownerId !== null && access.owner.ownerId !== ownerId) deny("trusted_moodle_owner_changed");
    ownerId = access.owner.ownerId;
  };
  const guard = async descriptor => {
    if (descriptor?.kind !== "api" || descriptor.functionName !== FN ||
      descriptor.method !== "POST" || descriptor.operationId !== OP || descriptor.attemptIndex !== 0 ||
      attempts !== 0 || pendingTicket) deny("trusted_moodle_attempt_invalid");
    livePreconditions();
    // G1's booked budget is already atomically reserved in the journal.
    // The per-request attempt is consumed BEFORE any fetch invocation.
    attempts += 1;
    ledger.push(Object.freeze({...expectedOperation,preDebited:true,dispatched:false}));
    pendingTicket = true;
    return Object.freeze({ allowed: true, maxDeferMs: 0 });
  };
  const pairedFetch = async (target, options) => {
    if (!pendingTicket || attempts !== 1 || responses !== 0) deny("trusted_moodle_fetch_unpaired");
    pendingTicket = false;
    if (scenario === "kill_at_fetch") deny("trusted_moodle_kill_switch");
    livePreconditions();
    if (target !== `${ORIGIN}/webservice/rest/server.php` || options?.method !== "POST" ||
      !(options.body instanceof URLSearchParams) || !(options.signal instanceof AbortSignal)) deny("trusted_moodle_request_invalid");
    const body = options.body;
    if ([...body.keys()].length !== 3 || body.getAll("wstoken").length !== 1 ||
      body.get("wstoken") !== TOKEN || body.get("wsfunction") !== FN ||
      body.get("moodlewsrestformat") !== "json") deny("trusted_moodle_body_invalid");
    const headers = options.headers;
    if (!headers || Object.keys(headers).length !== 2 || headers.accept !== "application/json" ||
      headers["content-type"] !== "application/x-www-form-urlencoded;charset=UTF-8") deny("trusted_moodle_headers_invalid");
    // No global fetch or socket exists anywhere in this module. Redirects are rejected,
    // never followed. `MoodleClient` itself has maxRetries=0.
    responses += 1;
    ledger[0]=Object.freeze({...ledger[0],dispatched:true});
    if (crashAfterDispatch) throw new Error("fixture interrupted after dispatched attempt");
    if (scenario === "network_error") throw new Error("fixture transport failure");
    if (scenario === "redirect") return new Response("", { status: 302, headers: { location: "https://foreign.invalid/token" } });
    if (scenario.startsWith("http_")) return new Response("{}", { status: Number(scenario.slice(5)) });
    if (scenario === "malformed") return new Response("NOT JSON", { status: 200 });
    const bodyResult = JSON.stringify({
      userid: scenario === "wrong_user" ? 18 : 17,
      siteurl: scenario === "wrong_site" ? "https://foreign.invalid" : ORIGIN,
      release: "G1-fixture", functions: [{ name: FN }],
    });
    return new Response(bodyResult, { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new MoodleClient({ baseUrl: ORIGIN, token: TOKEN, fetchImpl: pairedFetch,
    beforeHttpAttempt: guard, requestOperationId: OP, maxRetries: 0, cacheTtlMs: 0, timeoutMs: 5000 });
  for (const prop of ["baseUrl", "token", "timeoutMs", "maxRetries", "cacheTtlMs", "retryBaseDelayMs"]) {
    Object.defineProperty(client, prop, { writable: false, configurable: false });
  }
  const receipt = Object.freeze(Object.create(null));
  receipts.set(receipt, { session, runId, account, attempts: 0, responses: 0, ownerId: null, complete: false, tokenChecked: false,ledger:[] });
  const facade = Object.freeze({ async getSiteInfo() {
    if (called) deny("trusted_moodle_facade_reused");
    called = true;
    const payload = await client.getSiteInfo();
    if (payload?.siteurl !== ORIGIN || payload?.userid !== 17 || responses !== 1 || attempts !== 1) deny("trusted_moodle_source_identity_mismatch");
    complete = true;
    receipts.set(receipt, { session, runId, account, attempts, responses, ownerId, complete, tokenChecked: true,ledger:Object.freeze([...ledger]) });
    return payload;
  } });
  return Object.freeze({ facade, receipt, snapshot: () => Object.freeze({ simulationOnly: true, trust: "simulation_only", httpAttempts: attempts, simulatedResponses: responses, oauthAttempts: 0 }) });
}
