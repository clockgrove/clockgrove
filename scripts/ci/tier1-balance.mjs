// Replay one complete main run (local or five CI shares) on the matching test inventory.
// Measurements score the deal. Only declarations may influence it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { allTierEntries, root, shareOfFiles, tierListDirectories } from "../test-tiers.mjs";

const paths = process.argv.slice(2);
assert(
  paths.length === 1 || paths.length === 5,
  "pass one full or five sharded tier 1 timings.json paths",
);
const timings = paths.map((file) => JSON.parse(readFileSync(file, "utf8")));
const { runId, runAttempt, commit } = timings[0].identity;
assert(runId && runAttempt && commit, "missing run identity");
const lanes = new Set();
const measured = new Map();
for (const { identity, complete, files } of timings) {
  assert(complete, "incomplete timing artifact");
  assert.equal(identity.job, "tier1");
  assert.equal(identity.runId, runId);
  assert.equal(identity.runAttempt, runAttempt);
  assert.equal(identity.commit, commit);
  lanes.add(identity.lane);
  for (const { file, seconds } of files) {
    assert(!measured.has(file), `duplicate timing for ${file}`);
    assert(Number.isFinite(seconds) && seconds >= 0, `invalid time for ${file}`);
    measured.set(file, seconds);
  }
}
if (paths.length === 1) assert.deepEqual(lanes, new Set([null]));
else assert.deepEqual(lanes, new Set(["share-1", "share-2", "share-3", "share-4", "share-5"]));

const entries = allTierEntries(tierListDirectories()).filter(([, entry]) => entry.tier === 1);
assert.deepEqual([...measured.keys()].sort(), entries.map(([file]) => file).sort());
const runtimeDirectory = "apps/runtime";
const runtime = [];
let packages = 0;
for (const [name, entry] of entries) {
  if (name.startsWith(`${runtimeDirectory}/`)) runtime.push({ name, seconds: entry.seconds });
  else packages += measured.get(name);
}
const totals = [1, 2, 3, 4, 5].map((index) => {
  const files = shareOfFiles(runtime, { index, count: 5 }, path.join(root, runtimeDirectory));
  return files.reduce((sum, file) => sum + measured.get(file.name), index === 1 ? packages : 0);
});
const average = [...measured.values()].reduce((sum, seconds) => sum + seconds, 0) / totals.length;
const peak = Math.max(...totals);
console.log(
  `Run ${runId} attempt ${runAttempt}, ${measured.size} files, shares (s): ${totals.map((s) => s.toFixed(3)).join(", ")}`,
);
console.log(
  `Mean ${average.toFixed(3)} s, maximum ${((100 * peak) / average).toFixed(2)}% of mean`,
);
assert(average > 0 && peak <= 1.1 * average, "a share exceeds 110% of the mean (#2966)");
