// test-tier: 0
// test-seconds: 5
// test-claim: A review can run just its named case and cannot pass on an empty selection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "vitest";

const cwd = path.resolve(import.meta.dirname, "../..");
const file = "tests/ci/tier-headers.test.mjs";
function run(...args) {
  const { status, stdout, stderr } = spawnSync("pnpm", ["run", "test:one", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { status, output: stdout + stderr };
}

it("selects one named case from a file outside its package", () => {
  const { status, output } = run(file, "-t", "reads a test", "--reporter=verbose");
  assert.equal(status, 0, output);
  assert.match(output, /1 passed \(1\)/u);
  assert.match(output, /1 passed \| 2 skipped/u);
});

it("rejects a non-test path and a name matching no case", () => {
  const invalid = run("package.json");
  assert.equal(invalid.status, 1);
  assert.match(invalid.output, /Not a test file: package.json/u);
  const missing = run(file, "--testNamePattern=absent-case");
  assert.equal(missing.status, 1, missing.output);
  assert.match(missing.output, /No test matched/u);
});

it("stays idle without a file", () => {
  const { status, output } = run();
  assert.equal(status, 0, output);
  assert.match(output, /No test file supplied/u);
  assert.doesNotMatch(output, /Test Files/u);
});

it("shows the focused command in the testing guide", () => {
  assert.ok(
    readFileSync(path.join(cwd, "docs/runbooks/testing.md"), "utf8").includes(
      `pnpm run test:one ${file} -t "reads a test"`,
    ),
  );
});
