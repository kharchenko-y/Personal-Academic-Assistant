import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient, MoodleError, sanitize } from "../src/moodle-client.js";

test("encodes arrays and keeps Moodle token out of URL", async () => {
  let captured;
  const client = fakeClient(async (url, init) => { captured = { url: String(url), init }; return json({ courses: [] }); });
  await client.listAssignments([17, 23]);
  assert.equal(captured.url, "http://moodle.test/webservice/rest/server.php");
  assert.equal(captured.init.body.get("wstoken"), "secret-token");
  assert.equal(captured.init.body.get("courseids[0]"), "17");
  assert.equal(captured.init.body.get("courseids[1]"), "23");
  assert.equal(captured.url.includes("secret-token"), false);
});

test("requests quizzes through the read-only mobile-service function", async () => {
  let captured;
  const client = fakeClient(async (_url, init) => { captured = init.body; return json({ quizzes: [] }); });
  await client.listQuizzes([7, 9]);
  assert.equal(captured.get("wsfunction"), "mod_quiz_get_quizzes_by_courses");
  assert.equal(captured.get("courseids[0]"), "7");
  assert.equal(captured.get("courseids[1]"), "9");
});

test("requests the authenticated student's grades through the read-only mobile-service function", async () => {
  let captured;
  const client = fakeClient(async (_url, init) => { captured = init.body; return json({ usergrades: [] }); });
  await client.getGrades(7);
  assert.equal(captured.get("wsfunction"), "gradereport_user_get_grade_items");
  assert.equal(captured.get("courseid"), "7");
  assert.equal(captured.has("userid"), false);
});

test("requests course changes from the supplied checkpoint", async () => {
  let captured;
  const client = fakeClient(async (_url, init) => { captured = init.body; return json({ instances: [] }); });
  await client.getCourseUpdates(7, 123456);
  assert.equal(captured.get("wsfunction"), "core_course_get_updates_since");
  assert.equal(captured.get("courseid"), "7");
  assert.equal(captured.get("since"), "123456");
});

test("requests activity completion only for the authenticated Moodle user", async () => {
  const calls = [];
  const client = fakeClient(async (_url, init) => {
    calls.push(init.body);
    return calls.length === 1 ? json({ userid: 17 }) : json({ statuses: [] });
  });
  await client.getActivityCompletion(7);
  assert.equal(calls[0].get("wsfunction"), "core_webservice_get_site_info");
  assert.equal(calls[1].get("wsfunction"), "core_completion_get_activities_completion_status");
  assert.equal(calls[1].get("courseid"), "7");
  assert.equal(calls[1].get("userid"), "17");
});

test("blocks functions outside the read-only allowlist", async () => {
  const client = fakeClient(async () => json({}));
  await assert.rejects(() => client.call("mod_assign_save_submission"),
    (error) => error instanceof MoodleError && error.code === "read_only_violation");
});

test("redacts secrets in nested Moodle responses", () => {
  assert.deepEqual(sanitize({ token: "x", url: "https://moodle.test/f?token=0123456789abcdef0123456789abcdef&x=1" }),
    { url: "https://moodle.test/f?token=[REDACTED]&x=1" });
});

test("redacts the configured non-hex token from arbitrary response strings", async () => {
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "odd-token/with+symbols",
    allowInsecure: true,
    fetchImpl: async () => json({
      description: "diagnostic odd-token/with+symbols must not escape",
      callback: "https://moodle.test/return?opaque=odd-token%2Fwith%2Bsymbols",
      accessTokenHint: "remove this whole field",
    }),
  });

  assert.deepEqual(await client.getSiteInfo(), {
    description: "diagnostic [REDACTED] must not escape",
    callback: "https://moodle.test/return?opaque=[REDACTED]",
  });
});

test("redacts the configured token from Moodle application errors", async () => {
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "nonhex-secret-value",
    allowInsecure: true,
    fetchImpl: async () => json({
      exception: "moodle_exception",
      errorcode: "failure-nonhex-secret-value",
      message: "Rejected credential nonhex-secret-value",
    }),
  });

  await assert.rejects(() => client.getSiteInfo(), (error) => {
    assert.equal(error.message, "Rejected credential [REDACTED]");
    assert.equal(error.code, "failure-[REDACTED]");
    return true;
  });
});

test("rejects tokens too short for safe exact-value redaction", () => {
  assert.throws(() => new MoodleClient({ baseUrl: "https://moodle.test", token: "short" }),
    (error) => error.code === "authentication_required");
});

test("rejects an oversized declared Moodle API response before parsing", async () => {
  const client = fakeClient(async () => json({}, { "content-length": String(8 * 1024 * 1024 + 1) }));
  await assert.rejects(() => client.getSiteInfo(),
    (error) => error.code === "response_too_large" && error.message === "Moodle API response is larger than 8 MB");
});

test("cancels an oversized streamed Moodle API response without Content-Length", async () => {
  let chunk = 0;
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      chunk += 1;
      controller.enqueue(new Uint8Array(chunk === 1 ? 6 * 1024 * 1024 : 3 * 1024 * 1024));
    },
    cancel() { canceled = true; },
  });
  const client = fakeClient(async () => new Response(body, { headers: { "content-type": "application/json" } }));

  await assert.rejects(() => client.getSiteInfo(), (error) => error.code === "response_too_large");
  assert.equal(canceled, true);
});

test("reports an interrupted Moodle API response as a network error", async () => {
  const body = new ReadableStream({ pull() { throw new Error("connection reset"); } });
  const client = fakeClient(async () => new Response(body, { headers: { "content-type": "application/json" } }));
  await assert.rejects(() => client.getSiteInfo(),
    (error) => error.code === "network_error" && error.message === "Moodle API response was interrupted");
});

test("caches successful identical read-only calls and returns isolated copies", async () => {
  let calls = 0;
  const client = fakeClient(async () => {
    calls += 1;
    return json({ courses: [{ id: 7 }] });
  });

  const first = await client.listAssignments([7]);
  first.courses[0].id = 99;
  const second = await client.listAssignments([7]);
  assert.equal(calls, 1);
  assert.equal(second.courses[0].id, 7);
});

test("refreshes cached Moodle data after the configured TTL", async () => {
  let calls = 0;
  let now = 1_000;
  const client = fakeClient(async () => json({ revision: ++calls }), { cacheTtlMs: 50, nowImpl: () => now });

  assert.equal((await client.getSiteInfo()).revision, 1);
  now += 49;
  assert.equal((await client.getSiteInfo()).revision, 1);
  now += 1;
  assert.equal((await client.getSiteInfo()).revision, 2);
});

test("does not cache Moodle errors", async () => {
  let calls = 0;
  const client = fakeClient(async () => {
    calls += 1;
    return calls === 1
      ? json({ exception: "moodle_exception", errorcode: "temporary", message: "Try again" })
      : json({ userid: 17 });
  });

  await assert.rejects(() => client.getSiteInfo(), (error) => error.code === "temporary");
  assert.deepEqual(await client.getSiteInfo(), { userid: 17 });
  assert.equal(calls, 2);
});

test("restricts downloads to configured Moodle file endpoints", async () => {
  const client = new MoodleClient({ baseUrl: "https://moodle.test", token: "secret-token",
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "application/pdf" } }) });
  const file = await client.downloadFile("https://moodle.test/webservice/pluginfile.php/1/lab.pdf");
  assert.equal(file.filename, "lab.pdf");
  assert.equal(file.bytes.length, 3);
  await assert.rejects(() => client.downloadFile("https://evil.test/webservice/pluginfile.php/1/lab.pdf"),
    (error) => error.code === "blocked_file_url");
});

test("rejects an oversized declared file before reading its body", async () => {
  const client = new MoodleClient({ baseUrl: "https://moodle.test", token: "secret-token",
    fetchImpl: async () => new Response("unused", { headers: { "content-length": String(8 * 1024 * 1024 + 1) } }) });
  await assert.rejects(() => client.downloadFile("https://moodle.test/pluginfile.php/1/large.pdf"),
    (error) => error.code === "file_too_large");
});

test("cancels an oversized streamed file when Content-Length is missing", async () => {
  let chunk = 0;
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      chunk += 1;
      controller.enqueue(new Uint8Array(chunk === 1 ? 6 * 1024 * 1024 : 3 * 1024 * 1024));
    },
    cancel() { canceled = true; },
  });
  const client = new MoodleClient({ baseUrl: "https://moodle.test", token: "secret-token",
    fetchImpl: async () => new Response(body, { headers: { "content-type": "application/pdf" } }) });

  await assert.rejects(() => client.downloadFile("https://moodle.test/pluginfile.php/1/stream.pdf"),
    (error) => error.code === "file_too_large");
  assert.equal(canceled, true);
});

test("reports an interrupted file stream as a network error", async () => {
  const body = new ReadableStream({ pull() { throw new Error("connection reset"); } });
  const client = new MoodleClient({ baseUrl: "https://moodle.test", token: "secret-token",
    fetchImpl: async () => new Response(body) });
  await assert.rejects(() => client.downloadFile("https://moodle.test/pluginfile.php/1/notes.pdf"),
    (error) => error.code === "network_error" && error.message === "File download was interrupted");
});

test("retries transient read-only Moodle failures and honors Retry-After", async () => {
  let attempts = 0;
  const delays = [];
  const client = fakeClient(async () => {
    attempts += 1;
    if (attempts === 1) return new Response("temporarily unavailable", { status: 503, headers: { "retry-after": "1" } });
    return json({ userid: 17 });
  }, { sleepImpl: async (delay) => delays.push(delay) });

  assert.deepEqual(await client.getSiteInfo(), { userid: 17 });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [1_000]);
});

test("does not retry authentication or Moodle application errors", async () => {
  let httpAttempts = 0;
  const unauthorized = fakeClient(async () => {
    httpAttempts += 1;
    return new Response("unauthorized", { status: 401 });
  }, { sleepImpl: async () => assert.fail("unexpected retry") });
  await assert.rejects(() => unauthorized.getSiteInfo(), (error) => error.code === "http_error");
  assert.equal(httpAttempts, 1);

  let moodleAttempts = 0;
  const rejected = fakeClient(async () => {
    moodleAttempts += 1;
    return json({ exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" });
  }, { sleepImpl: async () => assert.fail("unexpected retry") });
  await assert.rejects(() => rejected.getSiteInfo(), (error) => error.code === "invalidtoken");
  assert.equal(moodleAttempts, 1);
});

test("stops retrying after the configured transient failure budget", async () => {
  let attempts = 0;
  const delays = [];
  const client = fakeClient(async () => {
    attempts += 1;
    throw new TypeError("network down");
  }, { maxRetries: 2, retryBaseDelayMs: 10, sleepImpl: async (delay) => delays.push(delay) });

  await assert.rejects(() => client.getSiteInfo(), (error) => error.code === "network_error");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 20]);
});

test("C2A optional per-attempt hook sees only frozen safe identifiers on API and file fetch", async () => {
  const descriptors=[];
  let fetches=0;
  const client=new MoodleClient({
    baseUrl:"https://moodle.test",token:"opaque-dummy-long-token",
    cacheTtlMs:0,maxRetries:1,
    requestOperationId:"manual-safe-test",
    beforeHttpAttempt:async d=>{
      assert.ok(Object.isFrozen(d));
      descriptors.push(d);
      return Object.freeze({allowed:true,maxDeferMs:10_000});
    },
    fetchImpl:async(url,init)=>{
      fetches++;
      if(init?.method==="POST")return json({userid:17});
      return new Response("bytes");
    },
  });
  await client.getSiteInfo();
  await client.downloadFile("https://moodle.test/pluginfile.php/one/file.txt?token=old");
  assert.equal(fetches,2);
  assert.deepEqual(descriptors,[
    {kind:"api",functionName:"core_webservice_get_site_info",attemptIndex:0,
      method:"POST",operationId:"manual-safe-test"},
    {kind:"file",functionName:"download_file",attemptIndex:0,
      method:"GET",operationId:"manual-safe-test"},
  ]);
  for(const d of descriptors){
    const string=JSON.stringify(d);
    assert.ok(!/(?:opaque-dummy-long-token|wstoken|https:|headers|body|password)/i.test(string));
  }
});

test("C2A guard denial is terminal, sanitizes arbitrary error, and does not reach fetch", async()=>{
  let fetches=0, guardCalls=0;
  const client=fakeClient(async()=>{fetches++;return json({userid:17});},{
    cacheTtlMs:0,maxRetries:4,
    beforeHttpAttempt:async()=>{
      guardCalls++;throw new Error("Bearer secret-token https://moodle.test?token=secret-token");
    },
  });
  await assert.rejects(()=>client.getSiteInfo(),err=>{
    assert.equal(err.code,"request_guard_denied");
    assert.equal(err.message,"Moodle HTTP attempt refused");
    assert.equal(err.cause,undefined);
    return true;
  });
  assert.equal(fetches,0);
  assert.equal(guardCalls,1);
});

test("C2A second guarded retry is rechecked and cannot bypass a changed decision",async()=>{
  const seen=[], waits=[];
  let fetches=0, active=true;
  const client=fakeClient(async()=>{
    fetches++;return new Response("busy",{status:503,headers:{"retry-after":"0"}});
  },{
    maxRetries:4,cacheTtlMs:0,
    beforeHttpAttempt:async d=>{
      seen.push(d.attemptIndex);
      if(!active)throw new Error("revoked secret-token");
      return {allowed:true,maxDeferMs:10_000};
    },
    sleepImpl:async ms=>{waits.push(ms);active=false;},
  });
  await assert.rejects(()=>client.getSiteInfo(),err=>err.code==="request_guard_denied");
  assert.deepEqual(seen,[0,1]);
  assert.equal(fetches,1);
  assert.deepEqual(waits,[0]);
});

test("C2A retries are bounded by guard's remaining invocation deadline",async()=>{
  let fetches=0, sleeps=0;
  const client=fakeClient(async()=>{
    fetches++;return new Response("slow",{status:429,headers:{"retry-after":"5"}});
  },{
    cacheTtlMs:0,maxRetries:3,
    beforeHttpAttempt:async()=>({allowed:true,maxDeferMs:500}),
    sleepImpl:async()=>{sleeps++;},
  });
  await assert.rejects(()=>client.getSiteInfo(),err=>err.code==="request_guard_denied");
  assert.equal(fetches,1);
  assert.equal(sleeps,0);
});

test("C2A no guard leaves supervised/manual retry and download behavior compatible",async()=>{
  let n=0;
  const client=fakeClient(async()=>{
    n++;return n===1?new Response("busy",{status:503}):json({userid:17});
  },{sleepImpl:async()=>{}});
  assert.equal((await client.getSiteInfo()).userid,17);
  assert.equal(n,2);
});

function fakeClient(fetchImpl, options = {}) {
  return new MoodleClient({ baseUrl: "http://moodle.test", token: "secret-token", allowInsecure: true, fetchImpl, ...options });
}
function json(value, headers = {}) {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json", ...headers } });
}
