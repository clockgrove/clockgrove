import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const journey = "apps/runtime/test/elder-teaching.journey.postgres.test.ts";
const launcher = "runs the witnessed lesson through real elder and kit Talk sessions";
const nativeCase = "checks each rainy decision, physical witness and revision from the journal";
const sourceJourney = "apps/runtime/test/elder-source-lesson.journey.postgres.test.ts";
const sourceLauncher = "runs the elder's own evidence through the kit's Talk session";
const sourceCase =
  "joins the elder's direct evidence to the kit's attributed lesson and their later revisions";
const sourceControlJourney = "apps/runtime/test/elder-source-control.journey.postgres.test.ts";
const sourceControlLauncher = "runs the kit’s matched first visit without an elder lesson";
const sourceControlCase = "traces the untaught kit’s porch score to its firsthand visit";
const shelterJourney = "apps/runtime/test/north-star-learning.journey.postgres.test.ts";
const shelterLauncher =
  "links captured rain to taught and control shelter choices with model-disabled restart continuation and provider effect isolation";
const shelterCase =
  "retains teaching testimony, revised skill and native consolidation from one captured storm";
export const learningJourneys = [
  [journey, launcher, nativeCase],
  [sourceJourney, sourceLauncher, sourceCase],
  [sourceControlJourney, sourceControlLauncher, sourceControlCase],
  [shelterJourney, shelterLauncher, shelterCase],
];
const packReference = "apps/runtime/test/fixtures/elder-teaching-age.reference.json";
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function passedCase(report, fileName, name) {
  const suite = report.testResults.find((file) => file.name.endsWith(`/${fileName}`));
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
  assert.deepEqual([testimony.confidence, direct.confidence], [3825, 4825]);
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

function verifyElderLesson({ scope, context, shelter, food }, testimony = 3975) {
  assert.ok(scope.tenantId && scope.worldId && scope.timelineId);
  assert.ok(context.rainIntensity > 0 && context.porchRainProtection > 0);
  for (const { elderDirect, kitTestimony } of [shelter, food]) {
    assert.ok(
      context.occupants.includes(elderDirect.actor) &&
        context.occupants.includes(kitTestimony.actor),
    );
    assert.notEqual(elderDirect.actor, kitTestimony.actor);
    assert.equal(elderDirect.proposition.subject, kitTestimony.proposition.subject);
    assert.equal(elderDirect.proposition.relation, kitTestimony.proposition.relation);
    assert.deepEqual(kitTestimony.teaching, {
      teacherId: elderDirect.actor,
      recipientId: kitTestimony.actor,
      subject: elderDirect.proposition.subject,
      relation: elderDirect.proposition.relation,
      evidence: [elderDirect.sourceEventId],
    });
    assert.ok(BigInt(elderDirect.sourcePosition) < BigInt(kitTestimony.sourcePosition));
    assert.deepEqual(
      [elderDirect.acquisition, kitTestimony.acquisition],
      ["direct-perception", "testimony"],
    );
    assert.deepEqual([elderDirect.confidence, kitTestimony.confidence], [7500, testimony]);
  }
  assert.deepEqual(
    [shelter.elderDirect.actor, shelter.kitTestimony.actor],
    [food.elderDirect.actor, food.kitTestimony.actor],
  );
  const transitions = [
    [shelter.kitTestimony, shelter.kitRevisit, "supports", testimony + 1000],
    [food.kitTestimony, food.depleted[0], "contradicts", 0],
    [food.elderDirect, food.depleted[1], "contradicts", 2500],
  ];
  for (const [previous, next, evidence, confidence] of transitions) {
    assert.deepEqual(next.proposition, previous.proposition);
    assert.equal(next.actor, previous.actor);
    assert.equal(next.beliefId, previous.beliefId);
    assert.equal(next.previousRevisionId, previous.beliefEventId);
    assert.equal(next.revision, previous.revision + 1);
    assert.equal(next.acquisition, "direct-perception");
    assert.equal(next.evidence, evidence);
    assert.equal(next.confidence, confidence);
    assert.ok(BigInt(next.sourcePosition) > BigInt(previous.sourcePosition));
  }
}

function verifyElderDecision(taught, visibleCedar = false) {
  const { control } = taught;
  assert.deepEqual(taught.history, control.history);
  assert.match(taught.history.hash, /^[0-9a-f]{64}$/u);
  assert.ok(taught.history.count > 0);
  assert.deepEqual(taught.context, control.context);
  assert.equal(taught.choice.simulationTime, control.choice.simulationTime);
  assert.deepEqual([taught.lessons, control.lessons], [2, 0]);
  assert.equal(control.shelter.kitTestimony, undefined);
  assert.equal(control.food.kitTestimony, undefined);
  for (const [run, score] of [
    [taught, visibleCedar ? "16175000" : "71480000"],
    [control, visibleCedar ? "35000000" : "79055000"],
  ]) {
    const { choice, shelter } = run;
    assert.equal(choice.actor, shelter.kitRevisit.actor);
    assert.equal(choice.tier, "utility");
    const porch = { kind: "seek-shelter", targetObjectId: shelter.elderDirect.proposition.subject };
    assert.deepEqual(choice.porch.action, porch);
    assert.deepEqual(
      choice.selectedAction,
      visibleCedar && run === taught
        ? { kind: "seek-shelter", targetObjectId: "fixture.cedar-hollow" }
        : porch,
    );
    assert.equal(choice.porch.score, score);
    const witnesses = shelter.kitTestimony
      ? [shelter.kitRevisit, shelter.kitTestimony]
      : [shelter.kitRevisit];
    assert.deepEqual(
      choice.revisions,
      witnesses.map((witness, index) => ({
        eventId: witness.beliefEventId,
        beliefId: witness.beliefId,
        revision: witness.revision,
        read: index === 0,
        source: witness.sourceEventId,
      })),
    );
    assert.deepEqual(choice.publicCognition, { version: 1, status: "withheld" });
    assert.equal(choice.observeOnly, 403);
    assert.deepEqual(choice.audits, [
      { decision: "allow", reason_code: "served" },
      { decision: "allow", reason_code: "withheld" },
      { decision: "deny", reason_code: "runtime-grant-missing" },
    ]);
    assert.deepEqual(
      choice.porch.features.filter((f) => f.name === "expectation"),
      [{ name: "expectation", value: String(shelter.kitRevisit.confidence) }],
    );
  }
  const physicalFeatures = (run) =>
    run.choice.porch.features.filter((f) => f.name !== "expectation");
  assert.deepEqual(physicalFeatures(taught), physicalFeatures(control));
  if (visibleCedar) {
    const witnesses = [taught, control].map((run) => {
      assert.equal(run.history.count, run.history.commandIds.length);
      assert.ok(run.history.commandIds.includes(run.choice.commandId));
      assert.ok(run.physicalEvents.length >= run.exposure.length);
      assert.equal(
        new Set(run.physicalEvents.map((event) => event.eventId)).size,
        run.physicalEvents.length,
      );
      run.physicalEvents.forEach((event, index) => {
        assert.ok(run.history.commandIds.includes(event.commandId));
        if (index > 0)
          assert.ok(BigInt(event.position) > BigInt(run.physicalEvents[index - 1].position));
      });
      for (const event of run.exposure) {
        const recorded = run.physicalEvents.find((row) => row.eventId === event.eventId);
        assert.deepEqual(recorded, { ...event, commandId: "source-lesson-place-cedar-by-porch" });
      }
      assert.deepEqual(
        run.exposure.map((event) => event.type),
        ["movement.started", "movement.completed"],
      );
      assert.ok(
        run.exposure.every(
          (event) => typeof event.eventId === "string" && event.eventId.length > 0,
        ),
      );
      assert.ok(BigInt(run.exposure[0].position) < BigInt(run.exposure[1].position));
      assert.ok(BigInt(run.exposure[1].time) < BigInt(run.choice.simulationTime));
      const cedar = run.choice.candidates.find(
        (candidate) =>
          candidate.action.kind === "seek-shelter" &&
          candidate.action.targetObjectId === "fixture.cedar-hollow",
      );
      assert.equal(cedar?.excludedReason, null);
      assert.deepEqual(
        cedar.features.filter((feature) => feature.name === "perceived"),
        [{ name: "perceived", value: "10000" }],
      );
      return cedar;
    });
    // The two worlds must expose the same shelter through the same committed movement before choosing.
    const exposureHistory = (run) =>
      run.exposure.map(({ eventId, type, time }) => ({ eventId, type, time }));
    assert.deepEqual(exposureHistory(taught), exposureHistory(control));
    assert.deepEqual(witnesses[0], witnesses[1]);
    assert.ok(BigInt(taught.choice.porch.score) < BigInt(witnesses[0].score));
    assert.ok(BigInt(witnesses[0].score) < BigInt(control.choice.porch.score));
  }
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
    elderLesson: null,
    visibleShelterLesson: null,
  };
  try {
    const observations = path.join(scratch, "observations.json");
    const shelterObservations = path.join(scratch, "visible-shelter.json");
    const sourceObservations = path.join(scratch, "elder-source.json");
    const parent = path.join(scratch, "parent.json");
    const result = spawnSync(
      "pnpm",
      [
        "run",
        "test:runtime",
        journey,
        sourceJourney,
        sourceControlJourney,
        shelterJourney,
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
          CLOCKGROVE_ELDER_SOURCE_OBSERVATIONS: sourceObservations,
          CLOCKGROVE_ELDER_SHELTER_OBSERVATIONS: shelterObservations,
          CLOCKGROVE_WAVE6_NATIVE_CASE_RESULTS: scratch,
        },
      },
    );
    assert.equal(result.status, 0, result.error?.message ?? "native elder teaching journey failed");
    const parentReport = readJson(parent);
    const children = readdirSync(scratch)
      .filter((file) => file.endsWith(".results.json") || file.endsWith(".native-cases.json"))
      .map((file) => readJson(path.join(scratch, file)));
    assert.equal(children.length, 4, "expected a child report from each teaching journey");
    for (const [file, outer, inner] of learningJourneys) {
      assert.ok(passedCase(parentReport, file, outer), outer);
      const matching = children.filter((report) =>
        Array.isArray(report.cases)
          ? report.file === file &&
            report.launcher === outer &&
            report.cases.every((test) => test.status === "passed") &&
            report.cases.some((test) => test.fullName === inner && test.status === "passed")
          : passedCase(report, file, inner),
      );
      assert.equal(matching.length, 1, inner);
      report.cases.push(
        ...[outer, inner].map((fullName) => ({ file, fullName, status: "passed" })),
      );
    }
    report.pair = readJson(observations);
    verifyPair(report.pair);
    report.elderLesson = {
      ...readJson(`${sourceObservations}.taught.json`),
      control: readJson(`${sourceObservations}.control.json`),
    };
    verifyElderLesson(report.elderLesson);
    verifyElderDecision(report.elderLesson);
    report.visibleShelterLesson = {
      ...readJson(`${shelterObservations}.taught.json`),
      control: readJson(`${shelterObservations}.control.json`),
    };
    verifyElderLesson(report.visibleShelterLesson, 225);
    verifyElderDecision(report.visibleShelterLesson, true);
    // The shared chain replaces the direct storm command with capture, then publishes and reads
    // the guide and exposes the cedar: three source-prefixed commands added, one removed.
    assert.equal(report.visibleShelterLesson.history.count, report.elderLesson.history.count + 2);
    assert.deepEqual(
      [...report.visibleShelterLesson.history.commandIds].sort(),
      [
        ...report.elderLesson.history.commandIds.filter((id) => id !== "source-lesson-storm"),
        "source-lesson-publish-guide",
        "source-lesson-read-guide",
        "source-lesson-place-cedar-by-porch",
      ].sort(),
    );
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
