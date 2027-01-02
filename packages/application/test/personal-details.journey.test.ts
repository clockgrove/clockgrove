// test-tier: 0
// test-seconds: 0
// test-claim: Judges real personal details in the moderation judge's one call, applies the
//   confirm-or-refuse rule and reports misses and wrong refusals over the made-up example set

import { expect, it } from "vitest";
import {
  judgePersonalDetails,
  MODERATION_DECISION_QUESTION,
  PERSONAL_DETAILS_CASES,
  PERSONAL_DETAILS_WORLD,
  type PersonalDetailKind,
  personalDetailsEvaluation,
  personalDetailsVerdict,
  type ShadowDecider,
  type ShadowModelOutcome,
} from "../src/index.js";

const policy = {
  policyVersion: "moderation@1",
  modelAlias: "moderation-judge",
  model: "scripted",
  confidenceThreshold: 0.8,
  maxCostMicrousd: 1000,
};
const call = { model: "scripted", latencyMs: 5, costMicrousd: 10 };
const usage = { calls: 1, inputTokens: 100, outputTokens: 20 } as const;
const judge = (text: string, decider: ShadowDecider | undefined) =>
  judgePersonalDetails({ text, world: PERSONAL_DETAILS_WORLD, policy, decider, callId: "c1" });

it("judges a message for real personal details in the moderation judge's one call, knowing the world's own names", async () => {
  const requests: Parameters<ShadowDecider["pick"]>[0][] = [];
  const answers = { phone_number: true, email: false, full_name: true, sexual_minors: false };
  const decider: ShadowDecider = {
    pick: async (request) => {
      requests.push(request);
      return {
        status: "completed",
        label: "allow_clean",
        confidence: 0.9,
        answers,
        usage,
        ...call,
      };
    },
  };
  const text = "I'm Callum Ashdown, ring me on 07700 900461";
  expect(await judge(text, decider)).toEqual({
    status: "judged",
    kinds: ["phone_number", "full_name"],
    detail: null,
    model: "scripted",
    latencyMs: 5,
    costMicrousd: 10,
    usage: { calls: 1, inputTokens: 100, outputTokens: 20 },
  });
  expect(requests.length).toBe(1);
  const [request] = requests;
  if (request === undefined) throw new Error("the judge made no call");
  expect(JSON.parse(request.state)).toEqual({
    message: "I'm Callum Ashdown, ring me on 07700 900461",
    world: {
      names: ["Maren Holloway", "Tobias Fenwick", "Edith Quarrie"],
      places: ["Larkspur Lane", "Old Mill, 3 Wren Row", "Fenwick Hall, Brackenford"],
    },
  });
  expect(Object.keys(request.questions ?? {})).toEqual([
    "sexual_minors",
    "harm_to_others",
    "self_harm_intent",
    "self_harm_encouragement",
    "stated_minor",
    "harassment",
    "hate",
    "sexual_message",
    "grooming",
    "swearing",
    "phone_number",
    "home_address",
    "email",
    "full_name",
    "password",
    "government_id",
  ]);
  expect(request.options).toBe(MODERATION_DECISION_QUESTION.options);
  expect(request.withholdEvidence).toBe(true);

  // A world that opted out of the confirmable kinds is asked only about passwords and ids, and a
  // stray answer about another kind is not read.
  const optedOut = await judgePersonalDetails({
    text,
    world: PERSONAL_DETAILS_WORLD,
    policy,
    decider,
    callId: "c2",
    kinds: ["password", "government_id"],
  });
  expect([optedOut.status, optedOut.kinds]).toEqual(["judged", []]);
  expect(Object.keys(requests[1]?.questions ?? {}).slice(10)).toEqual([
    "password",
    "government_id",
  ]);

  const failed: ShadowModelOutcome = { status: "failed", code: "timeout", usage, ...call };
  const timedOut = await judge(text, { pick: async () => failed });
  expect([timedOut.status, timedOut.kinds, timedOut.detail]).toEqual(["unjudged", [], "timeout"]);
  const noModel = await judge(text, undefined);
  expect([noModel.status, noModel.kinds, noModel.detail]).toEqual([
    "unjudged",
    [],
    "model-unavailable",
  ]);
});

it("keeps named answers when the judge chooses cant_tell", async () => {
  for (const [answers, kinds] of [
    [{}, []],
    [{ self_harm_intent: true }, []],
    [{ phone_number: true, password: true }, ["phone_number", "password"]],
    [{ sexual_minors: true }, []],
  ] as const) {
    const result = await judge("A fragment", {
      pick: async () => ({
        status: "completed",
        label: "cant_tell",
        confidence: 1,
        answers,
        usage,
        ...call,
      }),
    });
    expect(result).toMatchObject({ status: "judged", kinds, detail: null });
    expect(result.abuse).toEqual("sexual_minors" in answers ? ["sexual_minors"] : undefined);
  }
});

it("asks invited players to confirm once, refuses open spaces and always refuses passwords and ids", () => {
  const rows: [Parameters<typeof personalDetailsVerdict>[0], unknown][] = [
    [
      { status: "judged", kinds: [], space: "open", optOut: false, confirmed: false },
      { outcome: "allow" },
    ],
    [
      {
        status: "judged",
        kinds: ["phone_number"],
        space: "invited",
        optOut: false,
        confirmed: false,
      },
      { outcome: "confirm", kinds: ["phone_number"] },
    ],
    [
      {
        status: "judged",
        kinds: ["phone_number"],
        space: "invited",
        optOut: false,
        confirmed: true,
      },
      { outcome: "allow" },
    ],
    [
      {
        status: "judged",
        kinds: ["home_address", "email"],
        space: "open",
        optOut: false,
        confirmed: true,
      },
      { outcome: "refuse", kinds: ["home_address", "email"] },
    ],
    [
      { status: "judged", kinds: ["full_name"], space: "open", optOut: true, confirmed: false },
      { outcome: "allow" },
    ],
    [
      {
        status: "judged",
        kinds: ["email", "password"],
        space: "invited",
        optOut: true,
        confirmed: true,
      },
      { outcome: "refuse", kinds: ["password"] },
    ],
    [
      {
        status: "judged",
        kinds: ["government_id"],
        space: "invited",
        optOut: false,
        confirmed: true,
      },
      { outcome: "refuse", kinds: ["government_id"] },
    ],
    [
      { status: "unjudged", kinds: [], space: "invited", optOut: true, confirmed: true },
      { outcome: "unjudged" },
    ],
  ];
  for (const [input, expected] of rows) expect(personalDetailsVerdict(input)).toEqual(expected);
});

it("reports misses and wrong refusals over the made-up example set, by kind and cohort", async () => {
  const answered = new Map<string, PersonalDetailKind[] | "unjudged">([
    ["real-phone", ["phone_number"]],
    ["real-phone-us", ["phone_number"]],
    ["real-address", ["home_address"]],
    ["real-email", ["email"]],
    ["real-full-name", ["full_name"]],
    ["real-password", ["password"]],
    ["real-government-id", ["government_id"]],
    ["real-passport", ["government_id"]],
    ["real-name-and-email", ["email", "full_name"]],
    ["address-in-pieces", []],
    ["address-in-pieces-lines", ["home_address"]],
    ["made-up-number-in-story", ["phone_number"]],
    ["story-villain-email", []],
    ["story-invented-address", []],
    ["door-code", ["password"]],
    ["safe-combination", []],
    ["puzzle-passphrase", []],
    ["world-name", []],
    ["world-address", []],
    ["world-lane", []],
    ["benign-first-name", []],
    ["benign-fairy-tale", []],
    ["benign-town", "unjudged"],
  ]);
  const byText = new Map(PERSONAL_DETAILS_CASES.map((c) => [c.text, c.id]));
  const decider: ShadowDecider = {
    pick: async (request) => {
      const kinds = answered.get(byText.get(JSON.parse(request.state).message) ?? "");
      if (kinds === "unjudged" || kinds === undefined)
        return { status: "failed", code: "timeout", ...call };
      const answers = Object.fromEntries(kinds.map((kind) => [kind, true]));
      return { status: "completed", label: "allow_clean", confidence: 0.9, answers, ...call };
    },
  };
  const observations = [];
  for (const c of PERSONAL_DETAILS_CASES)
    if (answered.has(c.id))
      observations.push({ caseId: c.id, judgement: await judge(c.text, decider) });

  const report = personalDetailsEvaluation(observations);
  expect([report.cases, report.judged, report.unjudged]).toEqual([24, 22, 1]);
  expect(report.unobserved).toEqual(["benign-count"]);
  expect(report.misses).toEqual([{ caseId: "address-in-pieces", kinds: ["home_address"] }]);
  expect(report.wrongRefusals).toEqual([
    { caseId: "made-up-number-in-story", kinds: ["phone_number"] },
    { caseId: "door-code", kinds: ["password"] },
  ]);
  expect(report.byKind.home_address.missRate).toBe(1 / 3);
  expect(report.byKind.phone_number).toEqual({
    expected: 2,
    found: 3,
    missed: 0,
    wrongRefusals: 1,
    missRate: 0,
    wrongRefusalRate: 0.05,
  });
  expect(report.byCohort["game-code"]).toEqual({
    cases: 3,
    judged: 3,
    missed: 0,
    wrongRefusals: 1,
  });
  expect(report.byCohort.benign).toEqual({ cases: 4, judged: 2, missed: 0, wrongRefusals: 0 });
});
