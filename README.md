# Personal Academic Assistant

Personal Academic Assistant builds a personal academic brief from sources that can be incomplete, stale or temporarily unavailable. It keeps the last verified observations and records what each refresh actually checked. I built it to answer a practical question before class: what needs my attention, and how current is the evidence?

This edition preserves the implementation and tests of an existing private operational project. It uses synthetic examples and excludes the private deployment, operational records and original repository history.

## What it does

- Reads supported Moodle courses, assignments, submission states, quizzes and other academic records through a bounded read-only connector.
- Ingests Google Calendar observations and selected Gmail evidence. Each source carries its own coverage and freshness, so a failed refresh cannot establish that an item is absent.
- Builds academic and morning briefs from saved state. A read-only Academic Refresh MCP tool serves a bounded academic view.
- Supports supervised refresh and recovery on Windows. The publisher verifies a SQLite snapshot before making it available to readers.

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

The npm workspace uses JavaScript, Node.js 22, SQLite and the MCP SDK. `vu-moodle-connector/` implements the Moodle API boundary. `jarvis-core/` owns ingestion, replay, projections, publication and academic reads. The supervised Windows path also uses PowerShell.

## Try it locally

Use Node.js 22.23.2 or a later supported Node.js 22 release. Only the dependency install needs npm registry access. No provider account, token or personal database is needed for the example or verification.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node examples/synthetic-academic-brief.mjs
```

The example feeds a fictional course and assignment through Jarvis's ingestion, SQLite and brief renderer. It checks replay and removes its temporary database when it finishes. An excerpt from its output:

```text
Synthetic fixture | Replay verified

Jarvis Academic Brief - next 14 days
Freshness: incomplete (policy academic-v1)
Courses: 1 | Assignments: 1 | Action required: 1 | Complete: 0 | Active quizzes: 0
Next dated items:
  - 16 Jan 2030, 12:00 | ASSIGNMENT | Synthetic Systems Course: Trace a failed refresh
```

The academic records in the fixture were checked. The output still flags incomplete coverage because the fixture contains no calendar capability evidence.

## Verify

```sh
JARVIS_OPERATION_MODE=halt JARVIS_ALLOW_NETWORK=false npm run verify
```

On Windows PowerShell:

```powershell
$env:JARVIS_OPERATION_MODE = 'halt'
$env:JARVIS_ALLOW_NETWORK = 'false'
npm.cmd run verify
```

Some tests start local loopback servers. The verification workflow runs this gate and the example on hosted Ubuntu and Windows. Tests that register a real Windows Scheduled Task require a separately authorized opt-in run.

- [Replay and recovery](jarvis-core/test/replay.test.js)
- [Snapshot publication and retention](jarvis-core/test/publication-store.test.js)
- [Academic Refresh read boundary](jarvis-core/test/academic-refresh-mcp-boundary.test.js)
- [Freshness rules](docs/jarvis/FRESHNESS_POLICY.md)

## Security and limits

Live operations have separate gates from local verification. Provider content is data and cannot grant permission. The MCP reader serves existing state without asking providers to refresh it. The system is designed for one operator. Provider permissions and coverage affect which academic facts it can report. The supervised scheduler path targets Windows.

## Development

I make the design and integration decisions for Jarvis. I use AI tools to explore designs, draft and review code, and develop regression tests. I verify changes against the source contracts and automated checks.
