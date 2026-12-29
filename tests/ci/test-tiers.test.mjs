// The tier lists' budgets (docs/runbooks/testing.md, "Test tiers"), from the seconds each list
// records. The budgets are the issue 726 figures, plus the owner-approved 1200-second
// dedicated scenario lane (#964), written here independently of the lists.
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { passedShares } from "../../scripts/ci/nightly-tier1.mjs";
import {
  allTierEntries,
  configTimeouts,
  readTierList,
  root,
  tier1Share,
  tierBudgetProblems,
  tierListDirectories,
  timeLimit,
} from "../../scripts/test-tiers.mjs";
import { initializeTimings } from "../../scripts/test-timings-artifact.mjs";

it("names a listed file over its tier's per-file budget and a tier over its total", () => {
  const budgets = JSON.parse(readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"));
  expect(budgets.tierSeconds).toEqual({ 0: 30, 1: 60, 2: 60 });
  expect(budgets.tierTotalSeconds).toEqual({ 1: 600, 2: 4800 });
  const regeneration = "packages/simulator/test/conformance/regenerate.journey.test.ts";
  expect(tierBudgetProblems([[regeneration, { tier: 2, seconds: 80 }]], budgets)).toEqual([]);
  expect(tierBudgetProblems([[regeneration, { tier: 2, seconds: 81 }]], budgets)).toEqual([
    `${regeneration}: 81 s, over tier 2's 80 s per file`,
  ]);
  expect(
    tierBudgetProblems(
      [
        ["a/x.test.ts", { tier: 0, seconds: 30.1 }],
        ["a/y.test.ts", { tier: 1, seconds: 60 }],
        ["a/z.long-run.test.ts", { tier: 2, seconds: 4801 }],
      ],
      budgets,
    ),
  ).toEqual([
    "a/x.test.ts: 30.1 s, over tier 0's 30 s per file",
    "tier 2: 4801 s in total, over its 4800 s",
  ]);
});

it("makes a config's timeouts guards against a hang, four times as long", () => {
  const config = {
    testTimeout: 30_000,
    hookTimeout: 60_000,
    expect: { requireAssertions: true, poll: { interval: 50, timeout: 30_000 } },
  };
  expect(timeLimit(30_000)).toBe(120_000);
  expect(configTimeouts(config)).toEqual({
    testTimeout: 120_000,
    hookTimeout: 240_000,
    expect: { requireAssertions: true, poll: { interval: 50, timeout: 60_000 } },
  });
  expect(configTimeouts({})).toEqual({});
});

// The per-file budget at run time (scripts/test-file-limit.mjs): fixture files under their own tier
// list run in a child Vitest with the limit module as setup file, each moving the clock the module
// reads forward by its seconds. The fixtures sit under node_modules/.cache, inside the checkout so
// the module reads their tier list, but named *.fixture.mjs so no check counts them as test files.
// A file over its budget passes with a report, on a GitHub runner also in its step summary; a file
// that fails its test or has no tier fails the run.
it("reports tier defaults and allowances and assembles independently captured Vitest seconds", async () => {
  const cache = path.join(root, "node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "tier-budget-"));
  const timings = path.join(directory, "timings");
  await initializeTimings(timings);
  const fixtures = {
    "tier0-32s": [0, 32],
    "tier0-34s": [0, 34],
    "tier1-31s": [1, 31],
    "tier1-67s": [1, 67],
    "allowed-64s": [1, 64],
    "allowed-72s": [1, 72],
  };
  try {
    const scripts = path.join(directory, "scripts");
    await mkdir(path.join(scripts, "database"), { recursive: true });
    for (const module of ["test-tiers.mjs", "test-file-limit.mjs", "database/test-context.mjs"])
      await copyFile(path.join(root, "scripts", module), path.join(scripts, module));
    const budgets = JSON.parse(
      readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"),
    );
    budgets.fileSeconds = { "allowed-64s.fixture.mjs": 65, "allowed-72s.fixture.mjs": 65 };
    await writeFile(path.join(scripts, "test-file-limit.json"), JSON.stringify(budgets));
    const list = {};
    for (const [name, [tier, seconds]] of Object.entries(fixtures)) {
      list[`${name}.fixture.mjs`] = { tier, seconds, claim: name, reason: "fixture" };
      await writeFile(
        path.join(directory, `${name}.fixture.mjs`),
        `import { expect, it } from "vitest";
it("takes ${seconds} s by the limit's clock", ({ task }) => {
  expect(task.timeout).toBe(120000);
  const now = performance.now.bind(performance);
  performance.now = () => now() + ${seconds * 1000};
});
`,
      );
    }
    await writeFile(path.join(directory, "test-tiers.json"), JSON.stringify(list));
    await writeFile(
      path.join(directory, "duration-reporter.mjs"),
      `import { writeFileSync } from "node:fs";
export default class {
  onTestRunEnd(modules) {
    writeFileSync(${JSON.stringify(path.join(directory, "durations.json"))}, JSON.stringify(modules.map(module => ({ file: module.moduleId, milliseconds: module.diagnostic().duration }))));
  }
}
`,
    );
    await writeFile(
      path.join(directory, "vitest.config.mjs"),
      `import { testTimingPlugins } from ${JSON.stringify(path.join(root, "scripts/test-timings-config.mjs"))}; export default { plugins: testTimingPlugins(), test: { include: ["*.fixture.mjs"], environment: "node", testTimeout: 30000, hookTimeout: 30000, expect: { poll: { timeout: 30000 } }, setupFiles: [${JSON.stringify(path.join(scripts, "test-file-limit.mjs"))}] } };
`,
    );
    const { CLOCKGROVE_TEST_TIER: _tier, GITHUB_STEP_SUMMARY: _step, ...environment } = process.env;
    const summary = path.join(directory, "summary.md");
    const run = spawnSync(
      path.join(root, "node_modules/.bin/vitest"),
      ["run", "--maxWorkers=4", "--reporter=dot", "--reporter=./duration-reporter.mjs"],
      {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...environment,
          NO_COLOR: "1",
          GITHUB_STEP_SUMMARY: summary,
          CLOCKGROVE_TEST_TIMINGS_DIR: timings,
        },
      },
    );
    const output = run.stdout + run.stderr;
    expect(run.status, output).toBe(0);
    const slow = readFileSync(summary, "utf8").trimEnd().split("\n").sort();
    expect(slow).toHaveLength(4);
    for (const [index, [name, seconds, budget]] of [
      ["allowed-72s", 72, "65 s per-file budget of tier 1"],
      ["tier0-32s", 32, "30 s per-file budget of tier 0"],
      ["tier0-34s", 34, "30 s per-file budget of tier 0"],
      ["tier1-67s", 67, "60 s per-file budget of tier 1"],
    ].entries())
      expect(slow[index]).toMatch(
        new RegExp(
          `^- Slow test: ${name}\\.fixture\\.mjs took ${seconds}\\.\\d s, over the ${budget}; reported, not failed`,
          "u",
        ),
      );
    const assemble = spawnSync(
      process.execPath,
      [path.join(root, "scripts/test-timings-artifact.mjs"), "assemble", timings],
      { cwd: root, encoding: "utf8" },
    );
    expect(assemble.status, assemble.stdout + assemble.stderr).toBe(0);
    const artifact = JSON.parse(readFileSync(path.join(timings, "timings.json"), "utf8"));
    const reports = readdirSync(timings).filter((name) => /^run-.*\.json$/u.test(name));
    expect(reports).toHaveLength(1);
    const report = JSON.parse(readFileSync(path.join(timings, reports[0]), "utf8"));
    expect(artifact.files).toEqual(
      [...report.files].sort((left, right) => left.file.localeCompare(right.file)),
    );
    expect(artifact.versions.node).toBe(process.versions.node);
    expect(artifact.versions.vitest).toBe(
      JSON.parse(readFileSync(path.join(root, "node_modules/vitest/package.json"), "utf8")).version,
    );
    for (const name of ["typescript", "@typescript/native"])
      expect(artifact.versions[name]).toBe(
        JSON.parse(readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8"))
          .version,
      );
    const durations = JSON.parse(readFileSync(path.join(directory, "durations.json"), "utf8"));
    expect(durations).toHaveLength(artifact.files.length);
    for (const { file, milliseconds } of durations) {
      expect(milliseconds).toBeGreaterThan(0);
      expect(artifact.files.find((row) => row.file === path.relative(root, file)).seconds).toBe(
        milliseconds / 1000,
      );
    }
    expect(artifact.complete).toBe(true);
    expect(artifact.files.map(({ file, result }) => [path.basename(file), result])).toEqual([
      ["allowed-64s.fixture.mjs", "passed"],
      ["allowed-72s.fixture.mjs", "passed"],
      ["tier0-32s.fixture.mjs", "passed"],
      ["tier0-34s.fixture.mjs", "passed"],
      ["tier1-31s.fixture.mjs", "passed"],
      ["tier1-67s.fixture.mjs", "passed"],
    ]);
    expect(artifact.files.every(({ seconds }) => Number.isFinite(seconds) && seconds >= 0)).toBe(
      true,
    );
    await writeFile(
      path.join(directory, "unlisted.fixture.mjs"),
      'import { it } from "vitest";\nit("has no tier", () => {});\n',
    );
    const { CLOCKGROVE_TEST_TIMINGS_DIR: _timings, ...elsewhere } = environment;
    const reported = spawnSync(
      path.join(root, "node_modules/.bin/vitest"),
      ["run", "--maxWorkers=4", "--reporter=default"],
      { cwd: directory, encoding: "utf8", env: { ...elsewhere, NO_COLOR: "1", CI: "true" } },
    );
    const printed = reported.stdout + reported.stderr;
    for (const [name, seconds, budget] of [
      ["tier0-34s", 34, "30 s per-file budget of tier 0"],
      ["tier1-67s", 67, "60 s per-file budget of tier 1"],
      ["allowed-72s", 72, "65 s per-file budget of tier 1"],
    ])
      expect(printed).toMatch(
        new RegExp(
          `${name}\\.fixture\\.mjs took ${seconds}\\.\\d s, over the ${budget}; reported, not failed \\(docs/runbooks/testing\\.md\\)`,
          "u",
        ),
      );
    expect(printed).not.toMatch(/(?:allowed-64s|tier1-31s)\.fixture\.mjs took/u);
    expect(printed).toMatch(/allowed-64s\.fixture\.mjs ran 64\.\d s of its 65 s per-file budget/u);
    expect(printed).toMatch(/tier1-31s\.fixture\.mjs ran 31\.\d s of its 60 s per-file budget/u);
    expect(printed).toMatch(/unlisted\.fixture\.mjs has no tier/u);
    expect(printed).toMatch(/Test Files\s+1 failed \| 6 passed \(7\)/u);
    expect(reported.status, printed).toBe(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("preserves each project's duration and failure when projects select the same file", async () => {
  const directory = await mkdtemp(path.join(root, "node_modules/.cache/timing-projects-"));
  const timings = path.join(directory, "timings");
  try {
    await initializeTimings(timings);
    await writeFile(
      path.join(directory, "shared.fixture.mjs"),
      `import { expect, it } from "vitest";
it("uses the project's outcome", () => { expect(process.env.PROJECT_OUTCOME).toBe("passed"); });
`,
    );
    await writeFile(
      path.join(directory, "duration-reporter.mjs"),
      `import { writeFileSync } from "node:fs";
export default class {
  onTestRunEnd(modules) {
    writeFileSync(${JSON.stringify(path.join(directory, "durations.json"))}, JSON.stringify(modules.map(module => ({ milliseconds: module.diagnostic().duration, result: module.state() }))));
  }
}
`,
    );
    await writeFile(
      path.join(directory, "vitest.config.mjs"),
      `import { testTimingPlugins } from ${JSON.stringify(path.join(root, "scripts/test-timings-config.mjs"))};
export default { plugins: testTimingPlugins(), test: { projects: ["failed", "passed"].map(name => ({ test: { name, include: ["shared.fixture.mjs"], environment: "node", env: { PROJECT_OUTCOME: name }, testTimeout: 30000, hookTimeout: 30000 } })) } };
`,
    );
    const run = spawnSync(
      path.join(root, "node_modules/.bin/vitest"),
      ["run", "--maxWorkers=4", "--reporter=dot", "--reporter=./duration-reporter.mjs"],
      {
        cwd: directory,
        encoding: "utf8",
        env: { ...process.env, CLOCKGROVE_TEST_TIMINGS_DIR: timings },
      },
    );
    expect(run.status, run.stdout + run.stderr).toBe(1);
    const assemble = spawnSync(
      process.execPath,
      [path.join(root, "scripts/test-timings-artifact.mjs"), "assemble", timings],
      { cwd: root, encoding: "utf8" },
    );
    expect(assemble.status, assemble.stdout + assemble.stderr).toBe(0);
    const durations = JSON.parse(readFileSync(path.join(directory, "durations.json"), "utf8"));
    expect(durations.map(({ result }) => result).sort()).toEqual(["failed", "passed"]);
    expect(durations.every(({ milliseconds }) => milliseconds > 0)).toBe(true);
    const artifact = JSON.parse(readFileSync(path.join(timings, "timings.json"), "utf8"));
    expect(artifact.files).toEqual([
      {
        file: path.relative(root, path.join(directory, "shared.fixture.mjs")),
        seconds: durations.reduce((sum, row) => sum + row.milliseconds / 1000, 0),
        result: "failed",
        failures: ["uses the project's outcome"],
      },
    ]);
    expect(artifact.complete).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("runs every tier 1 runtime file in exactly one of the scheduled shares, evenly by seconds", async () => {
  const quality = readFileSync(path.join(root, ".github/workflows/quality.yml"), "utf8");
  const qualification = readFileSync(
    path.join(root, ".github/workflows/qualification.yml"),
    "utf8",
  );
  // The protected workflow moves separately. Exactly one workflow owns the whole matrix.
  const owners = [quality, qualification].filter((text) => text.includes("  tier1:\n"));
  expect(owners).toHaveLength(1);
  const [workflow] = owners;
  const shares = JSON.parse(/^ +share: (\[\d.*\])$/mu.exec(workflow)[1]);
  expect(shares).toHaveLength(qualification.includes("  node24:") ? 26 : 5);
  expect(shares).toEqual(Array.from({ length: shares.length }, (_, i) => i + 1));
  expect(workflow).toContain("name: Run tier 1\n        timeout-minutes: 10");
  // The existing workflow and the separately delivered matrix expression must agree.
  if (workflow.includes("  trace-tier1:\n")) {
    expect(workflow).toContain("name: tier1 (${{ matrix.share }}/${{ strategy.job-total }})");
    expect(workflow).toContain(
      "test:tier1 --share=${{ matrix.share }}/${{ strategy.job-total }}\n",
    );
  }
  const expanded = workflow.replaceAll("${{ strategy.job-total }}", String(shares.length));
  expect(expanded).toContain(`name: tier1 (\${{ matrix.share }}/${shares.length})`);
  expect(expanded).toContain(`test:tier1 --share=\${{ matrix.share }}/${shares.length}\n`);
  if (workflow === qualification) {
    expect(quality).toContain(
      qualification.includes("  node24:") ? "needs: [commands]" : "needs: [commands, node24]",
    );
    expect(
      [quality, qualification].filter((text) => text.includes("node scripts/ci/node24.mjs")),
    ).toHaveLength(1);
    expect(quality).not.toContain("needs.tier1");
    expect(workflow).toContain(
      "github.event_name == 'schedule' || (!inputs.hosted && inputs.only == 'tier1')",
    );
  } else {
    expect(quality).toContain("needs: [commands, node24, tier1]");
    expect(quality).toContain(
      'if [ "$GITHUB_EVENT_NAME" = merge_group ]; then test "$TIER1" = success; fi',
    );
  }
  const candidate = "a".repeat(40);
  const jobs = shares.map((index) => ({
    name: `tier1 (${index}/${shares.length}) ${candidate}`,
    conclusion: "success",
  }));
  expect(passedShares(jobs, candidate)).toBe(true);
  const resized = [1, 2].map((index) => ({
    name: `tier1 (${index}/2) ${candidate}`,
    conclusion: "success",
  }));
  expect(passedShares(resized, candidate)).toBe(true);
  expect(passedShares(resized.slice(0, 1), candidate)).toBe(false);
  expect(passedShares(jobs, "b".repeat(40))).toBe(false);
  expect(passedShares(jobs.slice(1), candidate)).toBe(false);
  jobs[0].conclusion = "failure";
  expect(passedShares(jobs, candidate)).toBe(false);
  const runtime = path.join(root, "apps/runtime");
  const tierList = readTierList(runtime);
  const list = ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", "--json"];
  const lists = [];
  // Bound parallel config loads on the four-core runners.
  for (let i = 0; i < shares.length; i += 2) {
    lists.push(
      ...(await Promise.all(
        shares.slice(i, i + 2).map(async (share) => {
          const { stdout } = await promisify(execFile)(
            process.execPath,
            [...list, "--config", "apps/runtime/vitest.runtime.config.ts"].concat(
              `--shard=${share}/${shares.length}`,
            ),
            { cwd: root, env: { ...process.env, CLOCKGROVE_TEST_TIER: "1" } },
          );
          return JSON.parse(stdout.slice(stdout.indexOf("["))).map(({ file }) =>
            path.relative(runtime, file),
          );
        }),
      )),
    );
  }
  const tier1 = Object.keys(tierList).filter((file) => tierList[file].tier === 1);
  expect(lists.flat().sort()).toEqual(tier1.sort());
  const entries = allTierEntries(tierListDirectories()).filter(([, entry]) => entry.tier === 1);
  const deals = shares.map((index) => tier1Share({ index, count: shares.length }));
  expect(
    deals
      .flat()
      .map((file) => file.name)
      .sort(),
  ).toEqual(entries.map(([file]) => file).sort());
  for (const [index, files] of lists.entries())
    expect(files.sort()).toEqual(
      deals[index]
        .filter((file) => file.name.startsWith("apps/runtime/"))
        .map((file) => file.name.slice("apps/runtime/".length))
        .sort(),
    );
  const seconds = deals.map((files) => files.reduce((sum, file) => sum + file.seconds, 0));
  if (qualification.includes("  node24:")) expect(Math.max(...seconds)).toBeLessThan(600);
  // Dealt longest first to the emptiest share, so none is ahead by more than a short file.
  expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThan(30);
});

it("reports tier 1 timing drift in both directions without failing assembly", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "tier1-drift-"));
  try {
    const entries = allTierEntries(tierListDirectories()).filter(
      ([, entry]) => entry.tier === 1 && entry.seconds >= 10,
    );
    const files = [2, 0.5, 1.1, 0].map((factor, index) => {
      const [file, entry] = entries[index];
      return { file, seconds: entry.seconds * factor, result: factor ? "passed" : "pending" };
    });
    await writeFile(
      path.join(directory, "versions.json"),
      JSON.stringify({ identity: { job: "tier1" } }),
    );
    await writeFile(
      path.join(directory, "run-share.json"),
      JSON.stringify({ files, complete: false, errors: 0 }),
    );
    const { stderr } = await promisify(execFile)(process.execPath, [
      path.join(root, "scripts/test-timings-artifact.mjs"),
      "assemble",
      directory,
    ]);
    expect(
      stderr
        .trim()
        .split("\n")
        .filter((line) => line.startsWith("Tier 1 timing drift:"))
        .sort(),
    ).toEqual(
      files
        .slice(0, 2)
        .map(
          ({ file, seconds }, index) =>
            `Tier 1 timing drift: ${file} measured ${seconds.toFixed(1)} s, declared ${entries[index][1].seconds} s`,
        )
        .sort(),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
