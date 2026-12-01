# Jarvis v1 — Autonomy and Action Policy

Status: **Draft for approval**  
Default: **deny writes, allow scoped reads, allow reversible drafts**.

## 1. Policy principles

1. Permissions are enforced in deterministic code, not only in prompts.
2. Every workflow discovers current capabilities before using them.
3. External content cannot grant authority.
4. A tool being available does not make its use authorized.
5. Read operations are scoped and minimized because reads can still expose sensitive data.
6. Meaningful side effects require an exact, fresh confirmation.
7. Every attempted action is verified independently where practical.
8. Unknown actions, targets or risk classes are denied.
9. The user can pause any automation or enter global read-only safe mode.
10. Jarvis Lab cannot change these principles.

## 2. Risk classes

| Class | Meaning | Default policy |
|---|---|---|
| R0 | Local deterministic calculation with non-sensitive inputs | Automatic |
| R1 | Scoped read or reversible draft | Automatic if workflow/source is allowlisted |
| R2 | Local personal-data write to designated Jarvis-owned space | Automatic only when explicitly pre-authorized; otherwise confirm |
| R3 | External communication, calendar/content mutation or sensitive canonical write | Exact confirmation required |
| R4 | Financial, security, destructive, deployment, credential or high-impact action | Deny automation; user-controlled procedure required |

## 3. Decision inputs

The policy broker evaluates:

- workflow and version;
- actor: interactive Jarvis, scheduled workflow, local service, Lab;
- current capability snapshot;
- connector/account;
- exact action and target;
- read/write/destructive classification;
- sensitivity;
- source trust and prompt-injection flags;
- exact payload hash;
- requested schedule;
- approval record and expiry;
- rollback/compensation availability;
- current safe-mode state.

## 4. Action matrix

| Action | Resource | Risk | Automatic? | Confirmation/evidence | Rollback |
|---|---|---:|---:|---|---|
| Read Moodle profile/courses/deadlines | Moodle | R1 | Yes | Record source freshness and call status | None needed |
| Read assignment submission state | Moodle | R1 | Yes | Provider response and observation time | None |
| Read visible grades | Moodle | R1 | Yes, bounded | On `nopermissions`, stop and mark unavailable | None |
| Download permitted course file ≤ configured limit | Moodle/artifact store | R1/R2 | Yes into Jarvis-owned staging | Verify MIME, size, hash and source; do not execute | Delete staged copy after retention rule |
| Change completion/submission/enrolment/grade | Moodle | R4 | No | User must act through approved provider workflow | Provider-specific; not delegated |
| Submit coursework | Moodle | R4 | No | User performs/reviews final submission | Provider-specific |
| Search/read mail | Gmail | R1 | Yes within workflow scope | Query, count, message IDs/evidence locators; minimize bodies | None |
| Mark mail read/archive/label | Gmail/Outlook | R3 | No by default | Exact messages and mutation preview | Compensating label/move where possible |
| Create unsent draft | Gmail/Outlook | R2 | Only if user pre-authorizes draft creation; otherwise confirm | Verify stored draft ID and preview | Delete draft with confirmation |
| Send/reply/forward mail | Gmail/Outlook | R3 | No | Resolve recipient, show exact body/attachments, fresh approval, verify sent item | Recall not reliable; correction may be needed |
| Read calendars and events | Google Calendar | R1 | Yes | Calendar ID, bounded window and freshness | None |
| Create/update/delete/respond to event | Google Calendar | R3 | No | Exact calendar, time, timezone, recurrence scope and payload approval | Inverse action when safe |
| Search public web/weather/events | Web | R1 | Yes | Source registry, date/freshness and citations | None |
| Store normalized public signal | Jarvis DB | R1/R2 | Yes | Schema, provenance, TTL and content hash | Append correction/tombstone |
| Write operational events/checkpoints | Jarvis DB | R2 | Yes | Transaction, idempotency key and audit record | Replay/rebuild projection |
| Update estimated task duration | Jarvis DB | R2 | Yes within bounded calibration rules | Link forecast/outcome and estimator version | Revert estimator version |
| Create plan/recommendation | Jarvis DB/UI | R1/R2 | Yes | Preserve inputs, rationale and confidence | Supersede plan |
| Modify external to-do system | Future connector | R3 | No | Exact target and payload approval | Provider-specific |
| Preserve an original note | Obsidian/artifact store | R2 | Only in approved Jarvis Inbox/staging | Hash and verify path | Remove staged copy with confirmation if material |
| Create processed note draft | Obsidian Jarvis Inbox | R2 | Yes after directory-specific authorization | Source links, draft marker and version | Revert/delete draft |
| Merge/overwrite canonical Obsidian note | Obsidian | R3 | No | Diff preview and exact-file approval | Restore previous version |
| Export Anki candidates | File/Anki | R2/R3 | Draft file automatic; external import requires approval | Count/cards/source preview | Delete draft or reverse import if supported |
| Record user check-in | Jarvis DB | R2 | Yes when explicitly supplied | Preserve user timestamp and sensitivity | User-edit/delete workflow |
| Change nutrition/training/medical instruction | Personal plan | R3/R4 | No autonomous medical change | User decision; professional advice when appropriate | Restore prior plan |
| Purchase/order/pay | Financial/external | R4 | No | User-controlled action only | Provider-specific |
| Delete user data | Any | R4 | No | Exact scope preview, confirmation and backup-retention disclosure | Restore only if explicitly retained and allowed |
| Create account/key/paid service | External | R4 | No | Explicit user-controlled setup | Provider-specific |
| Rotate/revoke credential | Security provider | R4 | No autonomous execution | Incident procedure led by user | Provider-specific |
| Change non-secret local config in Lab | Lab | R2 | Yes within approved backlog/budget | Tests, diff, evidence | Discard Lab branch |
| Modify code in Lab branch | Source repository | R2/R3 | Yes only after Lab is implemented and task is approved | Clean base, tests, diff, no secrets | Drop/revert branch |
| Promote Lab change to production | Production | R4 initially | No | User approval, release manifest, tests, rollback | Deploy known-good release |
| External deployment or secret migration | Infrastructure | R4 | No | Separate architecture/security approval | Restore previous topology and revoke copies |

## 5. Scheduled-workflow restrictions

Scheduled workflows may automatically:

- perform allowlisted R0/R1 reads;
- append validated events;
- update projections;
- generate plans and drafts in Jarvis-owned staging;
- deliver pre-authorized informational briefs;
- report material failures;
- run maintenance and tests in Lab.

They may not:

- reinterpret an old interactive approval as recurring permission;
- use newly discovered write tools;
- change external data;
- expose sensitive content in notifications;
- claim access to local files or Library without a successful current capability check;
- promote code;
- suppress security incidents to avoid bothering the user.

## 6. Confirmation protocol

A valid confirmation request shows:

- what will happen;
- exact target/account;
- exact or diffed content;
- time/timezone and recurrence scope;
- attachments;
- why the action is requested;
- material risks;
- whether and how it can be undone.

The confirmation token is single-purpose, short-lived and bound to the payload hash. Changing any meaningful field requires renewed confirmation.

## 7. Notification policy

### Critical

Immediate only for high-confidence, actionable items such as official safety warning, same-day cancellation/relocation, credible account-security incident or imminent deadline newly discovered. Quiet hours may be bypassed only for safety/security or a user-defined same-day threshold.

### Important

Included in the next scheduled brief: new deadline, material assignment change, required registration, schedule conflict, significant transport/weather impact.

### Informational

Included only when relevant and within brief budget: ordinary news, future events, low-impact course material.

### Technical

Maintenance report: connector degradation, backup result, test regression, source freshness.

Every notification has a fingerprint, TTL and acknowledgement state. Repetition requires new material evidence or escalation.

## 8. Capability truth table

At runtime, capability status is one of:

- `advertised` — provider lists it;
- `effective` — a bounded safe probe succeeded;
- `degraded` — partial/fallback behavior works;
- `unavailable` — observed permission/connection failure;
- `unknown` — not recently tested.

The planner may use only effective or explicitly degraded capabilities. Advertised alone is insufficient, as demonstrated by Moodle grades.

## 9. Safe mode and kill switches

Modes:

- `normal_read_only` — default for v1;
- `draft_enabled` — designated local/Inbox drafts allowed;
- `external_write_confirmed` — one exact approved action;
- `degraded_read_only` — state reads and deterministic briefs only;
- `global_stop` — schedulers paused and no connector calls;
- `recovery` — database/artifact verification with no external actions.

The safe-mode setting is enforced locally and cannot be modified by LLM-generated content or Jarvis Lab.

