import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Ajv from "ajv";
import { onTestFinished, test } from "vitest";
import schema from "../../schemas/wave8-evidence-manifest.schema.json" with { type: "json" };
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import { exitLines, writeWave8Manifest } from "../../scripts/ci/wave8-manifest.mjs";
import declaration from "./wave8-entry.json" with { type: "json" };

test("Wave 8 binds the frozen fixture evidence and separates failed local and pending hosted lines", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "wave8-"));
  onTestFinished(() => rm(out, { recursive: true, force: true }));
  const root = path.resolve(import.meta.dirname, "../..");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const commands = Object.fromEntries(
    [
      "test:scenarios",
      "test:lifecycle",
      "test:social",
      "test:ecology",
      "test:summaries",
      "test:conversations",
      "test:e2e:north-star",
      "test:soak",
      "test:a11y",
      "eval:product",
      "conformance",
    ].map((key) => [key, { command: ["pnpm", key], status: "failed" }]),
  );
  await writeWave8Manifest({ out, commit, declaration, commands });
  const record = JSON.parse(await readFile(path.join(out, "wave8-manifest.json"), "utf8"));
  assert.equal(record.exitDecision, "not-qualified");
  assert.equal(record.candidate.commit, commit);
  const scenario = record.scenarios[0];
  assert.deepEqual(scenario.seeds, [
    { name: "weather", seed: "grove-weather-seed" },
    { name: "lifecycle", seed: "grove-lifecycle-seed" },
  ]);
  assert.equal(
    scenario.goldenHash,
    createHash("sha256")
      .update(
        await readFile(
          path.join(root, "worlds/fixture/reference/goldens/favorite-snack-house.json"),
        ),
      )
      .digest("hex"),
  );
  assert.deepEqual(
    record.checklist
      .filter((row) => row.issue === 951 && row.status === "pending")
      .map((row) => row.line),
    [
      "Production-demo route",
      "Live observation feed and MCP lookup",
      "All ten deployed paths",
      "Worker/DO deploy",
      "Main deployment and clean setup",
      "qualify:wave8:staging",
    ],
  );
  assert.equal(record.textParity.status, "failed");
  assert.deepEqual(record.hostedQualification, { status: "pending" });
  const artifact = async (start, change = () => {}) => {
    const directory = await mkdtemp(path.join(out, "hosted-"));
    const evidence = path.join(directory, "out");
    await mkdir(evidence);
    const stamp = (minute) => new Date(Date.UTC(2026, 11, 15, 0, minute)).toISOString();
    const deploy = {
      runId: "17",
      url: "https://example.org/actions/runs/17",
      commit,
      completedAt: stamp(start ? 0 : 3),
    };
    const envelope = hostedRecord({
      command: start ? "qualify:wave8:start:staging" : "qualify:wave8:staging",
      candidate: commit,
      deploy,
      qualification: { runId: start ? "19" : "20" },
      startedAt: stamp(start ? 1 : 4),
      finishedAt: stamp(start ? 2 : 5),
    });
    const result = { candidate: commit, deploy, status: "passed", marker: "world-change-1" };
    const summaries = {};
    if (!start) {
      result.items = {};
      for (const name of ["scenarios", "demo", "observation", "mcp"]) {
        result.items[name] = { status: "passed", evidence: `${name}.json` };
        summaries[name] = { name, status: "passed", candidate: commit, deploy };
      }
      result.items.scenarios.ids = declaration.scenarios.map(({ id }) => id);
    }
    change(result, envelope, summaries);
    for (const [name, probe] of Object.entries(summaries)) {
      await writeFile(path.join(evidence, `${name}.json`), JSON.stringify(probe));
    }
    await writeFile(path.join(evidence, "wave8.json"), JSON.stringify(result));
    const digest = await writeHostedEvidence(directory, envelope);
    return { directory, digest };
  };
  const start = await artifact(true);
  const finish = await artifact(false);
  const pair = (hostedEvidence) =>
    writeWave8Manifest({
      out: path.join(out, "paired"),
      commit,
      declaration,
      commands,
      hostedStartEvidence: start.directory,
      hostedEvidence,
    });
  await mkdir(path.join(out, "paired"));
  await assert.rejects(pair(), /Supply both/);
  const rejectFinish = async (change, reason) => {
    const invalid = await artifact(false, change);
    await assert.rejects(pair(invalid.directory), reason);
  };
  await rejectFinish((result) => {
    result.status = "hosted only";
  }, /wave8.json did not pass/);
  await rejectFinish((result) => {
    result.marker = "unrelated";
  }, /world markers/);
  await rejectFinish((result) => {
    result.deploy.completedAt = "2026-12-15T00:01:00.000Z";
  }, /redeploy after start/);
  await rejectFinish((result) => {
    result.candidate = "b".repeat(40);
  }, /different candidate/);
  await rejectFinish((result) => {
    result.deploy = { ...result.deploy, runId: "18" };
  }, /different deploy/);
  await rejectFinish((result) => {
    result.items.mcp.status = "failed";
  }, /mcp probe did not pass/);
  await rejectFinish((result) => {
    delete result.items.observation;
  }, /observation probe did not pass/);
  await rejectFinish((result) => {
    result.items.demo.evidence = "missing.json";
  }, /Expected demo.json/);
  await rejectFinish((result) => {
    result.items.scenarios.ids.pop();
  }, /deployed scenarios/);
  await rejectFinish((_, envelope) => {
    envelope.outcome = "failed";
  }, /command did not pass/);
  await rejectFinish((_, __, probes) => {
    probes.observation.status = "failed";
  }, /observation.json did not pass/);
  await rejectFinish((_, __, probes) => {
    probes.demo.deploy = { ...probes.demo.deploy, runId: "18" };
  }, /demo.json has a different deploy/);
  const paired = await pair(finish.directory);
  assert.equal(paired.exitDecision, "not-qualified");
  assert.equal(paired.hostedQualification.start.digest, start.digest);
  assert.equal(paired.hostedQualification.finish.digest, finish.digest);
  assert.equal(paired.hostedQualification.redeploy.status, "passed");
  for (const name of ["scenarios", "demo", "observation", "mcp"]) {
    assert.equal(paired.hostedQualification.items[name].status, "passed");
    assert.equal(paired.hostedQualification.items[name].evidence, `${name}.json`);
  }
  assert.deepEqual(
    paired.checklist,
    record.checklist.map((row) =>
      row.issue === 951 && row.line !== "Main deployment and clean setup"
        ? { line: row.line, status: "passed" }
        : row,
    ),
  );
  await writeFile(path.join(finish.directory, "out/demo.json"), "{}");
  await assert.rejects(pair(finish.directory), /files differ/);
  const validate = new Ajv().compile(schema);
  assert.equal(validate({ ...record, exitDecision: "qualified-locally" }), false);
  commands["test:e2e:north-star"].status = "passed";
  await assert.rejects(
    writeWave8Manifest({ out, commit, declaration, commands }),
    /scripted\.json/,
  );
});

test("Wave 8 separates successful suites from observed text completion and grounded mode coverage", () => {
  const commands = {
    "test:a11y": { status: "passed" },
    "test:summaries": { status: "passed" },
    "eval:product": { status: "passed" },
    "test:conversations": { status: "failed" },
  };
  const textJourneys = ["observe", "converse", "investigate", "influence", "return", "why"].map(
    (journey) => ({ journey, completed: journey !== "converse" && journey !== "why" }),
  );
  const rows = () => exitLines(commands, { items: [{ measures: { textJourneys } }] });
  const text = () => rows().find((row) => row.line.startsWith("Observe,"));
  const modes = () => rows().find((row) => row.line === "Four grounded interaction modes");
  assert.equal(text().status, "incomplete");
  assert.deepEqual(text().incompleteJourneys, ["converse"]);
  assert.equal(modes().status, "failed");
  textJourneys[1].completed = true;
  commands["test:conversations"].status = "passed";
  assert.equal(text().status, "passed");
  assert.equal(modes().status, "passed");
});
