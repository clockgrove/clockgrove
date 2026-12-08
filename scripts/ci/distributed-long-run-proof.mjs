// Verify retained runner files against the candidate's actual registrations and scenario catalog.
import assert from "node:assert/strict";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { assertPassingReceiptFacts } from "./canonical-commands.mjs";
import {
  graphCommand,
  inventoryCommand,
  journalChecks,
  laneCommand,
  lanes,
  parents,
  portableTasks,
} from "./distributed-long-run-plan.mjs";
import { digest } from "./evidence.mjs";

export const windowMs = 30 * 60_000;
export function instant(value) {
  const time = Date.parse(value);
  assert(
    Number.isFinite(time) && new Date(time).toISOString() === value,
    "invalid UTC evidence timestamp",
  );
  return time;
}
export function exactSet(actual, expected, label) {
  assert.deepEqual([...actual].sort(), [...expected].sort(), label);
}
export async function filesAt(dir) {
  assert((await lstat(dir)).isDirectory(), "expected regular artifact directory");
  const files = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    assert(entry.isFile() || entry.isDirectory(), "unsupported artifact path type");
    files.push(
      path.relative(dir, path.join(entry.parentPath, entry.name)) +
        (entry.isDirectory() ? "/" : ""),
    );
  }
  return files.sort();
}
export const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const pair = (file, name) => `${path.basename(file)}::${name}`;
const reported = (rows) => rows.map(([file, title]) => pair(file, title));
const jsonName = "wave2/journal-long-runs.json";
export const laneFiles = (id) => [
  "lane.json",
  "command.log",
  "command.result.json",
  ...(id === "portable"
    ? [
        "turbo.json",
        "inventory.log",
        "inventory.result.json",
        "registrations.json",
        "graph.log",
        "graph.result.json",
      ]
    : ["parents.json"]),
  ...(id === "journal" ? ["wave2/", jsonName] : []),
];

export async function hashesAt(dir, names) {
  return Object.fromEntries(
    await Promise.all(
      names
        .filter((name) => !name.endsWith("/") && name !== "lane.json")
        .sort()
        .map(async (file) => [file, digest(await readFile(path.join(dir, file)))]),
    ),
  );
}
export function validateTranscript(text, expected) {
  const native = [];
  const comparisons = [];
  const autonomous = [];
  const governed = [];
  const log = stripVTControlCharacters(text);
  for (const line of log.split(/\r?\n/u)) {
    const match = line.match(
      /^(?:@clockgrove\/runtime:test:long-run: )?native-owner (parity|public-command parity|rules-off control) (\S+): (\S+) actual ([a-f0-9]{64}) expected ([a-f0-9]{64}) \(/u,
    );
    if (match) {
      const [, label, key, status, actual, reference] = match;
      const id = `${label} ${key}`;
      assert.equal(status, "match", id);
      assert.equal(actual, reference, id);
      if (expected.native[id]) assert.equal(actual, expected.native[id], id);
      native.push(id);
      comparisons.push({
        id,
        oracle:
          label === "public-command parity"
            ? "public-command-reference"
            : expected.native[id]
              ? "authored-golden"
              : "pure-rules-off",
        actual,
        expected: reference,
      });
    }
    const detail = line.match(
      /^(?:@clockgrove\/runtime:test:long-run: )?native-owner (relationship|learned|rule) parity (\S+): (\S+)$/u,
    );
    if (detail) {
      assert.equal(detail[3], "match", detail[2]);
      governed.push(`${detail[1]} ${detail[2]}`);
    }
    const row = line.match(
      /^(?:@clockgrove\/runtime:test:long-run: )?autonomous parity (\S+) actual ([a-f0-9]{64}) expected ([a-f0-9]{64}) semantic ([a-f0-9]{64}) reference ([a-f0-9]{64}) revision (\d+) journal (\d+) continuation (\S+)$/u,
    );
    if (row) {
      const [, key, actual, reference, semantic, pure, revision, journal, continuation] = row;
      assert.equal(actual, reference, key);
      assert.equal(semantic, pure, key);
      assert.equal(revision, journal, key);
      assert.equal(continuation, "none", key);
      autonomous.push(key);
    }
  }
  exactSet(native, Object.keys(expected.native), "native scenario/variant coverage");
  exactSet(autonomous, expected.autonomous, "autonomous mode/variant coverage");
  exactSet(governed, expected.governed, "governed evidence and expected multiplicity");
  return {
    native: native.sort(),
    comparisons: comparisons.sort((a, b) => a.id.localeCompare(b.id)),
    autonomous: autonomous.sort(),
    governed: governed.sort(),
  };
}
export function validateJournal(report, candidate, expected) {
  assert.equal(report.kind, "clockgrove.wave2-journal-long-runs");
  assert.equal(report.version, 1);
  assert.deepEqual(report.candidate, candidate);
  const rows = report.runs.map((run) => {
    const key = `${run.set}:${run.pack}/${run.scenario}:${run.run}`;
    assert.equal(run.passed, true, key);
    assert.match(run.finalStateHash, /^[a-f0-9]{64}$/u);
    if (expected[key]) assert.equal(run.finalStateHash, expected[key], key);
    exactSet(
      run.checks.map(({ id }) => id),
      journalChecks,
      `${key} checks`,
    );
    assert(
      run.checks.every((check) => check.passed === true),
      key,
    );
    return key;
  });
  exactSet(rows, Object.keys(expected), "journal scenario/variant coverage");
  return rows.sort();
}
function checkReport(report, id, startedAt, completedAt) {
  assert.equal(report.success, true, "Vitest reported failure");
  assert.equal(report.numFailedTests, 0);
  assert.equal(report.numFailedTestSuites, 0);
  assert(
    report.startTime >= instant(startedAt) && report.startTime <= instant(completedAt),
    "Vitest report outside command time",
  );
  const passed = [];
  for (const suite of report.testResults) {
    for (const row of suite.assertionResults) {
      if (row.status === "passed") passed.push(pair(suite.name, row.title));
      else
        assert(
          ["pending", "skipped", "todo", "disabled"].includes(row.status),
          `${row.title} did not pass`,
        );
    }
  }
  exactSet(passed, reported(parents[id]), "Vitest passing parents");
  return passed.sort();
}
export async function verifyLane({ dir, id, candidate, execution, startedAt, plan }) {
  exactSet(await filesAt(dir), laneFiles(id), `${id} files`);
  const lane = await readJson(path.join(dir, "lane.json"));
  assert.equal(lane.kind, "clockgrove.distributed-long-run-lane");
  assert.equal(lane.version, 1);
  assert.equal(lane.id, id);
  assert.deepEqual(lane.candidate, candidate);
  assert.deepEqual(lane.execution, execution);
  assert.equal(lane.startedAt, startedAt, "different global kickoff");
  assert(path.isAbsolute(lane.output), "original reporter output required");
  assert.match(lane.runner.bootDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(lane.runner.environment, "github-hosted");
  assert(lane.runner.name && lane.runner.job === "long-run", "missing GitHub worker identity");
  const hashes = await hashesAt(dir, laneFiles(id));
  assert.deepEqual(hashes, lane.artifacts, `${id} artifact digest mismatch`);
  let previous = instant(startedAt);
  async function receipt(name, command) {
    const result = await readJson(path.join(dir, `${name}.result.json`));
    assertPassingReceiptFacts(result, candidate, command);
    assert.equal(result.outputDigest, hashes[`${name}.log`], "command log digest mismatch");
    const begin = instant(result.startedAt);
    const end = instant(result.completedAt);
    assert(
      begin >= previous && end >= begin && end <= instant(startedAt) + windowMs,
      `${id}/${name} evidence outside shared deadline`,
    );
    previous = end;
    return result;
  }
  const coverage = {};
  if (id === "portable") {
    await receipt("inventory", inventoryCommand(lane.output));
    const registrations = await readJson(path.join(dir, "registrations.json"));
    exactSet(
      registrations.map((row) => pair(row.file, row.name.split(" > ").at(-1))),
      Object.values(parents).flatMap(reported),
      "original registered runtime parents",
    );
    await receipt("graph", graphCommand);
    const graph = JSON.parse(
      await readFile(path.join(dir, "graph.log"), "utf8").then((log) =>
        log.slice(0, log.lastIndexOf("}") + 1),
      ),
    );
    exactSet(
      graph.tasks.filter((task) => task.command !== "<NONEXISTENT>").map((task) => task.taskId),
      [...portableTasks, "@clockgrove/runtime#test:long-run"],
      "canonical task graph",
    );
  }
  const raw = await receipt("command", laneCommand(id, lane.output));
  if (id === "portable") {
    const turbo = await readJson(path.join(dir, "turbo.json"));
    const begin = instant(raw.startedAt),
      end = instant(raw.completedAt);
    assert(
      turbo.execution.exitCode === 0 &&
        turbo.execution.failed === 0 &&
        turbo.execution.cached === 0 &&
        turbo.execution.startTime >= begin &&
        turbo.execution.endTime <= end,
      "invalid Turbo run summary",
    );
    const executed = turbo.tasks.filter((task) => task.command !== "<NONEXISTENT>");
    assert(
      executed.every(
        (task) =>
          task.execution?.exitCode === 0 &&
          task.execution.startTime >= begin &&
          task.execution.endTime >= task.execution.startTime &&
          task.execution.endTime <= end &&
          task.cache.status === "MISS",
      ),
      "portable task exit/cache",
    );
    coverage.tasks = executed.map((task) => task.taskId).sort();
    exactSet(coverage.tasks, portableTasks, "portable tasks");
  } else {
    coverage.parents = checkReport(
      await readJson(path.join(dir, "parents.json")),
      id,
      raw.startedAt,
      raw.completedAt,
    );
    Object.assign(
      coverage,
      validateTranscript(await readFile(path.join(dir, "command.log"), "utf8"), plan[id]),
    );
    if (id === "journal")
      coverage.journal = validateJournal(
        await readJson(path.join(dir, jsonName)),
        candidate,
        plan.journal.journal,
      );
  }
  return {
    id,
    runner: lane.runner,
    command: raw.command,
    startedAt: raw.startedAt,
    completedAt: raw.completedAt,
    exitCode: raw.exitCode,
    outputDigest: raw.outputDigest,
    artifacts: hashes,
    laneDigest: digest(await readFile(path.join(dir, "lane.json"))),
    coverage,
  };
}
export function checkExecution(actual, expected) {
  assert.equal(actual.provider, "github-actions");
  assert.match(actual.repository, /^[\w.-]+\/[\w.-]+$/u);
  for (const key of ["runId", "runAttempt"]) assert.match(actual[key], /^[1-9]\d*$/u);
  for (const key of ["provider", "runId", "runAttempt", "repository"])
    if (key !== "repository" || expected.repository !== undefined)
      assert.equal(actual[key], expected[key], `qualification ${key} mismatch`);
}
export function summary(candidate, execution, startedAt, verified) {
  exactSet(
    verified.map((lane) => lane.id),
    lanes,
    "required distributed lanes",
  );
  assert.equal(
    new Set(verified.map((row) => row.runner.bootDigest)).size,
    lanes.length,
    "separate hosted runner instances required",
  );
  const completedAt = new Date(
    Math.max(...verified.map((row) => instant(row.completedAt))),
  ).toISOString();
  return {
    kind: "clockgrove.distributed-long-run",
    version: 1,
    candidate,
    execution,
    startedAt,
    completedAt,
    status: "passed",
    journalDigest: verified.find((row) => row.id === "journal").artifacts[jsonName],
    lanes: verified,
  };
}
