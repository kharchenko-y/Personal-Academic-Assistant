# VU Moodle Connector

Personal read-only MCP connector for `https://emokymai.vu.lt`.

It exposes courses, course sections and files, course changes, recorded activity completion, assignments, submission status, quizzes, visible grade reports, upcoming calendar events, and announcement forums. There are no upload, submission, enrollment, completion-changing, grade-changing, messaging, or deletion functions.

The connector includes a fault-tolerant study brief that merges assignment deadlines and calendar events into one chronological view, records its sources, deduplicates matching assignment events, and keeps useful partial results if one Moodle endpoint is unavailable.

Version 0.1.2 adds bounded automatic retries for transient Moodle API failures. Read-only calls retry `429`, `500`, `502`, `503`, `504`, timeouts, and network failures up to two times with capped exponential backoff; `Retry-After` is honored up to five seconds. Authentication failures and Moodle application errors are never retried.

Version 0.1.3 enables DNS-rebinding protection even while the service listens on all container interfaces. Localhost is allowed by default; remote deployments must set `ALLOWED_HOSTS` to a comma-separated list of exact hostnames. Wildcards, URLs, ports, paths, and empty lists are rejected. The separate bearer key remains mandatory.

Version 0.1.4 enforces the 8 MB file limit while the response is streaming, including when Moodle omits or understates `Content-Length`. Oversized streams are canceled immediately, malformed lengths are rejected, and interrupted transfers return a sanitized network error.

Version 0.1.5 adds read-only quiz discovery using Moodle's mobile-service function `mod_quiz_get_quizzes_by_courses`. Quiz open/close windows, time limits, attempt settings, and grades are normalized, and quiz closing times join the study brief without hiding separate opening events.

Version 0.1.6 redacts the exact configured Moodle token from every nested API response and Moodle application error, including non-hex and URL-encoded forms. Fields whose names indicate a token, password, or secret are removed, and implausibly short token values are rejected so exact-value redaction cannot silently be skipped.

Version 0.1.7 limits every Moodle JSON response to 8 MB while streaming. Declared oversized responses are rejected before parsing, undeclared oversized streams are canceled immediately, and interrupted streams return a controlled network error instead of consuming unbounded memory.

Version 0.1.8 adds a read-only readiness report. It compares the function list advertised for the connected token with the connector's hard-coded allowlist, maps missing functions to affected capabilities, and reports `unknown` instead of guessing when Moodle omits that list.

Version 0.1.9 adds a bounded in-memory cache for successful read-only API calls. Entries live for 30 seconds by default, are capped at 100, contain no token, never persist to disk, and return isolated copies. Errors are never cached; set `cacheTtlMs` to `0` when constructing the client to disable caching.

Version 0.1.10 adds a read-only per-course grade overview using Moodle's official mobile-service function `gradereport_user_get_grade_items`. Only grades already visible to the authenticated student are normalized. The connector preserves Moodle's formatted values and does not infer pass, failure, or course completion because those rules vary by course.

Version 0.1.11 adds cursor-based course change discovery using Moodle's official read-only mobile-service function `core_course_get_updates_since`. The caller supplies the previous Unix checkpoint and receives `next_since_unix` for the next check. The connector keeps no persistent activity history and never stores the Moodle token.

Version 0.1.12 adds the authenticated student's visible activity-completion report using Moodle's official read-only mobile-service function `core_completion_get_activities_completion_status`. It separates manual and automatic tracking and reproduces Moodle's own incomplete, complete, pass, or fail state without marking anything complete or inferring results itself.

## Security

- Moodle calls are limited to a hard-coded read-only allowlist.
- The Moodle token is posted directly to Moodle and is redacted from returned data and errors.
- File downloads are limited to the configured HTTPS Moodle origin and known Moodle file endpoints, with an 8 MB limit.
- The MCP endpoint requires a separate bearer key. A hosted version should use OAuth before being shared with anyone else.
- Every request is checked against `ALLOWED_HOSTS` before it reaches the health or MCP route.
- `.env` is excluded from version control. Never commit passwords or tokens.

## Run locally

```bash
npm install
cp .env.example .env
# Load the environment variables without committing the file.
npm start
```

The server exposes `GET /healthz` and Streamable HTTP MCP at `POST /mcp`.

For a future remote deployment, set `ALLOWED_HOSTS` to the exact hostname received by the server, without `https://`, a port, or a path. Keep the localhost defaults only for local development.

## Read-only tools

- `vu_moodle_profile`
- `vu_moodle_readiness`
- `vu_moodle_list_courses`
- `vu_moodle_course_contents`
- `vu_moodle_course_updates`
- `vu_moodle_activity_completion`
- `vu_moodle_assignments`
- `vu_moodle_assignment_status`
- `vu_moodle_quizzes`
- `vu_moodle_grades`
- `vu_moodle_upcoming`
- `vu_moodle_study_brief`
- `vu_moodle_announcements`
- `vu_moodle_fetch_file`

`vu_moodle_study_brief` accepts a 1–30 day horizon and an optional 0–30 day overdue window. It does not claim that an assignment is unfinished: submission state remains a separate explicit lookup through `vu_moodle_assignment_status`.

`vu_moodle_course_updates` requires a non-negative `since_unix` checkpoint. Reuse the returned `next_since_unix` on the next call so changes that occur during a request are not skipped.

## Verify the package

```bash
npm ci
npm test
npm run check
npm audit --omit=dev
```

The structure validator confirms required files, version consistency, the read-only plugin capability, `.env` exclusion, and rejects write-like Moodle functions in the allowlist.
