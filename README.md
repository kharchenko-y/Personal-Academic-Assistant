# Personal Academic Assistant

A local-first system for keeping track of university coursework, deadlines and updates from Moodle, Google Calendar and Gmail.

The goal is to bring academic information into one place without relying on every source being available at the same time. When a refresh fails, the system retains previously verified observations and reports incomplete or stale coverage rather than assuming there is nothing new.

## Features

- **Moodle:** read supported courses, assignments, submission states, quizzes and other academic records.
- **Calendar and email:** collect calendar observations and selected academic email evidence.
- **Academic briefs:** summarize upcoming deadlines, coursework and items requiring attention.
- **Source freshness:** track what was checked, when it was checked and which sources are incomplete.
- **Local persistence:** store events and rebuild SQLite projections through replay.
- **MCP integration:** expose a read-only academic view to compatible clients.
- **Supervised refresh:** support scheduled read-only refresh and recovery on Windows.

## Architecture

```text
Moodle · Google Calendar · Gmail
                    │
             read-only adapters
                    │
           event journal → SQLite projections → CLI briefs
                    │              │
              replay check   verified snapshot → Academic Refresh MCP
```

**Stack:** JavaScript, Node.js 22, SQLite, MCP SDK, PowerShell and GitHub Actions.

| Component | Responsibility |
| --- | --- |
| `vu-moodle-connector/` | Moodle API access and read-only boundaries |
| `jarvis-core/` | Ingestion, event replay, projections, publication and academic reads |
| `examples/` | Reproducible offline example using synthetic academic data |
| `scripts/` | Verification, refresh and deployment tooling |

## Quick start

Requires Node.js 22.23.2 or a later supported Node.js 22 release. The example runs without provider accounts, credentials or personal data.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node examples/synthetic-academic-brief.mjs
```

The example runs a fictional course and assignment through the actual ingestion and reporting pipeline, verifies replay and removes its temporary database afterwards.

Example output:

```text
Synthetic fixture | Replay verified

Jarvis Academic Brief - next 14 days
Freshness: incomplete (policy academic-v1)
Courses: 1 | Assignments: 1 | Action required: 1 | Complete: 0 | Active quizzes: 0
Next dated items:
  - 16 Jan 2030, 12:00 | ASSIGNMENT | Synthetic Systems Course: Trace a failed refresh
```

Coverage is marked incomplete because the fixture contains no calendar capability evidence. A successful read of one source does not establish the state of another.

## Testing

The [verification workflow](https://github.com/kharchenko-y/personal-academic-assistant/actions) runs automated checks and the synthetic example on Windows and Ubuntu.

Run the suite locally with live provider access disabled:

```sh
JARVIS_OPERATION_MODE=halt JARVIS_ALLOW_NETWORK=false npm run verify
```

Windows PowerShell:

```powershell
$env:JARVIS_OPERATION_MODE = 'halt'
$env:JARVIS_ALLOW_NETWORK = 'false'
npm.cmd run verify
```

Selected tests and technical documentation:

- [Replay and recovery](jarvis-core/test/replay.test.js)
- [Snapshot publication and retention](jarvis-core/test/publication-store.test.js)
- [Academic Refresh read boundary](jarvis-core/test/academic-refresh-mcp-boundary.test.js)
- [Freshness rules](docs/jarvis/FRESHNESS_POLICY.md)

Some tests use local loopback servers. Tests that register a real Windows Scheduled Task require a separately authorized opt-in run.

## Security and scope

Provider access is read-only and explicitly gated. The MCP reader serves existing state without initiating live refreshes. External content cannot grant permissions. Reported coverage depends on the permissions and availability of each source.

The system is designed for a single operator; supervised scheduling currently targets Windows.

**This repository contains the public source edition of an existing personal project, with synthetic examples instead of private operational data and configuration. Development included AI-assisted design, implementation and testing.** 
