#!/usr/bin/env node
// pnpm run goldens:regenerate: accepts the scenario references (goldens/<scenario>.json, a file of
// hashes) the conformance suite reports as mismatches. It runs the suite, moves each
// goldens/<scenario>.actual.json reference the suite wrote over the committed one, and runs the suite
// again. Then it runs each Wave 1 long run (scripts/ci/qualify-wave1-long-runs.mjs) found under the
// worlds root once in Node, a few minutes in all, and rewrites its long-runs/goldens/<scenario>.json
// reference when the bytes differ. Then it replays every scenario of each pack with references under
// packages/simulator/test/fixtures/ (a directory with manifest.json and goldens/) in Node with the checks
// the simulator's tests make of those packs, accepts their golden mismatches the same way and replays
// them again. Any other failure, or a refused, crashed or failing long run (one
// that fails a check of scripts/ci/qualify-wave1-long-run-checks.mjs), leaves every
// reference exactly as it was. The full outputs of the conformance runs stay under the checkout's
// .scenario-outputs/<pack path>/<scenario>/, git-ignored, for review.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SIMULATOR = join(REPO_ROOT, "packages", "simulator");
const SUITE = "test/conformance/conformance.test.ts";
// The worlds root is always the checkout's worlds/, whatever the environment holds; only an explicit
// `--worlds=<dir>` argument (the command's journey test, on a temporary copy) names another one.
const WORLDS_ARGUMENT = "--worlds=";
const worldsArgument = process.argv.slice(2).find((arg) => arg.startsWith(WORLDS_ARGUMENT));
const WORLDS = resolve(
  worldsArgument === undefined
    ? join(REPO_ROOT, "worlds")
    : worldsArgument.slice(WORLDS_ARGUMENT.length),
);
// The test fixture packs are the checkout's; a run on another worlds root leaves them alone.
const FIXTURES = worldsArgument === undefined ? join(SIMULATOR, "test", "fixtures") : null;
const ROOTS = FIXTURES === null ? [WORLDS] : [WORLDS, FIXTURES];
const ACTUAL = ".actual.json";
const GOLDEN_CHECK = "golden-match";
// A scenario without a reference also fails the layout check; that line is accepted together with the
// golden-match actual the suite wrote for the same scenario of the same pack.
const MISSING_GOLDEN =
  /^(?:\w+: )?pack "([^"]+)": check "scenario-golden-layout": scenario (\S+) has no golden$/;

const vitest = join(
  dirname(createRequire(join(SIMULATOR, "package.json")).resolve("vitest/package.json")),
  "vitest.mjs",
);
const reportDirectory = mkdtempSync(join(tmpdir(), "clockgrove-goldens-"));

/** Every goldens/*.actual.json under the worlds and fixtures roots, with its bytes. */
function actualFiles(directory = null, found = new Map()) {
  if (directory === null) {
    for (const root of ROOTS) actualFiles(root, found);
    return found;
  }
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) actualFiles(path, found);
    else if (basename(directory) === "goldens" && entry.name.endsWith(ACTUAL))
      found.set(path, readFileSync(path));
  }
  return found;
}

/** Runs the suite; returns the failures, each `{ name, checks, actuals }`, or null when it passed. */
function runSuite(pass) {
  const report = join(reportDirectory, `run-${pass}.json`);
  console.info(`goldens:regenerate: conformance run ${pass}: ${SUITE}`);
  const run = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      "--config",
      join(REPO_ROOT, "scripts", "goldens-regenerate.vitest.config.ts"),
      SUITE,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
    ],
    {
      cwd: SIMULATOR,
      stdio: "inherit",
      env: {
        ...process.env,
        CLOCKGROVE_CONFORMANCE_WORLDS: WORLDS,
        CLOCKGROVE_CONFORMANCE_EVERY_SCENARIO: "1",
      },
    },
  );
  let results;
  try {
    results = JSON.parse(readFileSync(report, "utf8"));
  } catch {
    const reason = run.error?.message ?? `exit ${run.status ?? run.signal}`;
    return [
      {
        name: `vitest wrote no report (${reason})`,
        problems: [],
        checks: [],
        actuals: [],
      },
    ];
  }
  if (run.status === 0 && results.success) return null;
  const failures = [];
  for (const file of results.testResults) {
    const failed = file.assertionResults.filter((test) => test.status === "failed");
    for (const test of failed) failures.push(describe(test.fullName, test.failureMessages));
    if (file.status === "failed" && failed.length === 0)
      failures.push(describe(relative(REPO_ROOT, file.name), [file.message]));
  }
  if (failures.length === 0)
    failures.push({
      name: `vitest exited ${run.status}`,
      problems: [],
      checks: [],
      actuals: [],
    });
  return failures;
}

function describe(name, messages) {
  const lines = messages.flatMap((message) => String(message ?? "").split("\n"));
  const problems = lines.filter((line) => /^(?:\w+: )?pack "/.test(line));
  return {
    name,
    problems,
    checks: [...new Set(problems.map((line) => /check "([^"]+)"/.exec(line)?.[1] ?? "unknown"))],
    actuals: problems.flatMap((line) => {
      const path = / was written to (\S+?\.actual\.json)/.exec(line)?.[1];
      return path === undefined ? [] : [resolve(path)];
    }),
  };
}

/**
 * True when every failure is a golden mismatch: each failure line is a golden-match line naming its
 * actual bundle, or a missing-golden layout line whose scenario has such an actual. A failure that
 * names no check (a build, import or assertion error) is not a golden mismatch.
 */
function onlyGoldenMismatches(failures) {
  const actuals = new Set(failures.flatMap((failure) => failure.actuals));
  const accepted = (line) => {
    if (line.includes(`check "${GOLDEN_CHECK}"`)) return line.includes(ACTUAL);
    const missing = MISSING_GOLDEN.exec(line);
    if (missing === null) return false;
    const [, pack, scenario] = missing;
    return [...actuals].some(
      (actual) =>
        basename(actual) === `${scenario}${ACTUAL}` && basename(dirname(dirname(actual))) === pack,
    );
  };
  return failures.every(
    (failure) => failure.problems.length > 0 && failure.problems.every(accepted),
  );
}

function isAcceptable(actual) {
  const within = (root) => {
    const inside = relative(root, actual);
    return !inside.startsWith(`..${sep}`) && inside !== ".." && !inside.startsWith(sep);
  };
  return (
    ROOTS.some(within) &&
    basename(dirname(actual)) === "goldens" &&
    basename(actual).endsWith(ACTUAL)
  );
}

function summary(failures) {
  return failures
    .map((failure) => {
      const checks = failure.checks.length === 0 ? "" : ` (check ${failure.checks.join(", ")})`;
      return `  - ${failure.name}${checks}`;
    })
    .join("\n");
}

const before = actualFiles();
const goldens = new Map();

/** Puts every reference and *.actual.json back to the bytes they had before this command started. */
function restore() {
  for (const [path, bytes] of goldens) {
    if (bytes === null) rmSync(path, { force: true });
    else writeFileSync(path, bytes);
  }
  for (const path of actualFiles().keys()) if (!before.has(path)) rmSync(path, { force: true });
  for (const [path, bytes] of before) writeFileSync(path, bytes);
}

/** Moves each actual reference over its reference, keeping the reference's bytes for restore(). */
function accept(actuals) {
  for (const actual of actuals) {
    const golden = `${actual.slice(0, -ACTUAL.length)}.json`;
    let bytes = null;
    try {
      bytes = readFileSync(golden);
    } catch {}
    if (!goldens.has(golden)) goldens.set(golden, bytes);
    renameSync(actual, golden);
    console.info(`goldens:regenerate: accepted ${relative(process.cwd(), golden)}`);
  }
}

/** Every pack with references under the fixtures root: a directory with manifest.json and goldens/. */
function fixturePacks(directory = FIXTURES, found = []) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  const has = (name, isDirectory) =>
    entries.some((entry) => entry.name === name && entry.isDirectory() === isDirectory);
  if (has("manifest.json", false) && has("goldens", true)) found.push(directory);
  for (const entry of entries)
    if (entry.isDirectory() && entry.name !== "goldens")
      fixturePacks(join(directory, entry.name), found);
  return found;
}

/**
 * Replays each scenario of each fixture pack in Node, as the simulator's tests do (no workerd, no
 * rule-intent coverage), accepts its golden mismatches and replays again; returns how many references
 * changed, or throws.
 */
async function regenerateFixtures() {
  const packs = FIXTURES === null ? [] : fixturePacks();
  if (packs.length === 0) return 0;
  await import("../packages/simulator/cli/typescript-hooks.mjs");
  const { loadPack } = await import("../packages/simulator/test/conformance/pack-source.ts");
  const { checkScenarios } = await import("../packages/simulator/test/conformance/scenarios.ts");
  const { ResourceLedger } = await import("../packages/simulator/test/conformance/runtime.ts");
  // `only` limits a replay to the scenarios that failed before: the confirming replay after
  // accepting references reruns just those, not a year-long run that already matched.
  const replay = async (only = null) => {
    const failures = [];
    for (const directory of packs) {
      const pack = await loadPack(directory);
      for (const scenario of pack.scenarios) {
        const label = `${relative(REPO_ROOT, directory)} scenario ${scenario.name}`;
        if (only !== null && !only.has(label)) continue;
        console.info(`goldens:regenerate: fixture ${label} in Node`);
        try {
          await checkScenarios({ ...pack, scenarios: [scenario] }, new ResourceLedger(), {
            workers: false,
            ruleIntents: false,
          });
        } catch (error) {
          if (error?.name !== "ConformanceFailure") throw error;
          failures.push(describe(label, [error.message]));
        }
      }
    }
    return failures;
  };
  const first = await replay();
  if (first.length === 0) return 0;
  const actuals = [...new Set(first.flatMap((failure) => failure.actuals))];
  if (!onlyGoldenMismatches(first) || !actuals.every(isAcceptable))
    throw new Error(
      `a fixture pack failed for a reason other than a golden mismatch:\n${summary(first)}`,
    );
  accept(actuals);
  const second = await replay(new Set(first.map((failure) => failure.name)));
  if (second.length > 0)
    throw new Error(
      `a fixture pack still fails after accepting the references:\n${summary(second)}`,
    );
  return actuals.length;
}

/** Rewrites each long-run reference whose bytes differ; returns how many changed, or throws. */
async function regenerateLongRuns() {
  await import("../packages/simulator/cli/typescript-hooks.mjs");
  const { failedLongRunChecks, WAVE1_LONG_RUNS } = await import("./ci/qualify-wave1-long-runs.mjs");
  const { referenceBytes, scenarioReference } = await import(
    "../packages/simulator/cli/reference.ts"
  );
  const checkoutWorlds = join(REPO_ROOT, "worlds");
  // The plan's runs, moved onto the worlds root; a worlds root without long-runs/ has none.
  const plan = WAVE1_LONG_RUNS.map((item) => {
    const at = (file) => join(WORLDS, relative(checkoutWorlds, file));
    return {
      packDirectory: at(item.packDirectory),
      scenarioFile: at(item.scenarioFile),
      referenceFile: at(item.referenceFile),
    };
  }).filter((item) => existsSync(item.scenarioFile));
  const { readPackDirectory } = await import("../packages/simulator/cli/pack-source.ts");
  const { runInNode } = await import("../packages/simulator/cli/runtime.ts");
  const { fromBase64, toWireRequest } = await import("../packages/simulator/cli/wire.ts");
  const runOne = async (item) => {
    const label = relative(WORLDS, item.scenarioFile);
    console.info(`goldens:regenerate: long run ${label} in Node`);
    const files = await readPackDirectory(item.packDirectory);
    const { response } = await runInNode(
      toWireRequest({
        manifestBytes: files.manifest,
        resourceBytes: files.resources,
        scenarioBytes: new Uint8Array(readFileSync(item.scenarioFile)),
      }),
    );
    if (!response.ok)
      throw new Error(
        `long run ${label} was refused: ${JSON.stringify({
          stage: response.stage,
          code: response.code,
          path: response.path,
          message: response.message,
        })}`,
      );
    const bytes = fromBase64(response.bundle);
    // The run records failed assertions and invariants in its bundle; such a bundle is no reference.
    const failed = await failedLongRunChecks(item.packDirectory, bytes);
    if (failed.length > 0)
      throw new Error(`long run ${label} failed its long-run checks: ${failed.join(", ")}`);
    return referenceBytes(scenarioReference(bytes));
  };
  // Regeneration only needs the reference bytes. Qualification runs in separate processes
  // to measure peak memory per runtime.
  const references = [];
  for (const item of plan) references.push(await runOne(item));
  let changed = 0;
  for (const [index, item] of plan.entries()) {
    let bytes = null;
    try {
      bytes = readFileSync(item.referenceFile);
    } catch {}
    if (bytes !== null && Buffer.compare(bytes, references[index]) === 0) continue;
    if (!goldens.has(item.referenceFile)) goldens.set(item.referenceFile, bytes);
    mkdirSync(dirname(item.referenceFile), { recursive: true });
    writeFileSync(item.referenceFile, references[index]);
    changed += 1;
    console.info(`goldens:regenerate: accepted ${relative(process.cwd(), item.referenceFile)}`);
  }
  return changed;
}

function fail(message) {
  restore();
  console.error(`goldens:regenerate: ${message}\nNo file under ${ROOTS.join(" or ")} was changed.`);
  process.exitCode = 1;
}

let suitePassed = false;
try {
  const first = runSuite(1);
  if (first === null) {
    suitePassed = true;
    console.info(
      "goldens:regenerate: every conformance reference already matches; none was changed.",
    );
  } else if (!onlyGoldenMismatches(first)) {
    fail(
      `the conformance suite failed for a reason other than a golden mismatch:\n${summary(first)}`,
    );
  } else {
    const actuals = [...new Set(first.flatMap((failure) => failure.actuals))];
    const outside = actuals.filter((actual) => !isAcceptable(actual));
    if (actuals.length === 0 || outside.length > 0) {
      fail(`refusing to move these actual references: ${outside.join(", ") || "(none named)"}`);
    } else {
      accept(actuals);
      const second = runSuite(2);
      if (second === null) {
        suitePassed = true;
        for (const path of actualFiles().keys()) rmSync(path, { force: true });
        console.info(
          `goldens:regenerate: ${actuals.length} reference(s) rewritten; their diff shows which parts changed, and the failures above name both full outputs.`,
        );
      } else {
        fail(
          `the conformance suite still fails after accepting the references:\n${summary(second)}`,
        );
      }
    }
  }
  if (suitePassed) {
    const changed = await regenerateLongRuns();
    console.info(`goldens:regenerate: ${changed} long-run reference(s) rewritten.`);
    const fixtures = await regenerateFixtures();
    console.info(`goldens:regenerate: ${fixtures} fixture reference(s) rewritten.`);
  }
} catch (error) {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 70;
} finally {
  rmSync(reportDirectory, { recursive: true, force: true });
}
