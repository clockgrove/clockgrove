import { readFileSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";

// `pnpm test:db` runs the PostgreSQL files that scripts/database/test.mjs names, through this
// config. A bare `pnpm test:runtime` leaves exactly those files to it, so no file runs twice and a
// file test:db does not name still runs here. A run that names its files (test:db, the recovery
// journeys) excludes nothing. Every file owns its disposable PostgreSQL cluster (and a native
// journey its own workerd), so files run in parallel: a named run with Vitest's default workers,
// the bare run with BARE_RUN_WORKERS. Quality's test:runtime shards name the bare run's files with
// --no-file-parallelism and run them serially (scripts/ci/runtime-shards.mjs).
// Decision (issue #580): two workers for the bare run. Run serially it took about 35 minutes on
// the 4-vCPU QUALITY_RUNNER class (the four shards' steps in Quality run 46778408884: 491, 484, 536
// and 613 s), past its 30-minute evidence limit, and Qualification runs it twice (before and after
// disposal). Two leave two vCPUs for the workerd, PostgreSQL and child processes each file starts.
const BARE_RUN_WORKERS = 2;
const databaseOwned = [
  ...readFileSync(new URL("../../scripts/database/test.mjs", import.meta.url), "utf8").matchAll(
    /"apps\/runtime\/(test\/[\w.-]+\.postgres\.test\.ts)"/gu,
  ),
].map((match) => match[1] as string);
if (databaseOwned.length === 0) throw new Error("scripts/database/test.mjs names no runtime files");
const namesFiles = process.argv.slice(2).some((argument) => argument.endsWith(".test.ts"));

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: {
      "cloudflare:workers": `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
      "cloudflare:workflows": `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
      "agents/mcp/server": `${import.meta.dirname}/node_modules/agents/dist/mcp/server/index.js`,
      // The Agents SDK needs the Workers runtime; node-side tests never run its owner.
      agents: `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
    },
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: [
      ...configDefaults.exclude,
      "test/**/*.long-run.test.ts",
      ...(namesFiles ? [] : databaseOwned),
    ],
    fileParallelism: true,
    ...(namesFiles ? {} : { maxWorkers: BARE_RUN_WORKERS }),
  },
});
