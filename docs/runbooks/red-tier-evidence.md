# Red tier 0 evidence

`runtime.yml` runs every tier 0 runtime file after each merge. It records Vitest's JSON results in
`.tier0-evidence/runtime.json` beside its normal output, and in `versions.json` the observed Node
and pnpm plus PostgreSQL server and installed pgvector extension versions queried on the same host
with the test database helper. The workflow uploads these files even on failure as
`tier0-evidence-<run_attempt>`, using Actions' default artifact retention.

The P0 reporter reads these JSON files and the latest earlier successful `runtime.yml` push run on
main. It matches repository-relative file paths and full test names, reports the first nonempty
JSON failure line, and marks changed toolchain versions. Missing or expired artifacts, absent
prior tests and unavailable versions are explicitly unknown; the reporter never substitutes logs
or an older baseline. The reporting job needs `actions: read` to download the artifacts.

Both current and green evidence downloads select that exact attempt; a missing artifact remains
unknown, even when another attempt has evidence.

Diagnostic lines use a 1,024-character preview with a truncation marker. Publications use stdin
and split into bodies of at most 60,000 UTF-8 bytes (a conservative margin below GitHub's
65,536-character limit). Every failing file and test remains represented; overflow follows as
comments on the same issue.
