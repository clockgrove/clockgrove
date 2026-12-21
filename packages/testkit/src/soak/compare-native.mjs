import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { validateSoakReport } from "./report.mjs";

const variableMeasures = new Set([
  "catchUpDuration",
  "fastForwardDuration",
  "eventGrowth",
  "indexGrowth",
  "artifactGrowth",
  "storageGrowth",
]);

async function nativeReports(directory) {
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  assert.equal(manifest.kind, "clockgrove.native-year-qualification");
  assert.equal(manifest.status, "passed");
  assert.deepEqual(
    manifest.routes.map(({ route }) => route),
    ["off", "scripted"],
  );
  const reports = [];
  for (const { route, report } of manifest.routes) {
    assert.equal(report, `${route}.json`);
    const artifact = JSON.parse(await readFile(join(directory, report), "utf8"));
    const validated = validateSoakReport(artifact.report);
    assert.equal(validated.engine, "native");
    assert.equal(validated.route, route);
    assert.equal(validated.horizonDays, manifest.horizonDays);
    assert.equal(validated.status, "passed");
    for (const sample of validated.samples) {
      if (variableMeasures.has(sample.measure)) delete sample.value;
    }
    reports.push(validated);
  }
  return reports;
}

const [baseline, candidate] = process.argv.slice(2);
if (process.argv.length !== 4 || !baseline || !candidate)
  throw new Error("Usage: compare-native.mjs <baseline-directory> <candidate-directory>");
assert.notEqual(resolve(baseline), resolve(candidate));
const expected = await nativeReports(baseline);
const actual = await nativeReports(candidate);
assert.deepEqual(actual, expected);
for (const { route, horizonDays, samples } of actual)
  console.log(`${route}: ${samples.length} samples matched over ${horizonDays} days`);
