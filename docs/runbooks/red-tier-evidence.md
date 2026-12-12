# Red tier 1 evidence

`pnpm run test:tier1` runs both package and runtime suites even when one fails, with Vitest's JSON
reporter alongside its normal output. Package results stay in each workspace's
`.tier1-evidence/runner.json`; runtime results and `versions.json` stay in the root
`.tier1-evidence/`. The versions are observed Node and pnpm plus PostgreSQL server and installed
pgvector extension versions queried on the same host with the test database helper.
The workflow uploads these files even on failure using Actions' default artifact retention.

The P0 reporter reads these JSON files and the latest earlier successful `tier1.yml` push run on
main. It matches repository-relative file paths and full test names, reports the first nonempty
JSON failure line, and marks changed toolchain versions. Missing or expired artifacts, absent
prior tests and unavailable versions are explicitly unknown; the reporter never substitutes logs
or an older baseline. The reporting job needs `actions: read` to download the artifacts.
