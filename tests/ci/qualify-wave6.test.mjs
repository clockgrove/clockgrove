import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Ajv from "ajv";
import { expect, it } from "vitest";
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import {
  assembleWave6,
  buildWave6,
  cases,
  dependencyIssues,
  measuredObservation,
  nativeCaseReceipts,
  stages,
} from "../../scripts/ci/wave6-manifest.mjs";
import { learningJourneys } from "../../scripts/eval-learning.mjs";
import {
  RETRIEVAL_JOURNEY,
  RETRIEVAL_LAUNCHER,
  RETRIEVAL_NATIVE,
} from "../../scripts/score-retrieval-query.mjs";

const validate = new Ajv({ strict: false }).compile(
  JSON.parse(
    readFileSync(new URL("../../schemas/wave6-qualification.schema.json", import.meta.url)),
  ),
);
const sha = "a".repeat(64),
  commit = "1".repeat(40);
const passed = (file, fullName) => ({ file, fullName, status: "passed" });

// Synthetic measurements cover the assembler contract. Only the executable native
// collector can produce an actual candidate receipt.
function example() {
  const packets = Object.fromEntries(
    stages.map((stage) => [
      stage,
      {
        completed: true,
        artifacts: {
          receipt: sha,
          files: [],
          elapsedMs: 5,
          outcomes: [{ exitCode: 0, signal: null }],
        },
      },
    ]),
  );
  const corpora = Object.fromEntries(
    ["retrieval", "consolidation", "vector", "learning"].map((stage) => [stage, sha]),
  );
  const candidate = { commit, tree: commit, clean: true };
  packets.retrieval.report = {
    suite: "retrieval",
    commit,
    corpusHash: sha,
    cases: [RETRIEVAL_LAUNCHER, RETRIEVAL_NATIVE].map((name) => passed(RETRIEVAL_JOURNEY, name)),
    leakageCount: 0,
    indexVersion: 1,
    queries: [{ leaks: [] }],
  };
  packets.consolidation.report = {
    suite: "consolidation",
    commit,
    corpusHash: sha,
    passed: true,
    cases: [
      passed(
        "apps/runtime/test/consolidation.postgres.test.ts",
        "consolidation jobs over PostgreSQL scores fixed contradictory testimony through recorded PostgreSQL summary generation",
      ),
    ],
    metrics: {
      faithfulness: 1,
      citationCoverage: 1,
      missingPropositions: [],
      unsupportedSentences: [],
      droppedContradictions: [],
    },
  };
  const memory = {
    sourceEventId: "source",
    perceptionId: "perceived",
    episodeId: "episode",
    beliefEventId: "belief",
  };
  const arm = (destination) => ({
    history: { count: 1, commandIds: ["c"], hash: sha },
    exposure: ["started", "arrived"],
    physicalEvents: ["movement"],
    shelter: { elderDirect: memory, kitTestimony: memory, kitRevisit: memory },
    food: { elderDirect: memory, kitTestimony: memory, depleted: [memory, memory] },
    choice: {
      commandId: "wake",
      draftIndex: 0,
      simulationTime: 15,
      selectedAction: { kind: "seek-shelter", targetObjectId: destination },
      revisions: [{ read: true, eventId: "belief", source: "source" }],
      observeOnly: 403,
      publicCognition: { version: 1, status: "withheld" },
    },
  });
  packets.learning.report = {
    suite: "learning",
    passed: true,
    commit,
    corpusHash: sha,
    cases: learningJourneys.flatMap(([file, outer, inner]) => [
      passed(file, outer),
      passed(file, inner),
    ]),
    visibleShelterLesson: { ...arm("cedar"), control: arm("porch") },
  };
  packets.vector.cases = [
    passed(
      "apps/runtime/test/vector-eval.postgres.test.ts",
      "measures the fixed vector corpus through authorized PostgreSQL search",
    ),
  ];
  packets.vector.report = {
    suite: "vector",
    indexCoverage: { expectedItems: 3, writtenItems: 3 },
    corpusHash: sha,
    hnswEnabled: true,
    route: { model: "scripted", dimension: 5 },
    indexSize: { embeddingTableBytes: 2048, embeddingIndexBytes: 1024 },
    costPer1000Items: { value: 0 },
    metrics: { hybrid: { latencyMs: { samples: 3, p95: 2 } } },
    queries: [{}],
  };
  packets.privacy.report = {
    passed: true,
    rows: ["decision-cognition", "policy-chain", "actor-household"].map((subject) => ({
      subject,
      status: "passed",
      cases: [{ status: "passed" }],
    })),
  };
  packets.teaching.cases = cases.teaching.map(({ file, fullName }) => passed(file, fullName));
  packets.native.cases = Object.entries(cases)
    .filter(([id]) => id !== "teaching")
    .flatMap(([, items]) => items.map(({ file, fullName }) => passed(file, fullName)))
    .filter(
      (row, index, all) =>
        all.findIndex((other) => row.file === other.file && row.fullName === other.fullName) ===
        index,
    );
  packets.native.replay = {
    liveEvents: 3,
    rebuiltEvents: 3,
    liveHash: `sha256:${sha}`,
    rebuiltHash: `sha256:${sha}`,
  };
  const observations = {
    epistemicProvenance: {
      observations: ["direct", "hearsay", "inferred"].map((label) => ({
        label,
        sourceEventId: `source-${label}`,
      })),
      deception: { claimEventId: "claim", contradictionEventId: "correction" },
    },
    policyOutcome: {
      sourceHash: sha,
      bindingId: "binding",
      observedChoices: 20,
      matchModelCalls: 0,
      novelModelCalls: 1,
      contradictionFallbackAuthorized: true,
      shadowComparisons: 10,
      invalidationEventId: "retired",
    },
    guideEdition: {
      author: "elder",
      recipient: "kit",
      originalVersion: 1,
      editionDocumentId: "elder-edition",
      grantEventId: "grant",
      citedGrantEventId: "grant",
      recipientEditionDocumentId: "kit-edition",
      testimonyEventId: "heard",
      firsthandEventId: "observed",
      newEditionSourceEventId: "observed",
    },
    guideWithdrawal: {
      shareId: "share",
      editionDocumentId: "edition",
      version: 1,
      grantEventId: "grant",
      revocationEventId: "revocation",
      deniedReadRunId: "denied-read",
      retainedEpisodeId: "episode",
      retainedBeliefEventId: "belief",
      retainedGrantEventId: "grant",
      privateDisclosures: 0,
      recipientReadsAfterRevocation: 0,
    },
    embeddingRebuild: {
      deletedSourceId: "source",
      deletedSourceRowsBefore: 1,
      deletedSourceRowsAfter: 0,
      remainingIndexedItems: 2,
      survivingIndexHash: `sha256:${sha}`,
      rebuiltIndexHash: `sha256:${sha}`,
    },
    failureProgress: {
      samples: ["model", "index", "consolidation"].map((failure) => ({
        failure,
        commandId: `${failure}-command`,
        before: "10",
        after: "12",
      })),
    },
  };
  packets.native.observations = Object.fromEntries(
    Object.entries(observations).map(([id, evidence]) => [
      id,
      [{ ...packets.native.cases[0], evidence }],
    ]),
  );
  const versions = {
    schemaTree: commit,
    policyTree: commit,
    fixturePack: 1,
    policyReferences: [],
    modelRoutes: [],
    embeddingRouteSource: commit,
  };
  return {
    candidate,
    corpora,
    versions,
    landings: dependencyIssues.map((issue) => ({ issue, commit })),
    packets,
    errors: {},
  };
}
it("keeps hosted retrieval pending without evidence even when local checks pass", async () => {
  const manifest = await buildWave6(example());
  expect(manifest.incomplete).toEqual([]);
  expect(manifest.decision).toBe("qualified");
  expect(manifest.pending.slice(0, 2).map((x) => x.ownerIssue)).toEqual([529, 560]);
  expect(manifest.pending[2].id).toBe("hosted-qualification");
  expect(manifest.hostedQualification).toEqual({ status: "pending" });
  expect(manifest.checklist.at(-1).status).toBe("pending");
  expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
});
it("binds both retrieval measurements to a passed staging artifact for this candidate", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "wave6-"));
  try {
    const command = "qualify:wave6:staging";
    const baselines = {
      fts: { recall: 1, latencyMs: 0.7 },
      pgvector: { recall: 1, latencyMs: 1.5 },
    };
    const result = path.join(directory, "out/wave6.json");
    await mkdir(path.join(directory, "out"));
    await writeFile(result, JSON.stringify({ status: "passed", baselines }));
    const digest = await writeHostedEvidence(
      directory,
      hostedRecord({
        command,
        candidate: commit,
        deploy: { commit, runId: "31" },
        qualification: { runId: "42" },
      }),
    );
    const input = example();
    const manifest = await buildWave6(input, directory);
    expect(manifest.hostedQualification).toEqual({
      status: "passed",
      command,
      run: "42",
      digest,
      candidate: commit,
      deploy: "31",
      baselines,
    });
    expect(manifest.pending.map((x) => x.ownerIssue)).toEqual([529, 560]);
    expect(manifest.checklist.at(-1).status).toBe("passed");
    expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
    await writeFile(result, "{}");
    await expect(buildWave6(input, directory)).rejects.toThrow("files differ");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
it.each([
  ["failed run", { failure: "command failed" }, "passed", 1],
  ["local run", {}, "hosted only", 1],
  ["incomplete recall", {}, "passed", 0],
])("rejects hosted retrieval evidence with %s", async (_, overrides, status, recall) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wave6-"));
  try {
    await mkdir(path.join(directory, "out"));
    await writeFile(
      path.join(directory, "out/wave6.json"),
      JSON.stringify({
        status,
        baselines: { fts: { recall: 1, latencyMs: 2 }, pgvector: { recall, latencyMs: 3 } },
      }),
    );
    await writeHostedEvidence(
      directory,
      hostedRecord({
        command: "qualify:wave6:staging",
        candidate: commit,
        deploy: { commit, runId: "31" },
        qualification: { runId: "42" },
        ...overrides,
      }),
    );
    await expect(buildWave6(example(), directory)).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
it("identifies the missing protected issue and refuses an absent deletion observation", () => {
  const input = example();
  input.landings = input.landings.filter((x) => x.issue !== 556);
  delete input.packets.native.observations.embeddingRebuild;
  const manifest = assembleWave6(input);
  expect(manifest.landings).toEqual({ merged: input.landings, missing: [556] });
  expect(manifest.incomplete).toEqual(["landings", "embeddingRebuild"]);
  expect(manifest.checks[0].reason).toContain("#556");
  expect(manifest.decision).toBe("incomplete");
  expect(validate(manifest)).toBe(true);
});
it("requires the denied guide read and the original grant cited by retained testimony", () => {
  const input = example();
  const witness = input.packets.native.observations.guideWithdrawal[0].evidence;
  witness.retainedGrantEventId = "another-grant";
  expect(assembleWave6(input).incomplete).toEqual(["guideWithdrawal"]);
  witness.retainedGrantEventId = witness.grantEventId;
  delete witness.deniedReadRunId;
  expect(assembleWave6(input).incomplete).toEqual(["guideWithdrawal"]);
});
it("indexes the private learning chain and rejects a missing event or unrelated decision citation", () => {
  const input = example();
  const lesson = input.packets.learning.report.visibleShelterLesson;
  const evidence = assembleWave6(input).checks.find((row) => row.id === "learning").evidence;
  expect(evidence.referenceChain.steps).toContain("/visibleShelterLesson/food/depleted/1");
  const original = lesson.food.depleted.pop();
  expect(assembleWave6(input).incomplete).toContain("learning");
  lesson.food.depleted.push(original);
  lesson.control.choice.revisions[0].eventId = "unrelated";
  expect(assembleWave6(input).incomplete).toContain("learning");
});
it("retains independent passes when a runner fails and refuses repeated, mismatched or skipped cases", () => {
  const input = example();
  input.packets.native.completed = false;
  input.packets.native.artifacts.outcomes[0].exitCode = 1;
  input.packets.native.cases.push({ ...cases.guideSharing.at(-1), status: "passed" });
  input.packets.learning.report.commit = "2".repeat(40);
  input.packets.vector.cases[0].status = "pending";
  const manifest = assembleWave6(input);
  expect(manifest.incomplete).toEqual(["nativeRun", "learning", "vector", "guideSharing"]);
  expect(manifest.checks.find((x) => x.id === "replayHashes").status).toBe("passed");
  expect(manifest.decision).toBe("incomplete");
});

it("joins separate native packs and normal in-process cases to their owning run", () => {
  const file = "apps/runtime/test/example.postgres.test.ts";
  const result = (fullName, status = "passed") => ({ fullName, status });
  const outer = {
    name: file,
    startTime: 10,
    endTime: 50,
    assertionResults: [
      result("pack one"),
      result("pack two"),
      result("direct"),
      result("failed launcher", "failed"),
    ],
  };
  const native = (startTime, endTime, item) => ({
    testResults: [
      {
        name: file,
        startTime,
        endTime,
        assertionResults: [result(item), result("other pack", "skipped")],
      },
    ],
  });
  const reports = [
    native(15, 20, "one"),
    native(25, 30, "two"),
    { file, launcher: "direct", cases: [result("direct")] },
    { file, launcher: "failed launcher", cases: [result("unverified")] },
  ];
  const actual = nativeCaseReceipts(outer, file, reports);
  expect(actual.map((x) => x.fullName)).toEqual([
    "one",
    "two",
    "direct",
    "pack one",
    "pack two",
    "failed launcher",
  ]);
  expect(() => nativeCaseReceipts(outer, file, [native(8, 15, "unrelated")])).toThrow(
    "outside parent run",
  );
});

it("combines separately witnessed physical progress without accepting a failed case or contradictory values", () => {
  const input = example();
  const native = input.packets.native;
  const samples = native.observations.failureProgress[0].evidence.samples;
  native.observations.failureProgress = samples.map((sample, i) => ({
    ...native.cases[i],
    evidence: { samples: [sample] },
  }));
  expect(assembleWave6(input).incomplete).toEqual([]);
  native.observations.failureProgress.push(native.observations.failureProgress[0]);
  expect(assembleWave6(input).incomplete).toEqual(["failureProgress"]);
  native.observations.failureProgress.pop();
  native.observations.failureProgress[0].fullName = "unobserved";
  expect(assembleWave6(input).incomplete).toContain("failureProgress");
  expect(() =>
    measuredObservation(
      [
        { ...native.cases[0], evidence: { a: 1 } },
        { ...native.cases[1], evidence: { a: 2 } },
      ].map((item) => ({ item, receipts: native.cases })),
    ),
  ).toThrow("Conflicting independent measurements");
});

it("retains measured partial provenance, including the learning evaluator's independently verified cases", () => {
  const input = example();
  const study = input.packets.native.observations.epistemicProvenance[0];
  const measured = study.evidence.observations;
  study.evidence = { observations: [measured[2]] };
  input.packets.learning.observations = {
    epistemicProvenance: [
      {
        ...input.packets.learning.report.cases[0],
        evidence: { observations: measured.slice(0, 2) },
      },
    ],
  };
  const partial = assembleWave6(input);
  const result = partial.checks.find((x) => x.id === "epistemicProvenance");
  expect(result.status).toBe("missing");
  expect(result.evidence.cases.map((x) => x.stage)).toEqual(["native", "learning"]);
  expect(JSON.stringify(result.evidence)).not.toContain("source-direct");
  study.evidence.deception = { claimEventId: "claim", contradictionEventId: "contrary-fact" };
  expect(assembleWave6(input).incomplete).toEqual([]);
  input.packets.learning.report.commit = "d".repeat(40);
  expect(assembleWave6(input).incomplete).toContain("epistemicProvenance");
});
