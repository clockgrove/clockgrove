// The tier lists' budgets (docs/runbooks/testing.md, "Test tiers"), from the seconds each list
// records. The budgets are the issue 726 figures, written here independently of the lists.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  allTierEntries,
  root,
  tierBudgetProblems,
  tierListDirectories,
} from "../../scripts/test-tiers.mjs";

it("holds every listed file within its tier's per-file budget and each tier within its total", () => {
  const budgets = JSON.parse(readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"));
  expect(budgets.tierSeconds).toEqual({ 0: 15, 1: 60, 2: 60 });
  expect(budgets.tierTotalSeconds).toEqual({ 1: 600, 2: 3600 });
  expect(tierBudgetProblems(allTierEntries(tierListDirectories()), budgets)).toEqual([]);
  expect(
    tierBudgetProblems(
      [
        ["a/x.test.ts", { tier: 0, seconds: 15.1 }],
        ["a/y.test.ts", { tier: 1, seconds: 60 }],
        ["a/z.long-run.test.ts", { tier: 2, seconds: 3601 }],
      ],
      budgets,
    ),
  ).toEqual([
    "a/x.test.ts: 15.1 s, over tier 0's 15 s per file",
    "tier 2: 3601 s in total, over its 3600 s",
  ]);
});

// The per-file budget at run time (scripts/test-file-limit.mjs): fixture files under their own tier
// list run in a child Vitest with the limit module as setup file, each moving the clock the module
// reads forward by its seconds. The fixtures sit under node_modules/.cache, inside the checkout so
// the module reads their tier list, but named *.fixture.mjs so no check counts them as test files.
it("fails a tier 0 file over 15 s and a tier 1 file over 60 s, naming each, at run time", async () => {
  const cache = path.join(root, "node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "tier-budget-"));
  const fixtures = { "tier0-16s": [0, 16], "tier1-16s": [1, 16], "tier1-61s": [1, 61] };
  try {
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
      `export default { test: { include: ["*.fixture.mjs"], environment: "node", setupFiles: [${JSON.stringify(path.join(root, "scripts/test-file-limit.mjs"))}] } };
`,
    );
    const { CLOCKGROVE_TEST_TIER: _tier, ...environment } = process.env;
    const run = spawnSync(path.join(root, "node_modules/.bin/vitest"), ["run"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...environment, NO_COLOR: "1" },
    });
    const output = run.stdout + run.stderr;
    const relative = path.relative(root, directory).replaceAll("\\", "/");
    expect(run.status, output).toBe(1);
    expect(output).toMatch(
      new RegExp(
        `${relative}/tier0-16s\\.fixture\\.mjs took 16\\.\\d s, over the 15 s per-file budget of tier 0`,
      ),
    );
    expect(output).toMatch(
      new RegExp(
        `${relative}/tier1-61s\\.fixture\\.mjs took 61\\.\\d s, over the 60 s per-file budget of tier 1`,
      ),
    );
    expect(output).not.toMatch(/tier1-16s\.fixture\.mjs took/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
