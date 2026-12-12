// The tier lists' budgets (docs/runbooks/testing.md, "Test tiers"), from the seconds each list
// records. The budgets are the issue 726 figures, plus the owner-approved 1200-second
// dedicated scenario lane (#964), written here independently of the lists.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  allTierEntries,
  root,
  tierBudgetProblems,
  tierListDirectories,
} from "../../scripts/test-tiers.mjs";
import { initializeTimings } from "../../scripts/test-timings-artifact.mjs";

it("holds every listed file within its tier's per-file budget and each tier within its total", () => {
  const budgets = JSON.parse(readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"));
  expect(budgets.tierSeconds).toEqual({ 0: 30, 1: 60, 2: 60 });
  expect(budgets.tierTotalSeconds).toEqual({ 1: 600, 2: 4800 });
  const regeneration = "packages/simulator/test/conformance/regenerate.journey.test.ts";
  expect(tierBudgetProblems([[regeneration, { tier: 2, seconds: 80 }]], budgets)).toEqual([]);
  expect(tierBudgetProblems([[regeneration, { tier: 2, seconds: 81 }]], budgets)).toEqual([
    `${regeneration}: 81 s, over tier 2's 80 s per file`,
  ]);
  expect(tierBudgetProblems(allTierEntries(tierListDirectories()), budgets)).toEqual([]);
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

// The per-file budget at run time (scripts/test-file-limit.mjs): fixture files under their own tier
// list run in a child Vitest with the limit module as setup file, each moving the clock the module
// reads forward by its seconds. The fixtures sit under node_modules/.cache, inside the checkout so
// the module reads their tier list, but named *.fixture.mjs so no check counts them as test files.
it("enforces tier defaults and the named allowances at run time", async () => {
  const cache = path.join(root, "node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "tier-budget-"));
  const timings = path.join(directory, "timings");
  await initializeTimings(timings);
  const fixtures = {
    "tier0-31s": [0, 31],
    "tier1-31s": [1, 31],
    "tier1-61s": [1, 61],
    "allowed-64s": [1, 64],
    "allowed-66s": [1, 66],
  };
  try {
    const scripts = path.join(directory, "scripts");
    await mkdir(scripts);
    for (const module of ["test-tiers.mjs", "test-file-limit.mjs"])
      await copyFile(path.join(root, "scripts", module), path.join(scripts, module));
    const budgets = JSON.parse(
      readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"),
    );
    budgets.fileSeconds = { "allowed-64s.fixture.mjs": 65, "allowed-66s.fixture.mjs": 65 };
    await writeFile(path.join(scripts, "test-file-limit.json"), JSON.stringify(budgets));
    const list = {};
    for (const [name, [tier, seconds]] of Object.entries(fixtures)) {
      list[`${name}.fixture.mjs`] = { tier, seconds, claim: name, reason: "fixture" };
      await writeFile(
        path.join(directory, `${name}.fixture.mjs`),
        `import { it } from "vitest";
it("takes ${seconds} s by the limit's clock", () => {
  const now = performance.now.bind(performance);
  performance.now = () => now() + ${seconds * 1000};
});
`,
      );
    }
    await writeFile(path.join(directory, "test-tiers.json"), JSON.stringify(list));
    await writeFile(
      path.join(directory, "vitest.config.mjs"),
      `import { testTimingPlugins } from ${JSON.stringify(path.join(root, "scripts/test-timings-config.mjs"))}; export default { plugins: testTimingPlugins(), test: { include: ["*.fixture.mjs"], environment: "node", setupFiles: [${JSON.stringify(path.join(scripts, "test-file-limit.mjs"))}] } };
`,
    );
    const { CLOCKGROVE_TEST_TIER: _tier, ...environment } = process.env;
    const run = spawnSync(path.join(root, "node_modules/.bin/vitest"), ["run", "--reporter=dot"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...environment, NO_COLOR: "1", CLOCKGROVE_TEST_TIMINGS_DIR: timings },
    });
    const output = run.stdout + run.stderr;
    expect(run.status, output).toBe(1);
    expect(output).toMatch(
      /tier0-31s\.fixture\.mjs took 31\.\d s, over the 30 s per-file budget of tier 0/u,
    );
    expect(output).toMatch(
      /tier1-61s\.fixture\.mjs took 61\.\d s, over the 60 s per-file budget of tier 1/u,
    );
    expect(output).toMatch(
      /allowed-66s\.fixture\.mjs took 66\.\d s, over the 65 s per-file budget/u,
    );
    expect(output).not.toMatch(/allowed-64s\.fixture\.mjs took/u);
    expect(output).not.toMatch(/tier1-31s\.fixture\.mjs took/u);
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
    expect(artifact.complete).toBe(true);
    expect(artifact.files.map(({ file, result }) => [path.basename(file), result])).toEqual([
      ["allowed-64s.fixture.mjs", "passed"],
      ["allowed-66s.fixture.mjs", "failed"],
      ["tier0-31s.fixture.mjs", "failed"],
      ["tier1-31s.fixture.mjs", "passed"],
      ["tier1-61s.fixture.mjs", "failed"],
    ]);
    expect(artifact.files.every(({ seconds }) => Number.isFinite(seconds) && seconds >= 0)).toBe(
      true,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
