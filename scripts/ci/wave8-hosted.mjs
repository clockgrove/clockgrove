import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { readHostedEvidence } from "./hosted-qualification.mjs";

async function summary(directory, file, candidate, deploy) {
  const location = path.join(directory, "out", file);
  assert.ok((await stat(location)).isFile(), "Missing Wave 8 summary");
  const result = JSON.parse(await readFile(location, "utf8"));
  assert.equal(result.status, "passed", `${file} did not pass`);
  assert.equal(result.candidate, candidate, `${file} has a different candidate`);
  assert.deepEqual(result.deploy, deploy, `${file} has a different deploy`);
  return result;
}

async function step(directory, command, candidate) {
  const { record, digest } = await readHostedEvidence(directory, { command, candidate });
  assert.equal(record.environment, "staging");
  assert.equal(record.world, "worlds/fixture");
  assert.equal(record.outcome, "passed", "Hosted command did not pass");
  assert.equal(record.failure, undefined);
  const { deploy, startedAt, finishedAt } = record;
  const deployed = Date.parse(deploy.completedAt);
  const started = Date.parse(startedAt);
  const finished = Date.parse(finishedAt);
  assert.ok(deployed <= started && started <= finished, "Invalid staging run chronology");
  const result = await summary(directory, "wave8.json", candidate, deploy);
  const citation = { command, run: record.qualification?.runId, digest, candidate, deploy };
  return { citation, result, deployed, finished };
}

export async function hostedQualification(
  candidate,
  scenarios,
  hostedStartEvidence,
  hostedEvidence,
) {
  if (hostedStartEvidence === undefined && hostedEvidence === undefined)
    return { status: "pending" };
  assert.ok(
    hostedStartEvidence && hostedEvidence,
    "Supply both --hosted-start-evidence and --hosted-evidence",
  );
  const start = await step(hostedStartEvidence, "qualify:wave8:start:staging", candidate);
  const finish = await step(hostedEvidence, "qualify:wave8:staging", candidate);
  assert.notEqual(start.citation.run, finish.citation.run, "Expected distinct qualification runs");
  // Release reruns retain the run id, but have a new staging job completion time.
  assert.ok(start.finished < finish.deployed, "Expected a staging redeploy after start");
  const { marker, items } = finish.result;
  assert.equal(marker, start.result.marker, "Different staging world markers");
  assert.deepEqual(
    items?.scenarios?.ids,
    scenarios.map(({ id }) => id),
    "Different deployed scenarios",
  );
  for (const name of ["scenarios", "demo", "observation", "mcp"]) {
    const file = `${name}.json`;
    assert.equal(items[name]?.status, "passed", `${name} probe did not pass`);
    assert.equal(items[name].evidence, file, `Expected ${file}`);
    const probe = await summary(hostedEvidence, file, candidate, finish.citation.deploy);
    assert.equal(probe.name, name, `Different probe in ${file}`);
  }
  return {
    status: "passed",
    start: start.citation,
    finish: finish.citation,
    marker,
    redeploy: { status: "passed" },
    items,
  };
}
