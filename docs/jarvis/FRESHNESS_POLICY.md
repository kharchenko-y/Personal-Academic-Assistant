# Jarvis — Academic Freshness Policy

Policy ID: `academic-v1`  
Status: initial operational policy for Phase 2 academic World State.

## Purpose

A projection can be structurally `verified` because its last provider refresh completed successfully while still being too old for a current planning decision. Jarvis therefore keeps two separate facts:

- **projection status** — `verified`, `stale`, or `uninitialized`; this records provider-refresh history;
- **query-time freshness** — `fresh`, `expired`, `stale`, `uninitialized`, or `unknown`; this evaluates age at read time.

Expiration never deletes facts, changes immutable journals, rewrites provider verification history, or changes replay digests. It is derived when data is read.

Freshness age is measured from the last successful complete source checkpoint (`source_checkpoint.updated_at`). `projection_scope.updated_at` is kept separately because after a failed refresh it records when the projection became stale, not when the retained facts were last successfully verified.

## `academic-v1` TTLs

| Logical source | World State scope | Class | Maximum age | Required for workload freshness |
| --- | --- | --- | ---: | :---: |
| Courses | `active_courses` | slow metadata | 24 h | yes |
| Assignments | `active_assignments` | workload | 6 h | yes |
| Submission state | `assignment_submission_states` | workload | 6 h | yes |
| Quizzes | `active_quizzes` | workload | 6 h | yes |
| Source capabilities | `source_capabilities` | slow metadata | 24 h | yes |
| Activity completion | `activity_completion_states` | workload signal | 6 h | no |
| Announcements | `recent_announcements` | fast signal | 2 h | no |
| Course updates | `recent_course_updates` | fast signal | 2 h | no |

These values are explicit initial operational choices, not universal truths. They should be recalibrated from real usage and source behavior rather than changed silently.

## Freshness states

### `fresh`

The projection is structurally verified and its last successful complete checkpoint is within the source TTL.

### `expired`

The projection is structurally verified, but its last successful complete checkpoint is older than the source TTL. Facts remain available as last-known state, but Jarvis must label them as potentially outdated.

### `stale`

A refresh failed or was incomplete after a previously successful projection. This state comes from provider/runtime evidence and takes precedence over age-based expiration. Jarvis still reports the retained facts' age from the last successful checkpoint rather than from the failure time.

### `uninitialized`

No verified projection exists for the source.

### `unknown`

Freshness cannot be evaluated safely, for example because a verified source lacks a valid last-successful verification timestamp or that timestamp is materially in the future.

## Academic Brief aggregation

The primary Academic Brief workload freshness is determined only from sources whose policy entry has `requiredForWorkload=true`: courses, assignments, submission states, quizzes and source capabilities.

Precedence:

1. any required `stale` source → Brief `stale`;
2. any required `unknown` or `uninitialized` source → Brief `incomplete`;
3. any required `expired` source → Brief `expired`;
4. otherwise → Brief `fresh`.

Activity completion, announcements, and course updates are informational signals. Their expiration is surfaced as a limitation, but it does not by itself turn the core workload Brief into `expired`.

## Coverage is not freshness

A source may correctly appear as:

```text
coverage.assignments = verified
sourceFreshness.assignments = expired
```

This means the last assignment refresh succeeded, but it is now older than the 6-hour planning TTL. The two fields intentionally answer different questions.

For stale data, Jarvis can also expose both timestamps:

```text
projectionUpdatedAt = time the failed refresh marked the scope stale
lastVerifiedAt      = time of the retained last-good complete checkpoint
```

## Refresh policy vs scheduling

This policy defines when data should be labelled old; it does not automatically schedule network activity. Refresh scheduling remains a separate mechanism and must respect Jarvis operation mode, network policy, capability gates, source rate limits, and user-account write boundaries.

## Future calibration

A later policy version may adjust TTLs using observed source volatility, user workflow, or time-to-deadline. Any material change should receive a new policy ID or an explicit documented migration so historical behavior remains explainable.
