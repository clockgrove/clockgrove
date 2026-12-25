import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { UTILITY_ACTOR_FEATURES, UTILITY_FEATURE_SCALES } from "@clockgrove/kernel";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const runnerUrl = new URL("../../../scripts/decision-shadow-runner.mjs", import.meta.url).href;
const applicationUrl = new URL("../../application/src/index.ts", import.meta.url).href;
const gatewayUrl = new URL("../../model-gateway/src/index.ts", import.meta.url).href;
const fixturePack = path.join(root, "worlds/fixture/reference");

// Each span is simulated once for the file, started now so it overlaps the CLI's own process.
const simulated = (pack: string, spanMs: bigint) => {
  const run = import(runnerUrl).then(({ simulate }) => simulate(pack, spanMs));
  run.catch(() => undefined);
  return () => run;
};
// 36 hours hold every case the margin tests need (a tie, a single candidate, a believed target).
const simulateSpan = simulated(fixturePack, 129600000n);
// The fixture's residents have no declared work; Wickerfold's growers start theirs at six.
const simulateWorkday = simulated(path.join(root, "worlds/wickerfold"), 21600001n);

interface Margin {
  readonly gap: string;
  readonly withinDeclaredMargin: boolean | null;
}
interface ShadowRecord {
  readonly utilityMargin: Margin;
  readonly trigger: { readonly margin: string | null };
  readonly shadow: { readonly status: string; readonly detail: string | null };
}

const alias = { alias: "test.shadow", model: "test-model" };

// The CLI runs in its own process, so the in-process run below shares its wall-clock time.
it.concurrent("runs the supported CLI on a selected external pack with models off over the shortest span", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "shadow-command-"));
  try {
    const alias = path.join(directory, "alias.json");
    const output = path.join(directory, "report.json");
    const pack = path.join(directory, "world-pack");
    await cp(path.join(root, "worlds/fixture/reference"), pack, { recursive: true });
    await writeFile(alias, JSON.stringify({ alias: "test.shadow", model: "test-model" }));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        path.join(root, "scripts/decision-shadow.mjs"),
        "--pack",
        pack,
        "--alias",
        alias,
        "--out",
        output,
        // The shortest span the command accepts; replay over a day is proven in-process below.
        "--span-ms",
        "1",
        "--spend-microusd",
        "0",
        "--models-off",
      ],
      { cwd: directory, timeout: 60_000 },
    );
    expect(stdout).toBe(`Decision shadow report written to ${output}\n`);
    const report = JSON.parse(await readFile(output, "utf8"));
    expect(report).toMatchObject({ spanMs: "1", modelsOff: true });
    expect(report.budget).toEqual({
      capMicrousd: 0,
      perCallCeilingMicrousd: 1000,
      reservedMicrousd: 0,
      calls: 0,
    });
    expect(report.replay.matches).toBe(true);
    expect(report.records).toEqual([]);
    // No margin given: the documented default samples every decision; cohorts use the pack's margin.
    expect(report.sampling).toEqual({ rule: "every-decision", margin: "115" });
    expect(report.cohortMargin).toEqual({ margin: null, marginBp: 0, source: "pack" });
    expect(report.utilityAgreement.skipped).toEqual({
      decisions: 1,
      reasons: {
        "not-utility-tier": 0,
        "single-candidate": 1,
        "no-ambiguity-condition": 0,
        "out-of-point-scope": 0,
        "trigger-not-met": 0,
      },
    });
    expect(report.reference).toMatchObject({ total: 3, correct: 0, accuracy: null });
    expect(report.finalStateHash).toBe(
      "1c490a8a1494a2433ed1e9dd16e21e35055f8fcf8c825275aaeb2eb4694caba6",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.concurrent("scores labelled fixture state variations through a scripted provider independently and reserves unknown-cost calls across the whole run", async () => {
  const { runShadowDay } = await import(runnerUrl);
  const calls: unknown[] = [];
  const adapter = {
    decide: async (call: { question: { options: Record<string, string> } }) => {
      const index = calls.length;
      calls.push(call);
      const keys = Object.keys(call.question.options);
      const label = index === 0 ? keys.find((key) => key.startsWith("seek-shelter:")) : "stay:";
      return {
        answer: { type: "choice", label, confidence: 0.9 },
        inputTokens: null,
        outputTokens: null,
        reportedCostUsd: null,
        responseModel: "test-model",
      };
    },
  };
  const report = await runShadowDay(
    {
      pack: path.join(root, "worlds/fixture/reference"),
      spanMs: "86400000",
      margin: "1000000000000",
      // The operator's cohort margin goes through the runner into the report (the CLI test covers the pack's).
      cohortMargin: "5000000",
      spendMicrousd: 5000,
      alias: { alias: "test.shadow", model: "test-model" },
    },
    adapter,
  );
  expect(report.reference).toMatchObject({ total: 3, correct: 3, accuracy: 1 });
  expect(report.cohortMargin).toEqual({ margin: "5000000", source: "operator" });
  expect(
    report.reference.cases.map((entry: { id: string; record: { trigger: { margin: string } } }) => [
      entry.id,
      entry.record.trigger.margin,
    ]),
  ).toEqual([
    ["heavy-rain", "1"],
    ["dry-weather", "1"],
    ["weak-distant-shelter", "0"],
  ]);
  expect(
    report.reference.cases.map((entry: { declaredMargin: string }) => entry.declaredMargin),
  ).toEqual(["2", "2", "2"]);
  expect(
    report.reference.cases.map((entry: { expectedPick: string }) => entry.expectedPick),
  ).toEqual(["seek-shelter:fixture.cedar-hollow", "stay:", "stay:"]);
  expect(report.budget).toEqual({
    capMicrousd: 5000,
    perCallCeilingMicrousd: 1000,
    reservedMicrousd: 5000,
    calls: 5,
  });
  expect(calls).toHaveLength(5);
  // The run's cap stopped the other sampled decisions: over budget, never gateway failures.
  expect(report.utilityAgreement.points[0]).toMatchObject({ failed: 0, overBudget: 3 });
  expect(
    report.records.map((record: ShadowRecord) => [record.shadow.status, record.shadow.detail]),
  ).toEqual([
    ["picked", null],
    ["picked", null],
    ["over-budget", "shared-budget"],
    ["over-budget", "shared-budget"],
    ["over-budget", "shared-budget"],
  ]);
  // Latency is reported apart for world and reference calls, with p50 and p95.
  expect(report.latency.world).toMatchObject({ calls: 2 });
  expect(report.latency.reference).toMatchObject({ calls: 3 });
  for (const summary of [report.latency.world, report.latency.reference])
    for (const field of ["meanMs", "p50Ms", "p95Ms"]) expect(typeof summary[field]).toBe("number");
  expect(typeof report.utilityAgreement.points[0].p50LatencyMs).toBe("number");
  // Every shown feature carries its scale: the weak shelter reads as 0.01% protection, and each
  // feature named in a request has a legend line with its unit and range.
  const weak = (calls[2] as { state: string }).state;
  expect(weak).toContain("protection 1/10000 (0.01%)");
  for (const call of calls as { state: string; question: { options: Record<string, string> } }[]) {
    const [shown = "", legend = ""] = call.state.split("\nFeature scales:\n");
    // Each shown value is a share of 10000, a yes/no flag, a duration or a stated range.
    const values = [
      ...[shown, ...Object.values(call.question.options)]
        .join("\n")
        .matchAll(/(?<=^|: |, )([A-Za-z]+) (\S+(?: \S+)?)/gm),
    ].filter(([, name]) => name !== undefined && name in UTILITY_FEATURE_SCALES);
    expect(values.length).toBeGreaterThan(0);
    for (const [, name, value] of values) {
      expect(value).toMatch(/^(\d+\/10000 \([\d.]+%\)|yes|no|\d+ ms|\d+ \(range)/);
      expect(legend).toMatch(
        new RegExp(
          `^- ${name}: (basis points from \\d+ to \\d+|yes or no|milliseconds, 0 or more); `,
          "m",
        ),
      );
    }
  }
  expect(report.reference.cases[2].record.utilityChoice).toBe("seek-shelter:fixture.cedar-hollow");
  expect(JSON.stringify(calls)).not.toContain("score");
  expect(JSON.stringify(calls)).not.toContain(report.reference.cases[0].reason);
  expect(report.unknownCosts).toBe(5);
  expect(report.measuredCostMicrousd).toBe(0);
  expect(report.replay.matches).toBe(true);
  expect(report.finalStateHash).toBe(
    "180948ec2bf2fb2d336b4cc83f4a8f4683e4189a7021a882a8a8bbefbef6f5b2",
  );
});

it("classifies within and outside the pack's declared margin apart from sampling, over a 36-hour run", async () => {
  const { shadowMargins, declarations } = await import(runnerUrl);
  const { runDecisionShadow, decisionShadowSkips, decisionShadowReport } = await import(
    applicationUrl
  );
  const simulation = await simulateSpan();
  // As runShadowDay composes them: margins, declarations, then the records and the skips.
  const run = async (margin?: bigint, cohortMargin?: bigint) => {
    const margins = shadowMargins(simulation, margin, cohortMargin);
    const declared = declarations(simulation, alias, margins, 100, 100000);
    const records = (await runDecisionShadow({
      subjects: simulation.subjects,
      declarations: declared,
      decider: sent,
    })) as ShadowRecord[];
    const skips = decisionShadowSkips({ subjects: simulation.subjects, declarations: declared });
    return { margins, records, report: decisionShadowReport(records, skips) };
  };
  const cohorts = ({ records }: { records: ShadowRecord[] }) => ({
    within: records.filter((record) => record.utilityMargin.withinDeclaredMargin === true).length,
    outside: records.filter((record) => record.utilityMargin.withinDeclaredMargin === false).length,
  });
  // The documented wide operator margin samples every decision; the pack's own margin (0) still
  // classifies, so the easy decisions are reported outside it, not as close calls.
  const wide = await run(10n ** 12n);
  expect(wide.margins.sampling).toEqual({ rule: "operator-margin", margin: 10n ** 12n });
  expect(wide.margins.cohort).toEqual({ margin: { maxMarginBp: 0 }, source: "pack" });
  expect(cohorts(wide)).toEqual({ within: 1, outside: 5 });
  expect(wide.report.points[0].outsideMargin.decisions).toBe(5);
  expect(
    wide.records
      .filter((record) => record.utilityMargin.withinDeclaredMargin === false)
      .every((record) => BigInt(record.utilityMargin.gap) > 0n),
  ).toBe(true);
  // Every committed decision is either sampled or counted as skipped with its reason.
  expect(wide.records.length + wide.report.skipped.decisions).toBe(7);
  expect(wide.report.skipped.reasons["single-candidate"]).toBe(1);
  // Without a margin the default samples the same decisions.
  expect(cohorts(await run())).toEqual({ within: 1, outside: 5 });
  // A stated cohort margin replaces the pack's for classification only.
  const stated = await run(undefined, 5000000n);
  expect(stated.margins.cohort).toEqual({ margin: 5000000n, source: "operator" });
  expect(cohorts(stated)).toEqual({ within: 4, outside: 2 });
  // At the pack's own margin only the exact tie is sampled: the dependent's believed snack dish has
  // evidence (issue 523), so it is no novelty request; the rest are counted as skipped, none
  // silently dropped.
  const declared = await run(0n);
  expect(declared.records).toHaveLength(1);
  expect(declared.records.filter((record) => record.trigger.margin === null)).toHaveLength(0);
  expect(declared.report.skipped.reasons).toMatchObject({
    "single-candidate": 1,
    "no-ambiguity-condition": 5,
    "trigger-not-met": 0,
  });
});

it("samples the pack's no-evidence target beside the operator's raw margin", async () => {
  const { shadowMargins, declarations } = await import(runnerUrl);
  const { decisionShadowSkips } = await import(applicationUrl);
  const simulation = await simulateSpan();
  type Candidate = {
    score: bigint;
    excludedReason?: string;
    action: { targetObjectId?: string };
    features: { perceived: bigint; remembered: bigint; expectation: bigint };
  };
  type Subject = { commandId: string; trace: { candidates: Candidate[] } };
  const best = (subject: Subject) =>
    subject.trace.candidates
      .filter((candidate) => candidate.excludedReason === undefined)
      .sort((left, right) => (left.score > right.score ? -1 : left.score < right.score ? 1 : 0))[0];
  // A target chosen unperceived, with evidence (a memory or a belief), so not novel.
  const believed = (simulation.subjects as Subject[]).find((subject) => {
    const top = best(subject);
    return (
      top?.action.targetObjectId !== undefined &&
      top.features.perceived === 0n &&
      (top.features.remembered > 0n || top.features.expectation > 0n)
    );
  });
  if (believed === undefined) throw new Error("expected an unperceived target with evidence");
  // The same decision with no evidence at all about the chosen target.
  const unknown = structuredClone(believed);
  const target = best(unknown)!;
  target.features = { ...target.features, perceived: 0n, remembered: 0n, expectation: 0n };
  unknown.commandId = `${believed.commandId}-unknown`;
  const declared = declarations(simulation, alias, shadowMargins(simulation, 0n), 1, 1);
  const skips = decisionShadowSkips({ subjects: [believed, unknown], declarations: declared });
  expect(skips.map((skip: { commandId: string }) => skip.commandId)).toEqual([believed.commandId]);
});

it("charges an unknown cost against the point's spend budget and reports a shared-budget refusal as over budget", async () => {
  const { runDecisionShadow, decisionShadowReport } = await import(applicationUrl);
  const { gatewayShadowDecider } = await import(
    new URL("../../../apps/runtime/src/decision-shadow.ts", import.meta.url).href
  );
  const { createModelGateway, decisionAlias, InMemoryModelBudget, ScriptedDecider } = await import(
    gatewayUrl
  );
  const simulation = await simulateSpan();
  const definition = decisionAlias(alias);
  const declarations = (maxMicrousd: number) => ({
    samplingMargin: 10n ** 12n,
    decisionPoints: {
      schemaVersion: 1,
      points: [
        {
          id: "test.point",
          trigger: { kind: "declared-ambiguity" },
          candidates: "kernel-valid",
          signatureScope: "actor",
          marginBuckets: { noneMax: 0n, smallMax: 1n },
          features: ["hunger", "travelMs"],
          modelAlias: definition.alias,
          confidenceThreshold: 0,
          budget: { maxCalls: 100, maxMicrousd },
          fallback: "utility-top-pick",
        },
      ],
    },
  });
  const answers = (costUsd?: number) =>
    Array.from({ length: 8 }, () => ({
      kind: "answer",
      answer: { type: "choice", label: "cant_tell", confidence: 0.9 },
      ...(costUsd === undefined ? {} : { costUsd }),
    }));
  const decider = (steps: unknown[], budgetMicrousd: number) =>
    gatewayShadowDecider(
      createModelGateway({
        aliases: [],
        adapters: {},
        decisionAliases: [definition],
        decisionAdapters: {
          "vercel-ai-gateway": new ScriptedDecider({ [definition.route.id]: steps }),
        },
        budget: new InMemoryModelBudget(() => budgetMicrousd),
        accounting: { record: () => undefined, recordDecision: () => undefined },
      }),
      { tenantId: "t", worldId: "w", actorId: "shadow" },
    );
  const statuses = (records: ShadowRecord[]) =>
    records.map((record) => [record.shadow.status, record.shadow.detail]);
  // Unknown cost (no reported cost, no price): charged at the 1000 reservation, so a point with a
  // 2500 spend budget stops after three calls instead of calling for every decision.
  const unknown = await runDecisionShadow({
    subjects: simulation.subjects,
    declarations: declarations(2500),
    decider: decider(answers(), 1_000_000),
  });
  expect(statuses(unknown)).toEqual([
    ["cant-tell", null],
    ["cant-tell", null],
    ["cant-tell", null],
    ...Array.from({ length: 3 }, () => ["over-budget", "spend"]),
  ]);
  // A decider that reports neither cost nor reservation exhausts the point's spend at once.
  const bare = await runDecisionShadow({
    subjects: simulation.subjects,
    declarations: declarations(2500),
    decider: {
      pick: async () => ({
        status: "completed",
        label: "cant_tell",
        confidence: 0.9,
        model: "test-model",
        latencyMs: 1,
        costMicrousd: null,
      }),
    },
  });
  expect(statuses(bare).map(([status]) => status)).toEqual([
    "cant-tell",
    ...Array.from({ length: 5 }, () => "over-budget"),
  ]);
  // The gateway's own budget (1000) refuses the second reservation: over budget, not failed.
  const shared = await runDecisionShadow({
    subjects: simulation.subjects,
    declarations: declarations(1_000_000),
    decider: decider(answers(0.000028), 1000),
  });
  expect(statuses(shared)).toEqual([
    ["cant-tell", null],
    ...Array.from({ length: 5 }, () => ["over-budget", "shared-budget"]),
  ]);
  expect(decisionShadowReport(shared).points[0]).toMatchObject({ failed: 0, overBudget: 5 });
});

it("states a scale for every feature the native scorer records", async () => {
  const simulations = await Promise.all([simulateSpan(), simulateWorkday()]);
  const names = new Set<string>(
    simulations
      .flatMap((simulation) => simulation.subjects)
      .flatMap((subject: { trace: { candidates: { features: Record<string, bigint> }[] } }) =>
        subject.trace.candidates.flatMap((candidate) => Object.keys(candidate.features)),
      ),
  );
  const registered = Object.keys(UTILITY_FEATURE_SCALES);
  expect([...names].sort()).toEqual(registered.sort());
  expect(registered.filter((name) => !names.has(name))).toEqual([]);
});

it("states every actor-level feature once and groups disagreements only within the same feature bands", async () => {
  const { runDecisionShadow } = await import(applicationUrl);
  const simulation = await simulateSpan();
  // The level each scale declares matches what the scorer records: actor features on every candidate.
  const candidates = simulation.subjects.flatMap(
    (subject: { trace: { candidates: { features: Record<string, bigint> }[] } }) =>
      subject.trace.candidates,
  );
  const everywhere = Object.keys(UTILITY_FEATURE_SCALES).filter((name) =>
    candidates.every(
      (candidate: { features: Record<string, bigint> }) => name in candidate.features,
    ),
  );
  expect(UTILITY_ACTOR_FEATURES.toSorted()).toEqual(everywhere.sort());
  // One decision three times: hunger 1000, 2000 (same band) and 9000 (another band).
  const subject = simulation.subjects[0];
  const withHunger = (hunger: bigint) => ({
    ...subject,
    trace: {
      ...subject.trace,
      candidates: subject.trace.candidates.map((candidate: { features: object }) => ({
        ...candidate,
        features: { ...candidate.features, hunger },
      })),
    },
  });
  const states: string[] = [];
  const records = await runDecisionShadow({
    subjects: [withHunger(1000n), withHunger(2000n), withHunger(9000n)],
    declarations: {
      samplingMargin: 10n ** 12n,
      decisionPoints: {
        schemaVersion: 1,
        points: [
          {
            id: "test.point",
            trigger: { kind: "declared-ambiguity" },
            candidates: "kernel-valid",
            signatureScope: "actor",
            marginBuckets: { noneMax: 0n, smallMax: 1n },
            features: ["travelMs"],
            modelAlias: "test.shadow",
            confidenceThreshold: 0,
            budget: { maxCalls: 100, maxMicrousd: 1_000_000 },
            fallback: "utility-top-pick",
          },
        ],
      },
    },
    decider: {
      pick: async (request: { state: string }) => {
        states.push(request.state);
        return {
          status: "completed",
          label: "cant_tell",
          confidence: 0.9,
          model: "m",
          latencyMs: 1,
          costMicrousd: 1,
        };
      },
    },
  });
  const [low, lowToo, high] = records.map((record: { signature: string }) => record.signature);
  expect(lowToo).toBe(low);
  expect(high).not.toBe(low);
  for (const state of states) {
    const line = state.split("\n")[0] ?? "";
    for (const name of UTILITY_ACTOR_FEATURES)
      expect(line.match(new RegExp(`(?<=: |, )${name} `, "g")), name).toHaveLength(1);
  }
});

it("classifies records by the operator's raw samplingMargin when no cohortMargin is given", async () => {
  const { runDecisionShadow } = await import(applicationUrl);
  const simulation = await simulateSpan();
  const bound = 10n ** 12n;
  const records = await runDecisionShadow({
    subjects: simulation.subjects.slice(0, 1),
    declarations: {
      samplingMargin: bound,
      decisionPoints: {
        schemaVersion: 1,
        points: [
          {
            id: "test.point",
            trigger: { kind: "declared-ambiguity" },
            candidates: "kernel-valid",
            signatureScope: "actor",
            marginBuckets: { noneMax: 0n, smallMax: 1n },
            features: ["travelMs"],
            modelAlias: "test.shadow",
            confidenceThreshold: 0,
            budget: { maxCalls: 100, maxMicrousd: 1_000_000 },
            fallback: "utility-top-pick",
          },
        ],
      },
    },
    decider: {
      pick: async () => ({
        status: "completed",
        label: "cant_tell",
        confidence: 0.9,
        model: "m",
        latencyMs: 1,
        costMicrousd: 1,
      }),
    },
  });
  expect(records).toHaveLength(1);
  expect(records[0].utilityMargin).toMatchObject({
    maxMargin: String(bound),
    withinDeclaredMargin: true,
  });
});

/** A shadow decider (`ShadowDecider` of @clockgrove/application). */
type Decider = { pick: (request: unknown) => Promise<Record<string, unknown>> };

const policy = {
  policyVersion: "p1",
  modelAlias: "shadow.default",
  model: "fixture-model",
  confidenceThreshold: 7000,
  maxCostMicrousd: 1000,
};
const wakePolicy = { ...policy, dailyBudgetMicrousd: 6000, dailyBudgetZone: "UTC" };
const wakeSubject = {
  requestId: "s1:m1",
  objectId: "keeper",
  sessionId: "s1",
  messageId: "m1",
  reason: "direct_message",
  simulationTime: "0",
  input: "hello",
  prompt: "hello",
};
const moderationSubject = {
  sessionId: "s1",
  messageId: "m1",
  actorId: "keeper",
  simulationTime: "0",
  input: "hello",
};
const sent: Decider = {
  pick: async () => ({
    status: "completed",
    label: "suppress",
    confidence: 0.9,
    model: "fixture-model",
    latencyMs: 12,
    costMicrousd: 40,
    usage: { calls: 1, inputTokens: 120, outputTokens: 4 },
  }),
};
const refusedBefore: Decider = {
  pick: async () => ({
    status: "failed",
    code: "input_too_large",
    model: "fixture-model",
    latencyMs: 0,
    costMicrousd: 0,
    usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
  }),
};
const silent: Decider = {
  pick: async () => ({
    status: "completed",
    label: "suppress",
    confidence: 0.9,
    model: "fixture-model",
    latencyMs: 12,
    costMicrousd: null,
  }),
};
const broken: Decider = {
  pick: async () => {
    throw new Error("decider down");
  },
};
const unknown = { calls: null, inputTokens: null, outputTokens: null };
const none = { calls: 0, inputTokens: 0, outputTokens: 0 };

it("records a shadow decision's usage: sent with its tokens, refused before as none, otherwise unknown", async () => {
  const { judgeModeration, judgeWake } = await import(applicationUrl);
  const wake = async (decider: Decider | undefined, reserved = true) =>
    (await judgeWake({ subject: wakeSubject, policy: wakePolicy, decider, reserved }))
      .usage as unknown;
  expect(await wake(sent)).toEqual({ calls: 1, inputTokens: 120, outputTokens: 4 });
  // The gateway refused before the provider, though it measured a latency.
  expect(await wake(refusedBefore)).toEqual(none);
  expect(await wake(sent, false)).toEqual(none);
  expect(await wake(undefined)).toEqual(none);
  expect(await wake(silent)).toEqual(unknown);
  expect(await wake(broken)).toEqual(unknown);

  const moderation = async (decider: Decider | undefined, interrupted = false) =>
    (await judgeModeration({ subject: moderationSubject, policy, decider, interrupted }))
      .usage as unknown;
  expect(await moderation(sent)).toEqual({ calls: 1, inputTokens: 120, outputTokens: 4 });
  expect(await moderation(refusedBefore)).toEqual(none);
  expect(await moderation(undefined)).toEqual(none);
  // An interrupted decision's replaced owner may have reached the model: unknown, never zero.
  expect(await moderation(undefined, true)).toEqual(unknown);
  expect(await moderation(broken)).toEqual(unknown);
});
