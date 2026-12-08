import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const journey = "apps/runtime/test/elder-teaching.journey.postgres.test.ts";
const launcher = "runs the witnessed lesson through real elder and kit Talk sessions";
const nativeCase = "checks each rainy decision, physical witness and revision from the journal";
const packReference = "apps/runtime/test/fixtures/elder-teaching-age.reference.json";
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function passedCase(report, name) {
  const suite = report.testResults.find((file) => file.name.endsWith(`/${journey}`));
  return (
    report.success &&
    suite?.assertionResults.some((test) => test.fullName === name && test.status === "passed")
  );
}

function verifyPair({ pack, observed }) {
  assert.equal(pack, "fixture/reference+elder-and-kit");
  assert.deepEqual(
    observed.map(({ run }) => run),
    ["main", "no-teaching"],
  );
  const [taught, control] = observed;
  for (const row of observed) {
    assert.equal(row.actorId, "fixture.keeper");
    assert.match(row.stateHash, /^(?:sha256:)?[a-f0-9]{64}$/u);
  }
  assert.equal(taught.simulationTime, control.simulationTime);
  assert.deepEqual(taught.decision.action, {
    kind: "seek-shelter",
    targetObjectId: "fixture.porch",
  });
  assert.deepEqual(control.decision, { action: { kind: "stay" }, beliefRefs: [], memoryRefs: [] });
  const [testimony, direct] = taught.revisions;
  assert.deepEqual(
    [testimony?.acquisition, direct?.acquisition],
    ["testimony", "direct-perception"],
  );
  assert.deepEqual(
    [testimony.sourceEventType, direct.sourceEventType],
    ["social.told", "movement.completed"],
  );
  assert.deepEqual([testimony.revision, direct.revision], [1, 2]);
  assert.deepEqual([testimony.confidence, direct.confidence], [75, 1075]);
  assert.equal(direct.beliefId, testimony.beliefId);
  for (const field of ["beliefEventId", "episodeEventId", "sourceEventId"]) {
    assert.ok(testimony[field] && direct[field] && testimony[field] !== direct[field], field);
  }
  assert.ok(
    taught.decision.beliefRefs.includes(`learned:${testimony.beliefId}@${testimony.revision}`),
    "the changed decision must read the recorded testimony revision",
  );
  assert.ok(control.revisions.every((revision) => revision.acquisition !== "testimony"));
}

export function evaluateLearning(args) {
  assert.ok(
    args.length === 2 || (args.length === 4 && args[2] === "--out"),
    "usage: pnpm eval:memory --suite learning [--out file]",
  );
  const root = path.resolve(import.meta.dirname, "..");
  const scratch = mkdtempSync(path.join(tmpdir(), "clockgrove-learning-"));
  const output = path.resolve(args[3] ?? path.join(root, ".qualification/memory-learning.json"));
  const report = {
    formatVersion: 1,
    suite: "learning",
    passed: false,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    corpus: packReference,
    corpusHash: createHash("sha256")
      .update(readFileSync(path.join(root, packReference)))
      .digest("hex"),
    cases: [],
    pair: null,
  };
  try {
    const observations = path.join(scratch, "observations.json");
    const parent = path.join(scratch, "parent.json");
    const result = spawnSync(
      "pnpm",
      [
        "run",
        "test:runtime",
        journey,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${parent}`,
      ],
      {
        cwd: root,
        stdio: "inherit",
        // The native test owns its 120-second case timeout; match the outer retrieval eval limit.
        timeout: 540_000,
        env: {
          ...process.env,
          CLOCKGROVE_LEARNING_OBSERVATIONS: observations,
          CLOCKGROVE_WAVE4_CHILD_RESULTS: scratch,
        },
      },
    );
    assert.equal(result.status, 0, result.error?.message ?? "native elder teaching journey failed");
    assert.ok(passedCase(readJson(parent), launcher), launcher);
    const children = readdirSync(scratch).filter((file) => file.endsWith(".results.json"));
    assert.equal(children.length, 1, "expected a single child teaching report");
    assert.ok(passedCase(readJson(path.join(scratch, children[0])), nativeCase), nativeCase);
    report.cases = [launcher, nativeCase].map((fullName) => ({
      file: journey,
      fullName,
      status: "passed",
    }));
    report.pair = readJson(observations);
    verifyPair(report.pair);
    report.passed = true;
  } catch (error) {
    report.error = error.message;
  } finally {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    rmSync(scratch, { recursive: true, force: true });
  }
  assert.ok(report.passed, report.error);
  console.log(`Paired learning evaluation passed. Report at ${output}`);
}
