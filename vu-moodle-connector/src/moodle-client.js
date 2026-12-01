const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_API_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 100;

export const READ_ONLY_FUNCTIONS = new Set([
  "core_webservice_get_site_info",
  "core_enrol_get_users_courses",
  "core_course_get_contents",
  "core_course_get_updates_since",
  "core_completion_get_activities_completion_status",
  "core_calendar_get_calendar_upcoming",
  "mod_assign_get_assignments",
  "mod_assign_get_submission_status",
  "mod_quiz_get_quizzes_by_courses",
  "gradereport_user_get_grade_items",
  "mod_forum_get_forums_by_courses",
  "mod_forum_get_forum_discussions",
  "mod_resource_get_resources_by_courses",
  "mod_page_get_pages_by_courses",
  "mod_url_get_urls_by_courses",
  "mod_label_get_labels_by_courses",
  "mod_book_get_books_by_courses",
  "mod_h5pactivity_get_h5pactivities_by_courses",
  "mod_scorm_get_scorms_by_courses",
  "mod_scorm_get_scorm_scoes",
  "mod_feedback_get_feedbacks_by_courses",
  "mod_feedback_get_items",
  "mod_data_get_databases_by_courses",
  "mod_data_get_fields",
  "mod_choice_get_choices_by_courses",
  "mod_choice_get_choice_options",
]);

export class MoodleError extends Error {
  constructor(message, code = "moodle_error", cause) {
    super(message, { cause });
    this.name = "MoodleError";
    this.code = code;
  }
}

export class MoodleClient {
  constructor({
    baseUrl,
    token,
    fetchImpl = globalThis.fetch,
    timeoutMs = 20_000,
    maxRetries = 2,
    retryBaseDelayMs = 250,
    cacheTtlMs = 30_000,
    nowImpl = Date.now,
    sleepImpl = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    allowInsecure = false,
    // Optional manual/simulated admission hook. Its presence is not proof
    // of a scheduled provider grant or permission to make live requests.
    beforeHttpAttempt = null,
    requestOperationId = null,
  }) {
    if (!baseUrl) throw new MoodleError("VU_MOODLE_BASE_URL is required", "configuration_error");
    if (typeof token !== "string" || token.length < 8) {
      throw new MoodleError("VU_MOODLE_TOKEN must contain at least 8 characters", "authentication_required");
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 4) {
      throw new MoodleError("maxRetries must be an integer between 0 and 4", "configuration_error");
    }
    if (!Number.isInteger(retryBaseDelayMs) || retryBaseDelayMs < 0 || retryBaseDelayMs > MAX_RETRY_DELAY_MS) {
      throw new MoodleError("retryBaseDelayMs must be an integer between 0 and 5000", "configuration_error");
    }
    if (!Number.isInteger(cacheTtlMs) || cacheTtlMs < 0 || cacheTtlMs > MAX_CACHE_TTL_MS) {
      throw new MoodleError("cacheTtlMs must be an integer between 0 and 300000", "configuration_error");
    }
    if (beforeHttpAttempt !== null && typeof beforeHttpAttempt !== "function") {
      throw new MoodleError("Moodle HTTP attempt guard must be callable", "configuration_error");
    }
    // The C2A scheduled seam is paired to an offline-only fetch simulator.
    // Passing its guard with a different (possibly live) transport must
    // fail before any HTTP attempt. Generic manual hooks are not authority.
    if (requestOperationId !== null && (typeof requestOperationId !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/.test(requestOperationId))) {
      throw new MoodleError("Moodle guard operation ID is invalid", "configuration_error");
    }
    if (beforeHttpAttempt?.offlineFetch &&
      fetchImpl !== beforeHttpAttempt.offlineFetch) {
      throw new MoodleError("Scheduled Moodle guard is not paired to its offline transport",
        "configuration_error");
    }
    const url = new URL(baseUrl);
    if (!allowInsecure && url.protocol !== "https:") throw new MoodleError("Moodle URL must use HTTPS", "configuration_error");
    this.baseUrl = url.origin;
    this.token = token;
    // In guarded mode the bound transport cannot be swapped after the
    // constructor checked pairing. This prevents a same-instance escape to
    // a live fetch by replacing public properties between attempts.
    if (beforeHttpAttempt !== null) {
      Object.defineProperty(this, "fetch", {
        value: fetchImpl, writable: false, configurable: false,
      });
      Object.defineProperty(this, "beforeHttpAttempt", {
        value: beforeHttpAttempt, writable: false, configurable: false,
      });
    } else {
      this.fetch = fetchImpl;
    }
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.cacheTtlMs = cacheTtlMs;
    this.cache = new Map();
    this.now = nowImpl;
    this.sleep = sleepImpl;
    Object.defineProperty(this, "requestOperationId", {
      value: requestOperationId, writable: false, configurable: false,
    });
  }

  async call(functionName, params = {}) {
    if (!READ_ONLY_FUNCTIONS.has(functionName)) {
      throw new MoodleError(`Blocked non-read-only Moodle function: ${functionName}`, "read_only_violation");
    }
    const cacheKey = JSON.stringify([functionName, params]);
    const cached = this.#cacheGet(cacheKey);
    if (cached.hit) return cached.value;
    const body = new URLSearchParams({ wstoken: this.token, wsfunction: functionName, moodlewsrestformat: "json" });
    appendParams(body, params);
    let response;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      // Outside the transport catch/retry: guard refusal is terminal and
      // cannot be converted into a network error or an invisible retry.
      const admission = await this.#guardAttempt("api", functionName, attempt);
      try {
        response = await this.fetch(`${this.baseUrl}/webservice/rest/server.php`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", accept: "application/json" },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (cause) {
        if (attempt < this.maxRetries) {
          await this.#boundedRetryWait(this.#retryDelay(attempt), admission);
          continue;
        }
        throw new MoodleError("Could not reach VU Moodle", cause?.name === "TimeoutError" ? "timeout" : "network_error", cause);
      }
      if (response.ok || !isRetryableStatus(response.status) || attempt === this.maxRetries) break;
      await this.#boundedRetryWait(this.#retryDelay(attempt, response.headers.get("retry-after")), admission);
    }
    if (!response.ok) throw new MoodleError(`VU Moodle returned HTTP ${response.status}`, "http_error");
    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null) {
      const declared = Number(declaredLength);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        throw new MoodleError("Moodle API response has an invalid Content-Length", "invalid_response");
      }
      if (declared > MAX_API_RESPONSE_BYTES) {
        throw new MoodleError("Moodle API response is larger than 8 MB", "response_too_large");
      }
    }
    let bytes;
    try {
      bytes = await readLimitedBody(response.body, MAX_API_RESPONSE_BYTES, {
        tooLargeMessage: "Moodle API response is larger than 8 MB",
        tooLargeCode: "response_too_large",
      });
    } catch (cause) {
      if (cause instanceof MoodleError) throw cause;
      throw new MoodleError("Moodle API response was interrupted", "network_error", cause);
    }
    let payload;
    try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
    catch (cause) { throw new MoodleError("VU Moodle returned a non-JSON response", "invalid_response", cause); }
    if (payload?.exception || payload?.errorcode) {
      throw new MoodleError(
        sanitize(payload.message || "VU Moodle rejected the request", [this.token]),
        sanitize(payload.errorcode || "moodle_exception", [this.token]),
      );
    }
    const result = sanitize(payload, [this.token]);
    this.#cacheSet(cacheKey, result);
    return structuredClone(result);
  }

  async #guardAttempt(kind, functionName, attemptIndex) {
    if (!this.beforeHttpAttempt) return null;
    const descriptor = Object.freeze({
      kind, functionName, attemptIndex, method: kind === "api" ? "POST" : "GET",
      operationId: this.requestOperationId,
    });
    let admission;
    try {
      admission = await this.beforeHttpAttempt(descriptor);
    } catch {
      // Never return the hook error or its cause: they can carry tokens,
      // raw URLs or arbitrary provider diagnostics.
      throw new MoodleError("Moodle HTTP attempt refused", "request_guard_denied");
    }
    if (!admission || admission.allowed !== true ||
      !Number.isSafeInteger(admission.maxDeferMs) || admission.maxDeferMs < 0) {
      throw new MoodleError("Moodle HTTP attempt refused", "request_guard_denied");
    }
    return Object.freeze({ maxDeferMs: admission.maxDeferMs });
  }

  async #boundedRetryWait(delay, admission) {
    // The receipt cannot mint additional runtime. If Retry-After would
    // exceed the remaining sampled invocation window, refuse instead
    // of sleeping past it or quietly trying another request.
    if (admission && delay >= admission.maxDeferMs) {
      throw new MoodleError("Moodle retry exceeds guarded deadline", "request_guard_denied");
    }
    await this.sleep(delay);
  }

  #cacheGet(key) {
    if (this.cacheTtlMs === 0) return { hit: false };
    const entry = this.cache.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key);
      return { hit: false };
    }
    return { hit: true, value: structuredClone(entry.value) };
  }

  #cacheSet(key, value) {
    if (this.cacheTtlMs === 0) return;
    const now = this.now();
    for (const [cachedKey, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(cachedKey);
    }
    if (!this.cache.has(key) && this.cache.size >= MAX_CACHE_ENTRIES) {
      this.cache.delete(this.cache.keys().next().value);
    }
    this.cache.set(key, { expiresAt: now + this.cacheTtlMs, value: structuredClone(value) });
  }

  #retryDelay(attempt, retryAfter) {
    const serverDelay = parseRetryAfter(retryAfter);
    if (serverDelay !== null) return Math.min(serverDelay, MAX_RETRY_DELAY_MS);
    return Math.min(this.retryBaseDelayMs * (2 ** attempt), MAX_RETRY_DELAY_MS);
  }

  async getSiteInfo() { return this.call("core_webservice_get_site_info"); }
  async listCourses() {
    const site = await this.getSiteInfo();
    return this.call("core_enrol_get_users_courses", { userid: site.userid });
  }
  async getCourseContents(courseId) { return this.call("core_course_get_contents", { courseid: courseId }); }
  async getCourseUpdates(courseId, sinceUnix) {
    return this.call("core_course_get_updates_since", { courseid: courseId, since: sinceUnix });
  }
  async getActivityCompletion(courseId) {
    const site = await this.getSiteInfo();
    return this.call("core_completion_get_activities_completion_status", { courseid: courseId, userid: site.userid });
  }
  async listAssignments(courseIds = []) { return this.call("mod_assign_get_assignments", { courseids: courseIds }); }
  async getAssignmentStatus(assignmentId) { return this.call("mod_assign_get_submission_status", { assignid: assignmentId }); }
  async listQuizzes(courseIds = []) { return this.call("mod_quiz_get_quizzes_by_courses", { courseids: courseIds }); }
  async getGrades(courseId) { return this.call("gradereport_user_get_grade_items", { courseid: courseId }); }
  async getUpcomingEvents() { return this.call("core_calendar_get_calendar_upcoming"); }
  async listForums(courseIds) { return this.call("mod_forum_get_forums_by_courses", { courseids: courseIds }); }
  async listDiscussions(forumId, perPage) {
    return this.call("mod_forum_get_forum_discussions", { forumid: forumId, sortorder: -1, page: 0, perpage: perPage });
  }
  async listResources(courseIds = []) { return this.call("mod_resource_get_resources_by_courses", { courseids: courseIds }); }
  async listPages(courseIds = []) { return this.call("mod_page_get_pages_by_courses", { courseids: courseIds }); }
  async listUrls(courseIds = []) { return this.call("mod_url_get_urls_by_courses", { courseids: courseIds }); }
  async listLabels(courseIds = []) { return this.call("mod_label_get_labels_by_courses", { courseids: courseIds }); }
  async listBooks(courseIds = []) { return this.call("mod_book_get_books_by_courses", { courseids: courseIds }); }
  async listH5pActivities(courseIds = []) {
    return this.call("mod_h5pactivity_get_h5pactivities_by_courses", { courseids: courseIds });
  }
  async listScorms(courseIds = []) {
    return this.call("mod_scorm_get_scorms_by_courses", { courseids: courseIds });
  }
  async getScormScoes(scormId) {
    return this.call("mod_scorm_get_scorm_scoes", { scormid: scormId });
  }
  async listFeedbacks(courseIds = []) {
    return this.call("mod_feedback_get_feedbacks_by_courses", { courseids: courseIds });
  }
  async getFeedbackItems(feedbackId, courseId = 0) {
    return this.call("mod_feedback_get_items", { feedbackid: feedbackId, courseid: courseId });
  }
  async listDatabases(courseIds = []) {
    return this.call("mod_data_get_databases_by_courses", { courseids: courseIds });
  }
  async getDatabaseFields(databaseId) {
    return this.call("mod_data_get_fields", { databaseid: databaseId });
  }
  async listChoices(courseIds = []) {
    return this.call("mod_choice_get_choices_by_courses", { courseids: courseIds });
  }
  async getChoiceOptions(choiceId) {
    return this.call("mod_choice_get_choice_options", { choiceid: choiceId });
  }

  async downloadFile(fileUrl) {
    const url = this.#validateFileUrl(fileUrl);
    await this.#guardAttempt("file", "download_file", 0);
    url.searchParams.set("token", this.token);
    const response = await this.fetch(url, { redirect: "error", signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw new MoodleError(`File download returned HTTP ${response.status}`, "http_error");
    const declaredHeader = response.headers.get("content-length");
    if (declaredHeader !== null) {
      const declared = Number(declaredHeader);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        throw new MoodleError("File response has an invalid Content-Length", "invalid_response");
      }
      if (declared > MAX_FILE_BYTES) throw new MoodleError("File is larger than 8 MB", "file_too_large");
    }
    let bytes;
    try { bytes = await readLimitedBody(response.body, MAX_FILE_BYTES); }
    catch (cause) {
      if (cause instanceof MoodleError) throw cause;
      throw new MoodleError("File download was interrupted", "network_error", cause);
    }
    return {
      bytes,
      mimeType: response.headers.get("content-type")?.split(";")[0] || "application/octet-stream",
      filename: decodeURIComponent(url.pathname.split("/").at(-1) || "moodle-file"),
    };
  }

  #validateFileUrl(input) {
    let url;
    try { url = new URL(input); }
    catch { throw new MoodleError("Invalid Moodle file URL", "invalid_argument"); }
    if (url.protocol !== "https:" || url.origin !== this.baseUrl) throw new MoodleError("Blocked external file URL", "blocked_file_url");
    const paths = ["/webservice/pluginfile.php/", "/tokenpluginfile.php/", "/pluginfile.php/"];
    if (!paths.some((path) => url.pathname.startsWith(path))) throw new MoodleError("Blocked non-file Moodle URL", "blocked_file_url");
    url.searchParams.delete("token");
    url.searchParams.delete("wstoken");
    return url;
  }
}

async function readLimitedBody(body, maxBytes, {
  tooLargeMessage = "File is larger than 8 MB",
  tooLargeCode = "file_too_large",
} = {}) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MoodleError(tooLargeMessage, tooLargeCode);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function isRetryableStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : null;
}

function appendParams(target, params, prefix = "") {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    const field = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) value.forEach((item, i) => target.append(`${field}[${i}]`, String(item)));
    else if (typeof value === "object") appendParams(target, value, field);
    else target.append(field, String(value));
  }
}

export function sanitize(value, secrets = []) {
  const exactSecrets = normalizeSecrets(secrets);
  return sanitizeValue(value, exactSecrets);
}

function sanitizeValue(value, secrets) {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/(?:token|password|secret)/i.test(key))
      .map(([key, nested]) => [key, sanitizeValue(nested, secrets)]));
  }
  if (typeof value !== "string") return value;
  let redacted = value
    .replace(/([?&](?:wstoken|token)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/\b[0-9a-f]{32}\b/gi, "[REDACTED]");
  for (const secret of secrets) redacted = redacted.split(secret).join("[REDACTED]");
  return redacted;
}

function normalizeSecrets(secrets) {
  const values = Array.isArray(secrets) ? secrets : [secrets];
  return [...new Set(values
    .filter((secret) => typeof secret === "string" && secret.length >= 8)
    .flatMap((secret) => {
      const encoded = encodeURIComponent(secret);
      return encoded === secret ? [secret] : [secret, encoded];
    }))]
    .sort((a, b) => b.length - a.length);
}
