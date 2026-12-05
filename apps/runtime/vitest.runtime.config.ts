import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";

// `pnpm test:db` runs the PostgreSQL files that scripts/database/test.mjs names, through this
// config. A bare `pnpm test:runtime` leaves exactly those files to it, so no file runs twice and a
// file test:db does not name still runs here. A run that names its files (test:db, the recovery
// journeys) excludes nothing. Every run starts one shared PostgreSQL server in its global setup
// (@clockgrove/testkit, issue 586); each test borrows a fresh copy of its migrated template, so the
// files run in parallel, on at most half the machine's CPUs to keep each under the per-file limit.
const databaseOwned = [
  ...readFileSync(new URL("../../scripts/database/test.mjs", import.meta.url), "utf8").matchAll(
    /"apps\/runtime\/(test\/[\w.-]+\.postgres\.test\.ts)"/gu,
  ),
].map((match) => match[1] as string);
if (databaseOwned.length === 0) throw new Error("scripts/database/test.mjs names no runtime files");
const namesFiles = process.argv.slice(2).some((argument) => argument.endsWith(".test.ts"));
const workers = Math.max(1, Math.floor(availableParallelism() / 2));

// Files that take close to the per-file limit on their own run one at a time, before the rest.
// native.postgres: 59 s to 66 s alone on the base commit in three runs (issue 586, a 24-CPU
// loopback-mode machine), so any neighbour pushes it past 60 s.
const alone = ["test/native.postgres.test.ts"];

const project = (name: string, groupOrder: number, maxWorkers: number, include: string[]) => ({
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
    name,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    // The first project's setup starts the run's server; the next finds it and reuses it.
    // The same for the native world owner's Worker bundle (issue 723).
    globalSetup: [
      `${import.meta.dirname}/../../packages/testkit/src/postgres.mjs`,
      `${import.meta.dirname}/../../packages/testkit/src/runtime.mjs`,
    ],
    provide: {
      runtimeWorker: {
        name: "world-owner",
        main: `${import.meta.dirname}/test/world-owner/native.worker.ts`,
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat"],
      },
    },
    environment: "node" as const,
    include,
    exclude: [
      ...configDefaults.exclude,
      "test/**/*.long-run.test.ts",
      ...(namesFiles ? [] : databaseOwned),
      ...(include === alone ? [] : alone),
    ],
    maxWorkers,
    sequence: { groupOrder },
  },
});

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    projects: [
      project("alone", 0, 1, alone),
      project("parallel", 1, workers, ["test/**/*.test.ts"]),
    ],
  },
});
