// test-tier: 0
// test-seconds: 21.0
// test-claim: A review can run just its named case and cannot pass on an empty selection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "vitest";
import { parse } from "yaml";

const cwd = path.resolve(import.meta.dirname, "../..");
const file = "tests/ci/tier-headers.test.mjs";
function run(...args) {
  const { status, stdout, stderr } = spawnSync("pnpm", ["run", "test:one", ...args], {
    cwd,
    encoding: "utf8",
    // Child runs include a deliberate failure and must not contribute suite timings.
    env: { ...process.env, CLOCKGROVE_TEST_TIMINGS_DIR: "" },
  });
  return { status, output: stdout + stderr };
}

it("selects one named case from a file outside its package", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-one-"));
  try {
    const report = path.join(directory, "result.json");
    const { status, output } = run(
      file,
      "-t",
      "reads a test",
      "--reporter=json",
      "--outputFile",
      report,
    );
    assert.equal(status, 0, output);
    const { testResults } = JSON.parse(readFileSync(report, "utf8"));
    assert.deepEqual(
      testResults.map((result) => result.name),
      [path.join(cwd, file)],
    );
    assert.deepEqual(
      testResults[0].assertionResults
        .filter((test) => test.status === "passed")
        .map((test) => test.title),
      ["reads a test's own header wherever a tier list is read"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("selects a replay file without running the rest of the replay suite", () => {
  const { status, output } = run(
    "tests/replay/journal-event-goldens.test.ts",
    "--reporter=verbose",
  );
  assert.equal(status, 0, output);
  assert.match(output, /journal-event-goldens\.test\.ts/u);
  assert.doesNotMatch(output, /journal-replay\.test\.ts/u);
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

it("registers the focused command once in each Pendulum validation list", () => {
  const workflow = readFileSync(path.join(cwd, ".github/workflows/pendulum.yml"), "utf8");
  const { env } = parse(workflow);
  for (const key of ["PENDULUM_VALIDATION", "PENDULUM_LOCAL_VALIDATION"]) {
    const commands = env[key].split(",").map((command) => command.trim());
    assert.deepEqual(
      commands.filter((command) => command === "pnpm run test:one"),
      ["pnpm run test:one"],
      key,
    );
  }
});
