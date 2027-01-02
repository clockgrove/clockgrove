import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { cost, label, maxima, workKey } from "./database-work.mjs";

export function databaseRuns(reports) {
  const rows = reports.flatMap((report) => [
    ...(report.setup ?? []),
    ...report.files.flatMap(({ file, work }) => (work ?? []).map((row) => ({ ...row, file }))),
  ]);
  for (const { file, test, name, kind, trips } of rows) {
    assert(
      [file, test, name].every((field) => typeof field === "string" && field.length) &&
        ["worker", "player", "command"].includes(kind) &&
        Number.isSafeInteger(trips) &&
        trips >= 0,
      "Malformed database work observation",
    );
  }
  return maxima(rows);
}

export function regressions(before, after) {
  const previous = new Map(before.map((row) => [workKey(row), row]));
  const worst = before.reduce(
    (limit, row) => (row.kind === "player" ? Math.max(limit, row.trips) : limit),
    -1,
  );
  const failures = [];
  for (const row of after) {
    const prior = previous.get(workKey(row));
    // The same parallel flights can finish in different orders. While flights
    // still overlap, a deeper draw alone doesn't establish additional work.
    const reordered = prior && prior.flights === row.flights && row.flights > row.trips;
    const confirmed = row.low ?? row.trips;
    if (prior && confirmed > prior.trips && !reordered)
      failures.push(`${label(row)}: ${cost(prior.trips)} -> ${cost(row.trips)}`);
    if (prior === undefined && row.kind === "player" && worst >= 0 && confirmed > worst)
      failures.push(
        `${label(row)}: new, previous player maximum ${cost(worst)} -> ${cost(row.trips)}`,
      );
  }
  return failures;
}

function filesByName(artifact, label) {
  assert(artifact && Array.isArray(artifact.files), `${label}: files must be an array`);
  assert(
    artifact.versions && typeof artifact.versions === "object" && !Array.isArray(artifact.versions),
    `${label}: versions must be an object`,
  );
  for (const version of Object.values(artifact.versions))
    assert(typeof version === "string", `${label}: version values must be strings`);
  assert(typeof artifact.complete === "boolean", `${label}: complete must be a boolean`);
  const files = new Map();
  for (const row of artifact.files) {
    assert(row && typeof row.file === "string" && row.file.length, `${label}: file name required`);
    assert(
      Number.isFinite(row.seconds) && row.seconds >= 0,
      `${label}: ${row.file}: seconds must be a nonnegative finite number`,
    );
    assert(
      typeof row.result === "string" && row.result.length,
      `${label}: ${row.file}: result required`,
    );
    assert(!files.has(row.file), `${label}: duplicate file ${row.file}`);
    files.set(row.file, row);
  }
  return files;
}

const alphabetically = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const seconds = (value) => value.toFixed(3);
const unfinished = (row) => row?.result === "pending" || row?.result === "queued";

export function compareTimings(before, after) {
  const oldFiles = filesByName(before, "before");
  const newFiles = filesByName(after, "after");
  const lines = [];
  for (const [label, artifact] of [
    ["before", before],
    ["after", after],
  ])
    if (!artifact.complete)
      lines.push(
        `WARNING: ${label} artifact is incomplete; missing files are not zero-duration runs.`,
      );
  lines.push("File changes (ranked by increase):");
  const common = [...newFiles.keys()].filter(
    (file) =>
      oldFiles.has(file) && !unfinished(oldFiles.get(file)) && !unfinished(newFiles.get(file)),
  );
  const delta = (file) => newFiles.get(file).seconds - oldFiles.get(file).seconds;
  common.sort((a, b) => delta(b) - delta(a) || alphabetically(a, b));
  for (const file of common) {
    const old = oldFiles.get(file);
    const current = newFiles.get(file);
    const change = delta(file);
    lines.push(
      `${change >= 0 ? "+" : ""}${seconds(change)} s  ${file}  ${seconds(old.seconds)} -> ${seconds(current.seconds)} s  ${old.result} -> ${current.result}`,
    );
  }
  for (const file of [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort(alphabetically)) {
    const old = oldFiles.get(file);
    const current = newFiles.get(file);
    if (unfinished(old) || unfinished(current)) {
      lines.push(
        `unfinished  ${file}  before: ${old?.result ?? "(missing)"}; after: ${current?.result ?? "(missing)"}`,
      );
    } else if (!oldFiles.has(file)) {
      const row = newFiles.get(file);
      lines.push(`new  ${file}  ${seconds(row.seconds)} s  ${row.result}`);
    } else if (!newFiles.has(file)) {
      const row = oldFiles.get(file);
      lines.push(`missing  ${file}  previously ${seconds(row.seconds)} s  ${row.result}`);
    }
  }
  lines.push("Version changes:");
  let changed = false;
  for (const name of [
    ...new Set([...Object.keys(before.versions), ...Object.keys(after.versions)]),
  ].sort(alphabetically)) {
    if (before.versions[name] === after.versions[name]) continue;
    changed = true;
    lines.push(
      `${name}: ${before.versions[name] ?? "(missing)"} -> ${after.versions[name] ?? "(missing)"}`,
    );
  }
  if (!changed) lines.push("none");
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    assert(process.argv.length === 4, "usage: pnpm test:timings <before.json> <after.json>");
    const artifacts = await Promise.all(
      process.argv.slice(2).map(async (file) => JSON.parse(await readFile(file, "utf8"))),
    );
    process.stdout.write(compareTimings(...artifacts));
    const failures = regressions(...artifacts.map((report) => databaseRuns([report])));
    if (failures.length) {
      console.error(failures.join("\n"));
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
