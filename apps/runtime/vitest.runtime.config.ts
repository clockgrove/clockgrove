import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { relative } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { freeMemory } from "../../scripts/lib/free-memory.mjs";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import {
  outsideTier,
  readTierList,
  selectedTiers,
  shareOfFiles,
} from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";
import { worldOwnerWorker } from "./test/world-owner/worker-bundle.js";

writeSourceLists();

// `pnpm test:db` runs the PostgreSQL files that scripts/database/test.mjs names, through this
// config. A bare `pnpm test:runtime` leaves exactly those files to it, so no file runs twice and a
// file test:db does not name still runs here. A run that names its files (test:db, the recovery
// journeys) excludes nothing. Every run starts one shared PostgreSQL server in its global setup
// (@clockgrove/testkit, issue 586); each test borrows a fresh copy of its migrated template, so the
// files run in parallel on at most half the CPUs and in the memory there is, native files first (issue 1191).
const databaseOwned = [
  ...readFileSync(new URL("../../scripts/database/test.mjs", import.meta.url), "utf8").matchAll(
    /"apps\/runtime\/(test\/[\w.-]+\.postgres\.test\.ts)"/gu,
  ),
].map((match) => match[1] as string);
if (databaseOwned.length === 0) throw new Error("scripts/database/test.mjs names no runtime files");
const namesFiles = process.argv.slice(2).some((argument) => argument.endsWith(".test.ts"));
// A run of one tier (CLOCKGROVE_TEST_TIER, docs/runbooks/testing.md "Test tiers") leaves test:db only
// its tier 0 files and runs the rest of that tier itself.
const tiers = selectedTiers();
const tierList = readTierList(import.meta.dirname);
const leftToDatabase = databaseOwned.filter((file) => !tiers || tierList[file]?.tier === 0);
// A run that names files, or names nothing and takes them all, can hold tier 1's local worlds too.
const named = process.argv.slice(2).filter((argument) => /\.test\.ts$/u.test(argument));
const holdsLocalWorlds = tiers
  ? tiers.includes(1)
  : named.length === 0 ||
    Object.entries(tierList).some(
      ([file, { tier }]) => tier === 1 && named.some((argument) => argument.endsWith(file)),
    );
// Twelve lanes of local worlds filled a 9 GB limit and timed out. A lane takes about half of this;
// the other half is for the shared server and build, and for a command that runs beside the tests.
const MEMORY_PER_LANE = 2 * 2 ** 30;
const workers = Math.max(
  1,
  Math.min(Math.floor(availableParallelism() / 2), Math.floor(freeMemory() / MEMORY_PER_LANE)),
);

// Files that take close to the per-file limit on their own run one at a time, after the rest
// (Vitest gives an isolated one-worker project of group 0 its own group, last).
// native.postgres: 59 s to 66 s alone on the base commit in three runs (issue 586, a 24-CPU
// loopback-mode machine), so any neighbour pushes it past 60 s.
// The approvals journey starts its own world and exercises three effect outcomes before its 55 s deadline.
// Authoring recovery replaces workerd repeatedly. Run both exhaustive authoring contracts
// before the parallel files so PostgreSQL and worker startups stay within the per-file limit.
// The paired learning journey competes with simultaneous local world launches for its 60 s tier.
const alone = [
  // It holds each place to one second of wall clock, which neighbours on the same CPUs use up.
  "test/town-advance.postgres.test.ts",
  // Concurrent local world launches and private PostgreSQL setup compete for CPU (#1840).
  "test/cave-private-game.journey.postgres.test.ts",
  // Wickerfold runs two worlds concurrently for three nights and timed out beside other tests (#2191).
  "test/play-clock-wickerfold.journey.postgres.test.ts",
  // Concurrent Worker startups competed with the sound command’s two-second turn deadline (#2718).
  "test/play-turn-media.journey.postgres.test.ts",
  "test/private-game-referee.journey.postgres.test.ts",
  "test/visitor-journal.journey.postgres.test.ts",
  // Competing Worker builds pushed the guest journeys' sequential visitor events past 30 s (#1766).
  "test/guest-shared-join.journey.postgres.test.ts",
  "test/guest-shared-speech.journey.postgres.test.ts",
  "test/guest-shared-attempt.journey.postgres.test.ts",
  "test/guest-shared-go.journey.postgres.test.ts",
  "test/guest-shared-open.journey.postgres.test.ts",
  "test/guest-shared-refusals.journey.postgres.test.ts",
  "test/guest-private-attempt.journey.postgres.test.ts",
  "test/guest-private-events.journey.postgres.test.ts",
  // The perception journey hit its 30 s tier limit alongside other native tests in the merge queue (#1514).
  "test/perception-feed.journey.postgres.test.ts",
  "test/north-star-learning.journey.postgres.test.ts",
  "test/native.postgres.test.ts",
  "test/dev-world-approvals.journey.postgres.test.ts",
  "test/authoring-workflow-recovery.postgres.test.ts",
  "test/authoring-workflow-cancellation.postgres.test.ts",
];

// The native files run their child tests in the parent's process (issue 723), so their files share
// a test process and its one runtime: no isolation between them. A file that declares
// `needsOwnDatabaseServer` stays isolated, since that declaration is module state the next file
// in a shared process would inherit.
const native = readdirSync(new URL("test", import.meta.url), { recursive: true, encoding: "utf8" })
  .map((file) => `test/${file.replaceAll("\\", "/")}`)
  .filter((file) => file.endsWith(".test.ts") && !file.endsWith(".long-run.test.ts"))
  .filter((file) => !alone.includes(file))
  .filter((file) => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    return (
      /runNativeWorldOwner(?:Process|Journey)\(/u.test(source) &&
      !source.includes("needsOwnDatabaseServer")
    );
  });
if (native.length === 0) throw new Error("apps/runtime/test has no native world owner file");

const project = (
  name: string,
  groupOrder: number,
  maxWorkers: number,
  include: string[],
  { isolate = true, exclude = [] as string[] } = {},
) => ({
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
  plugins: testTimingPlugins(),
  test: {
    name,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [
      `${import.meta.dirname}/../../scripts/test-file-limit.mjs`,
      // Files sharing a process (`isolate: false`) share `process.env`; each file's changes end with it.
      ...(isolate
        ? []
        : [`${import.meta.dirname}/../../packages/testkit/src/restore-environment.mjs`]),
    ],
    // The first project's setup starts the run's server; the next finds it and reuses it.
    // The same for the native world owner's Worker bundle (issue 723).
    globalSetup: [`${import.meta.dirname}/test/run-setup.ts`],
    provide: {
      runtimeWorker: worldOwnerWorker,
      // Tier 1's local worlds share one build of the local Worker, as the `alone` files do.
      buildsLocalWorker: include === alone || holdsLocalWorlds,
    },
    environment: "node" as const,
    isolate,
    include,
    exclude: [
      ...configDefaults.exclude,
      "test/**/*.long-run.test.ts",
      ...(namesFiles ? [] : leftToDatabase),
      ...outsideTier(import.meta.dirname),
      // Quality runs these in the runtime package's own `test` (scripts/ci/change-checks.mjs).
      ...(process.env.CLOCKGROVE_RUNTIME_FILES === "postgres"
        ? ["test/**/!(*.postgres).test.ts"]
        : []),
      ...(include === alone ? [] : alone),
      ...exclude,
    ],
    maxWorkers,
    // A tier can leave a project with no files.
    passWithNoTests: tiers !== undefined,
    sequence: { groupOrder },
  },
});

/**
 * Spreads a tier's longest local worlds among its native files. Such a world keeps three CPUs busy
 * and a native journey about one, so two of them at once starve each other while, before them, the
 * native files leave half of CI's four CPUs idle. Decision: 40 s by a file's own `test-seconds`,
 * which spreads nine files; each costs the lane that takes it one new native process.
 */
class LongWorldsApart extends BaseSequencer {
  /** A tier or nightly share (`--shard`) takes its files by their own `test-seconds`. */
  override async shard(files: TestSpecification[]) {
    const { shard } = this.ctx.config;
    if (!shard) return files;
    const timed = files.map((file) => {
      const name = relative(import.meta.dirname, file.moduleId).replaceAll("\\", "/");
      return { file, name, seconds: tierList[name]?.seconds ?? 0 };
    });
    return shareOfFiles(
      timed,
      shard,
      tiers?.length === 1 && tiers[0] === 1 ? import.meta.dirname : undefined,
    ).map(({ file }) => file);
  }

  override async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    const long = sorted.filter(
      ({ project: { name }, moduleId }) =>
        name === "parallel" &&
        (tierList[relative(import.meta.dirname, moduleId)]?.seconds ?? 0) >= 40,
    );
    const rest = sorted.filter((file) => !long.includes(file));
    const first = rest.findIndex(({ project: { name } }) => name === "native");
    const count = rest.filter(({ project: { name } }) => name === "native").length;
    // From the last place to the first, so each insertion leaves the earlier places as they were.
    for (const [index, file] of [...long.entries()].reverse())
      rest.splice(
        Math.max(0, first) + Math.floor(((index + 1) * count) / (long.length + 1)),
        0,
        file,
      );
    return rest;
  }
}

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    // `--changed <base>` (a pull request's runtime files, issue 1142) selects by the module graph
    // alone: Vitest's default triggers rerun every file when any package.json or another package's
    // Vitest config changes, which no runtime test imports. runtime.yml runs every file after merge.
    forceRerunTriggers: [],
    ...((tiers || process.argv.some((arg) => arg.startsWith("--shard="))) && {
      sequence: { sequencer: LongWorldsApart },
    }),
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    projects: [
      project("alone", 0, 1, alone),
      // One group of `workers` lanes (issue 1191). Vitest queues a group's projects by name, so the
      // native files go first, and a lane whose next file is native keeps its process and runtime:
      // one Miniflare per lane. The isolated files fill each lane as the native files run out, but for
      // a tier's longest (LongWorldsApart).
      // One serial lane made tier 1's native files 286–423 s on CI's 4 CPUs; two lanes, 168–271 s.
      project("native", 1, workers, native, { isolate: false }),
      project("parallel", 1, workers, ["test/**/*.test.ts"], { exclude: native }),
    ],
  },
});
