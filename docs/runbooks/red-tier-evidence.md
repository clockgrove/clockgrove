# Red tier 1 evidence

`pnpm run test:tier1` runs both package and runtime suites even when one fails, with Vitest's JSON
reporter alongside its normal output. Package results stay in each workspace's
`.tier1-evidence/runner.json`; runtime results and `versions.json` stay in the root
`.tier1-evidence/`. The versions are observed Node and pnpm plus PostgreSQL server and installed
pgvector extension versions queried on the same host with the test database helper.
The workflow uploads these files even on failure using Actions' default artifact retention.
`runtime.yml`, which runs every tier 0 runtime file after each merge, records `runtime.json` and
`versions.json` the same way in `.tier0-evidence/`, and its `tier0-evidence-<run_attempt>`
artifacts feed the tier 0 P0 issue.

The P0 reporter reads these JSON files and the latest earlier successful `tier1.yml` push run on
main. It matches repository-relative file paths and full test names, reports the first nonempty
JSON failure line, and marks changed toolchain versions. Missing or expired artifacts, absent
prior tests and unavailable versions are explicitly unknown; the reporter never substitutes logs
or an older baseline. The reporting job needs `actions: read` to download the artifacts.

Each of tier 1's shares uploads `tier1-evidence-<run_attempt>-<share>`, so reruns never reuse an
earlier attempt's results. The report names a share that left no evidence or no runtime results.
Both current and green evidence downloads select that exact attempt; a missing artifact remains
unknown, even when another attempt has evidence.

Diagnostic lines use a 1,024-character preview with a truncation marker. Publications use stdin
and split into bodies of at most 60,000 UTF-8 bytes (a conservative margin below GitHub's
65,536-character limit). Every failing file and test remains represented; overflow follows as
comments on the same issue.

## Repair Objectives on main

Runtime, Tier 1 and scheduled Qualification report jobs share a GitHub Actions concurrency group.
Each reads its open red label before publishing. The first failure creates a P0 Bug with
the Objective, local route, Claude builder and Codex reviewer labels in one request.
Configure `RED_ALERT_TOKEN` before enabling these jobs. Use a fine-grained token owned by a
maintainer with push access, limited to this repository and Issues read/write. Pendulum checks
the author's access. Only creation uses that token. The job token publishes later evidence
as comments so the Objective text stays fixed.

Qualification's timing artifacts carry failed assertion names alongside file durations.
A matching path and full Vitest name in another open Objective's evidence shares its work.
Hidden digests preserve exact names across Markdown escaping and overflow comments.
File errors match only the same file error. Missing results establish no match.

A passing level removes its red label from shared work or closes the last alert.
Only an open `qualification-red` holds merges. A closed issue is outside the local
dispatcher's open Objective queue.
