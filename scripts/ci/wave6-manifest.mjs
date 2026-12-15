import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { learningJourneys } from "../eval-learning.mjs";
import {
  RETRIEVAL_JOURNEY,
  RETRIEVAL_LAUNCHER,
  RETRIEVAL_NATIVE,
} from "../score-retrieval-query.mjs";

import { readHostedEvidence } from "./hosted-qualification.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const cases = JSON.parse(readFileSync(path.join(here, "wave6-cases.json")));
export const checklist = JSON.parse(readFileSync(path.join(here, "wave6-exit-checklist.json")));
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const stages = [
  "retrieval",
  "consolidation",
  "learning",
  "vector",
  "privacy",
  "native",
  "teaching",
];
const hashes = /^sha256:[a-f0-9]{64}$/u;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const text = (s) => typeof s === "string" && s.length > 0;
const own = (xs, id) => xs.find((x) => x.id === id);
export const dependencyIssues = [
  503, 540, 546, 547, 549, 550, 552, 553, 556, 557, 558, 559, 740, 739,
];

// Each entry corresponds to the literal exit checklist, in order. The penultimate
// row is the local assembly itself; only staging evidence can satisfy the final row.
const rows = [
  ["landings"],
  ["ingestion", "rawDeletion"],
  ["retrieval", "vector"],
  ["graph"],
  ["cognitionReplay", "replayHashes", "graph"],
  ["learning", "epistemicProvenance"],
  ["consolidation", "summaryDeletion"],
  ["crossChannel", "privateMemory"],
  ["teaching", "learning"],
  ["learning"],
  ["policyLifecycle", "policyShadow", "governedDistillation"],
  ["governedDistillation", "policyShadow", "policyOutcome"],
  ["capturedObservation"],
  ["privacy", "learning"],
  ["guideAuthoring", "guideSharing", "guideEdition"],
  ["guideSharing", "summaryDeletion", "guideWithdrawal"],
  ["physicalProgress", "failureProgress"],
];
assert.equal(checklist.items.length, rows.length + 2);

// Some world-owner files run multiple native packs under independent passing launchers.
// The normal runner also executes eligible child assertions on its shared workerd instance.
export function nativeCaseReceipts(outer, file, reports) {
  const runnable = (task) => task.status !== "skipped" && task.status !== "pending";
  const inner = [];
  for (const report of reports) {
    if (Array.isArray(report.cases)) {
      assert.equal(report.file, file, "Mismatched in-process native case file");
      if (
        outer.assertionResults.some(
          (test) => test.fullName === report.launcher && test.status === "passed",
        )
      )
        inner.push(...report.cases);
      continue;
    }
    const suites = report.testResults?.filter((suite) => suite.name === outer.name);
    assert.equal(suites?.length, 1, "Unmatched native Vitest suite");
    const [suite] = suites;
    const times = [outer.startTime, suite.startTime, suite.endTime, outer.endTime];
    assert.ok(
      times.every((time, i) => Number.isFinite(time) && (!i || time >= times[i - 1])),
      "Native suite outside parent run",
    );
    inner.push(...suite.assertionResults.filter(runnable));
  }
  const witnessed = new Set(inner.map((test) => test.fullName));
  const direct = outer.assertionResults.filter(
    (test) => runnable(test) && !witnessed.has(test.fullName),
  );
  return [...inner, ...direct].map(({ fullName, status }) => ({ file, fullName, status }));
}

export function namedCase(receipts, requirement) {
  const found = receipts.filter(
    (x) => x.file === requirement.file && x.fullName === requirement.fullName,
  );
  return found.length === 1 && found[0].status === "passed";
}
function sameNamed(receipts, requirements) {
  return requirements.every((x) => namedCase(receipts, x));
}
const metricsOk = (m) =>
  m.faithfulness === 1 &&
  m.citationCoverage === 1 &&
  ["missingPropositions", "unsupportedSentences", "droppedContradictions"].every(
    (key) => Array.isArray(m[key]) && m[key].length === 0,
  );
const evalCases = (j) =>
  Array.isArray(j.cases) &&
  j.cases.length > 0 &&
  j.cases.every((c) => text(c.file) && text(c.fullName) && c.status === "passed");

// The full event identities stay with the private evaluator output. These pointers
// let an authorized reviewer follow the exact references from the local manifest.
function privateLearningChain(report) {
  const lesson = report.visibleShelterLesson;
  const eventFields = ["sourceEventId", "perceptionId", "episodeId", "beliefEventId"];
  const steps = [
    "shelter/elderDirect",
    "shelter/kitTestimony",
    "shelter/kitRevisit",
    "food/elderDirect",
    "food/kitTestimony",
    "food/depleted/0",
    "food/depleted/1",
  ];
  for (const step of steps) {
    const record = step.split("/").reduce((value, key) => value?.[key], lesson);
    assert.ok(
      eventFields.every((key) => text(record?.[key])),
      `Missing event identity in ${step}`,
    );
  }
  const decisions = ["choice", "control/choice"];
  for (const arm of [lesson, lesson.control]) {
    const revision = arm.shelter.kitRevisit;
    assert.ok(text(arm.choice.commandId) && Number.isSafeInteger(arm.choice.draftIndex));
    assert.ok(
      arm.choice.revisions.some(
        (row) =>
          row.read &&
          row.eventId === revision.beliefEventId &&
          row.source === revision.sourceEventId,
      ),
      "Decision is missing the witnessed firsthand revision",
    );
  }
  const pointer = (field) => `/visibleShelterLesson/${field}`;
  return {
    file: "learning/report.json",
    eventFields,
    steps: steps.map(pointer),
    decisions: decisions.map(pointer),
  };
}

// Additional producers run inside registered native tests. Each observation must
// link to a passing named case in this execution. Descriptive passing labels alone
// cannot stand in for measured values or the underlying episode/edition identities.
export function measuredObservation(entries) {
  assert.ok(entries.length > 0);
  const evidence = {};
  for (const { item: entry, receipts } of entries) {
    assert.ok(namedCase(receipts, entry), "Measurement has no unique passing case");
    for (const [key, value] of Object.entries(entry.evidence)) {
      if (key === "samples" || key === "observations") {
        assert.ok(Array.isArray(value));
        evidence[key] = [...(evidence[key] ?? []), ...value];
      } else if (Object.hasOwn(evidence, key)) {
        assert.deepEqual(evidence[key], value, "Conflicting independent measurements");
      } else evidence[key] = value;
    }
  }
  return evidence;
}

export const observationChecks = {
  epistemicProvenance: (x) =>
    ["direct", "hearsay", "inferred"].every((label) =>
      x.observations?.some((item) => item.label === label && text(item.sourceEventId)),
    ) &&
    text(x.deception?.claimEventId) &&
    text(x.deception?.contradictionEventId) &&
    x.deception.claimEventId !== x.deception.contradictionEventId,
  policyOutcome: (x) =>
    text(x.sourceHash) &&
    text(x.bindingId) &&
    positive(x.observedChoices) &&
    x.matchModelCalls === 0 &&
    x.novelModelCalls === 1 &&
    x.contradictionFallbackAuthorized === true &&
    positive(x.shadowComparisons) &&
    text(x.invalidationEventId),
  guideEdition: (x) =>
    text(x.author) &&
    text(x.recipient) &&
    x.author !== x.recipient &&
    positive(x.originalVersion) &&
    text(x.editionDocumentId) &&
    text(x.grantEventId) &&
    x.citedGrantEventId === x.grantEventId &&
    text(x.recipientEditionDocumentId) &&
    x.editionDocumentId !== x.recipientEditionDocumentId &&
    text(x.testimonyEventId) &&
    text(x.firsthandEventId) &&
    x.firsthandEventId !== x.testimonyEventId &&
    text(x.newEditionSourceEventId) &&
    x.newEditionSourceEventId === x.firsthandEventId,
  guideWithdrawal: (x) =>
    text(x.shareId) &&
    text(x.editionDocumentId) &&
    positive(x.version) &&
    text(x.grantEventId) &&
    text(x.revocationEventId) &&
    x.revocationEventId !== x.grantEventId &&
    text(x.deniedReadRunId) &&
    text(x.retainedEpisodeId) &&
    text(x.retainedBeliefEventId) &&
    x.retainedGrantEventId === x.grantEventId &&
    x.privateDisclosures === 0 &&
    x.recipientReadsAfterRevocation === 0,
  embeddingRebuild: (x) =>
    text(x.deletedSourceId) &&
    positive(x.deletedSourceRowsBefore) &&
    x.deletedSourceRowsAfter === 0 &&
    positive(x.remainingIndexedItems) &&
    hashes.test(x.survivingIndexHash) &&
    x.survivingIndexHash === x.rebuiltIndexHash,
  failureProgress: (x) =>
    ["model", "index", "consolidation"].every(
      (failure) =>
        x.samples?.filter(
          (s) =>
            s.failure === failure &&
            text(s.commandId) &&
            /^\d+$/u.test(s.before) &&
            /^\d+$/u.test(s.after) &&
            BigInt(s.after) > BigInt(s.before),
        ).length === 1,
    ),
};

export async function buildWave6(input, directory) {
  if (directory === undefined) return assembleWave6(input);
  const command = "qualify:wave6:staging";
  const candidate = input.candidate.commit;
  const { record, digest } = await readHostedEvidence(directory, { command, candidate });
  assert.equal(record.environment, "staging");
  assert.equal(record.world, "worlds/fixture");
  assert.equal(record.outcome, "passed");
  assert.equal(record.failure, undefined);
  const run = record.qualification?.runId;
  const deploy = record.deploy.runId;
  for (const id of [run, deploy])
    assert.ok(typeof id === "string" && /^[1-9]\d*$/u.test(id), "Invalid hosted run id");

  const result = JSON.parse(readFileSync(path.join(directory, "out/wave6.json")));
  assert.equal(result.status, "passed");
  const baselines = {};
  for (const method of ["fts", "pgvector"]) {
    const { recall, latencyMs } = result.baselines[method];
    assert.equal(recall, 1);
    assert.ok(Number.isFinite(latencyMs) && latencyMs >= 0, "Invalid retrieval latency");
    baselines[method] = { recall, latencyMs };
  }
  return assemble(input, { status: "passed", command, run, digest, candidate, deploy, baselines });
}

export function assembleWave6(input) {
  return assemble(input, { status: "pending" });
}

function assemble(
  { candidate, versions, landings, packets, errors, corpora },
  hostedQualification,
) {
  const checks = [];
  const merged = dependencyIssues.flatMap((issue) => {
    const matches = landings.filter(
      (entry) => entry.issue === issue && /^[a-f0-9]{40}$/u.test(entry.commit),
    );
    return matches.length === 1 ? matches : [];
  });
  const missing = dependencyIssues.filter(
    (issue) => !merged.some((entry) => entry.issue === issue),
  );
  function check(id, source, verify, summary) {
    let status = "missing",
      reason = errors[source] ?? "No source-matched evidence";
    if (source === "candidate" || packets[source]) {
      try {
        assert.ok(verify(), "Required observation is missing or its values disagree");
        status = "passed";
        reason = undefined;
      } catch (e) {
        reason =
          id === "landings"
            ? e.message.split("\n")[0]
            : "Required observation is missing or its values disagree";
      }
    }
    checks.push({
      id,
      status,
      ...(reason ? { reason } : {}),
      ...(status === "passed" && summary ? { evidence: summary() } : {}),
      source,
    });
  }
  const r = packets.retrieval?.report,
    c = packets.consolidation?.report,
    l = packets.learning?.report,
    v = packets.vector?.report,
    p = packets.privacy?.report,
    n = packets.native;
  check(
    "landings",
    "candidate",
    () => {
      assert.equal(candidate.clean, true, "Candidate has uncommitted changes");
      assert.ok(
        !missing.length,
        `Missing protected landings ${missing.map((issue) => `#${issue}`).join(", ")}`,
      );
      return true;
    },
    () => merged,
  );
  for (const stage of stages) {
    check(
      `${stage}Run`,
      stage,
      () => packets[stage].completed,
      () => packets[stage].artifacts.outcomes,
    );
  }
  check(
    "retrieval",
    "retrieval",
    () =>
      r.suite === "retrieval" &&
      r.commit === candidate.commit &&
      r.corpusHash === corpora.retrieval &&
      sameNamed(
        r.cases,
        [RETRIEVAL_LAUNCHER, RETRIEVAL_NATIVE].map((fullName) => ({
          file: RETRIEVAL_JOURNEY,
          fullName,
        })),
      ) &&
      evalCases(r) &&
      r.leakageCount === 0 &&
      r.queries.length > 0 &&
      positive(r.indexVersion) &&
      r.queries.every((q) => Array.isArray(q.leaks) && q.leaks.length === 0),
    () => ({
      corpusHash: r.corpusHash,
      indexVersion: r.indexVersion,
      cases: r.cases,
      metrics: r.metrics,
      leakageCount: r.leakageCount,
      queries: r.queries.length,
    }),
  );
  check(
    "consolidation",
    "consolidation",
    () =>
      c.suite === "consolidation" &&
      c.commit === candidate.commit &&
      c.corpusHash === corpora.consolidation &&
      c.passed === true &&
      namedCase(c.cases, {
        file: "apps/runtime/test/consolidation.postgres.test.ts",
        fullName:
          "consolidation jobs over PostgreSQL scores fixed contradictory testimony through recorded PostgreSQL summary generation",
      }) &&
      evalCases(c) &&
      metricsOk(c.metrics),
    () => ({ corpusHash: c.corpusHash, metrics: c.metrics, cases: c.cases, provider: c.provider }),
  );
  check(
    "learning",
    "learning",
    () => {
      assert.ok(
        l.suite === "learning" &&
          l.passed === true &&
          l.commit === candidate.commit &&
          l.corpusHash === corpora.learning &&
          evalCases(l) &&
          sameNamed(
            l.cases,
            learningJourneys.flatMap(([file, outer, inner]) =>
              [outer, inner].map((fullName) => ({ file, fullName })),
            ),
          ),
      );
      const a = l.visibleShelterLesson,
        b = a.control;
      assert.deepEqual(a.history, b.history);
      assert.ok(a.history.commandIds.length === a.history.count && positive(a.history.count));
      assert.equal(a.choice.simulationTime, b.choice.simulationTime);
      assert.notDeepEqual(a.choice.selectedAction, b.choice.selectedAction);
      for (const arm of [a, b]) {
        assert.ok(
          arm.exposure.length === 2 &&
            arm.physicalEvents.length > 0 &&
            arm.choice.revisions.length > 0,
        );
        assert.deepEqual(arm.choice.publicCognition, { version: 1, status: "withheld" });
        assert.equal(arm.choice.observeOnly, 403);
      }
      privateLearningChain(l);
      return true;
    },
    () => ({
      corpusHash: l.corpusHash,
      cases: l.cases,
      physicalCommandCount: l.visibleShelterLesson.history.count,
      physicalHistoryHash: l.visibleShelterLesson.history.hash,
      decisionTime: l.visibleShelterLesson.choice.simulationTime,
      taught: l.visibleShelterLesson.choice.selectedAction,
      control: l.visibleShelterLesson.control.choice.selectedAction,
      referenceChain: privateLearningChain(l),
    }),
  );
  check(
    "vector",
    "vector",
    () =>
      v.suite === "vector" &&
      namedCase(packets.vector.cases, {
        file: "apps/runtime/test/vector-eval.postgres.test.ts",
        fullName: "measures the fixed vector corpus through authorized PostgreSQL search",
      }) &&
      positive(v.indexCoverage?.expectedItems) &&
      v.indexCoverage.writtenItems === v.indexCoverage.expectedItems &&
      v.corpusHash === corpora.vector &&
      v.hnswEnabled &&
      text(v.route.model) &&
      positive(v.route.dimension) &&
      positive(v.indexSize.embeddingTableBytes) &&
      positive(v.indexSize.embeddingIndexBytes) &&
      Number.isFinite(v.costPer1000Items.value) &&
      v.costPer1000Items.value >= 0 &&
      Object.values(v.metrics).length > 0 &&
      Object.values(v.metrics).every((x) => positive(x.latencyMs.samples) && x.latencyMs.p95 > 0) &&
      positive(v.queries.length),
    () => ({
      cases: packets.vector.cases,
      indexCoverage: v.indexCoverage,
      route: v.route,
      corpusHash: v.corpusHash,
      costPer1000Items: v.costPer1000Items,
      indexSize: v.indexSize,
      metrics: v.metrics,
      queries: v.queries.length,
    }),
  );
  check(
    "privacy",
    "privacy",
    () =>
      p.passed === true &&
      p.rows?.length === 3 &&
      ["decision-cognition", "policy-chain", "actor-household"].every((s) =>
        p.rows.some(
          (x) =>
            x.subject === s && x.status === "passed" && x.cases.every((k) => k.status === "passed"),
        ),
      ),
    () => p.rows,
  );
  for (const [id, requirements] of Object.entries(cases)) {
    const source = id === "teaching" ? "teaching" : "native";
    check(
      id,
      source,
      () => sameNamed(packets[source].cases, requirements),
      () => requirements.map((x) => ({ ...x, status: "passed" })),
    );
  }
  check(
    "replayHashes",
    "native",
    () =>
      positive(n.replay?.liveEvents) &&
      n.replay.liveEvents === n.replay.rebuiltEvents &&
      hashes.test(n.replay.liveHash) &&
      n.replay.liveHash === n.replay.rebuiltHash,
    () => n.replay,
  );
  for (const [id, validate] of Object.entries(observationChecks)) {
    const evidence = [];
    for (const stage of ["native", "learning"]) {
      const packet = packets[stage];
      if (!packet?.observations?.[id]) continue;
      const receipts =
        stage === "native"
          ? packet.cases
          : own(checks, "learning")?.status === "passed"
            ? packet.report.cases
            : [];
      for (const item of packet.observations[id]) evidence.push({ stage, item, receipts });
    }
    check(id, "native", () => validate(measuredObservation(evidence)));
    const witnesses = evidence.filter(({ item, receipts }) => namedCase(receipts, item));
    if (witnesses.length)
      checks.at(-1).evidence = {
        cases: witnesses.map(({ stage, item: { file, fullName, evidence } }) => ({
          stage,
          file,
          fullName,
          fields: Object.keys(evidence).sort(),
          evidenceHash: digest(JSON.stringify(evidence)),
        })),
      };
  }
  const decisions = rows.map((required, i) => ({
    item: checklist.items[i],
    status: required.every((id) => own(checks, id)?.status === "passed") ? "passed" : "incomplete",
    required,
  }));
  const incomplete = checks.filter((x) => x.status !== "passed").map((x) => x.id);
  const passed = incomplete.length === 0 && candidate.clean;
  decisions.push(
    {
      item: checklist.items.at(-2),
      status: passed ? "passed" : "incomplete",
      required: [
        "replayHashes",
        "embeddingRebuild",
        "summaryDeletion",
        ...stages.map((stage) => `${stage}Run`),
      ],
    },
    { item: checklist.items.at(-1), status: hostedQualification.status },
  );
  return {
    schemaVersion: 1,
    wave: 6,
    scope: "local",
    decision: passed ? "qualified" : "incomplete",
    candidate,
    versions,
    landings: { merged, missing },
    corpora,
    checks,
    checklist: decisions,
    incomplete,
    hostedQualification,
    pending: checklist.pendingObligations.filter(
      ({ id }) => id !== "hosted-qualification" || hostedQualification.status === "pending",
    ),
    artifacts: Object.fromEntries(
      Object.entries(packets).map(([stage, value]) => [stage, value.artifacts]),
    ),
  };
}
