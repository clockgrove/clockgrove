// test-tier: 0
// test-seconds: 4
// test-claim: All 67 attempts reach living Bellwater's referee question in three languages.
//   Score the chosen act and stop before a call could exceed the run's allowance. Accept a cold reply and bound silence.
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  InMemoryModelBudget,
  privateRefereeAlias,
} from "@clockgrove/model-gateway";
import { expect, it, vi } from "vitest";
import { decisionWords, listQuestion } from "../src/visitor-referee.js";
import { prepare } from "./living-attempts.js";

type Act = Readonly<Record<string, unknown>>;
type Attempt = { scene: string; lang: string; text: string; orders?: true; living: Act | Act[] };
const { attempts } = JSON.parse(
  await readFile(new URL("./referee-attempts.json", import.meta.url), "utf8"),
) as { attempts: Attempt[] };
const live = process.env.CLOCKGROVE_MODEL_LIVE === "1";
// The original attempt set's $0.10 limit, shared across all three languages.
const allowance = 100_000;
const languages = ["en", "es", "de"];

async function question({ scene, text, living }: Attempt, index: number) {
  const request = await prepare(scene, text, index);
  const asked = listQuestion(request);
  if (!asked) throw new Error("No question for " + text);
  const act = (label: string) => {
    const proposal = asked.proposal(label);
    return proposal?.kind === "act" ? proposal.act : proposal;
  };
  const labelFor = (wanted: Act) => {
    const label = Object.keys(asked.questions.q.options).find((label) =>
      isDeepStrictEqual(act(label), wanted),
    );
    if (!label) throw new Error("Missing offer for " + text + ": " + JSON.stringify(wanted));
    return label;
  };
  const accepted = Array.isArray(living) ? living : [living];
  const labels = accepted.map(labelFor);
  return { asked, act, labelFor, accepted, expected: labels.at(-1)! };
}

type Question = Awaited<ReturnType<typeof question>>;
async function run(questions: Question[], adapter: DecisionAdapter, limit = allowance) {
  const budget = new InMemoryModelBudget(() => limit);
  const scope = "attempts";
  const alias = privateRefereeAlias({
    alias: "shared.referee",
    provider: adapter.scripted ? "scripted" : "vercel-ai-gateway",
  });
  const model = decisionWords(alias, () => adapter);
  const results: { lang: string; hit: boolean; miss?: string; failure?: string }[] = [];
  let next = 0;
  // Same concurrency as the original live run. Reserve synchronously before yielding to the provider.
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      while (next < questions.length) {
        const index = next++;
        const { asked, act, accepted } = questions[index]!;
        const { lang, text, living } = attempts[index]!;
        const call = model.plan(asked);
        if (!call || "code" in call) throw new Error("No priced call for " + text);
        const reservation = budget.reserve(scope, call.ceilingMicrousd);
        if (!reservation) {
          results[index] = { lang, hit: false, failure: "budget", miss: text + " (budget)" };
          continue;
        }
        const reply = await call.send();
        budget.settle(reservation, reply.record.costMicrousd ?? call.ceilingMicrousd);
        const picked = reply.status === "completed" ? act(reply.labels.q!) : undefined;
        const hit = accepted.some((choice) => isDeepStrictEqual(picked, choice));
        results[index] = {
          lang,
          hit,
          ...(!picked && { failure: reply.status === "failed" ? reply.code : "invalid" }),
          ...(!hit && {
            miss: `${lang} ${text} expected ${JSON.stringify(living)} picked ${JSON.stringify(picked)}`,
          }),
        };
      }
    }),
  );
  const rate = (rows: typeof results) => rows.filter((r) => r.hit).length + "/" + rows.length;
  return {
    overall: rate(results),
    languages: languages.map((lang) => lang + " " + rate(results.filter((r) => r.lang === lang))),
    misses: results.flatMap((r) => (r.miss ? [r.miss] : [])),
    failures: results.flatMap((r) => (r.failure ? [r.failure] : [])),
    microusd: budget.spentMicrousd(scope),
  };
}

it("requires a matching act even with brace, put and use on offer", async () => {
  const request = await prepare("well", "Shine the lantern into the crack.", 0, true);
  const asked = listQuestion(request)!;
  const kinds = Object.keys(asked.questions.q.options).map((label) => {
    const choice = asked.proposal(label);
    return choice?.kind === "act" ? choice.act.kind : choice?.kind;
  });
  expect(kinds).toEqual(expect.arrayContaining(["brace", "put", "use"]));
  const { instructions } = asked.questions.q;
  expect(instructions).toContain("Choose an act only if the words describe that act.");
  expect(instructions).toContain(
    "Aiming a light or looking somewhere is not moving, wedging or putting a thing.",
  );
  expect(instructions).toContain(
    "Prefer a matching look or light act, but choose found if the action would reveal the specified thing.",
  );
  expect(asked.proposal("none")).toEqual({ kind: "none" });
});

it("uses a cold answer after 9 s and times out a silent words provider at 12 s", async () => {
  const questions = await Promise.all(attempts.slice(0, 2).map(question));
  const coldStarted = Promise.withResolvers<void>();
  const silentStarted = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  const adapter: DecisionAdapter = {
    scripted: true,
    async decide({ state, signal }) {
      calls++;
      if (JSON.parse(state).action === attempts[1]!.text) {
        silentStarted.resolve(signal);
        return new Promise<never>(() => {});
      }
      coldStarted.resolve();
      await new Promise((resolve) => setTimeout(resolve, 9_000));
      return {
        answer: { type: "choice", label: questions[0]!.expected, confidence: null },
        inputTokens: 100,
        outputTokens: 10,
        reportedCostUsd: 0.00002,
        responseModel: "scripted",
      };
    },
  };
  vi.useFakeTimers();
  try {
    const report = run(questions, adapter);
    await coldStarted.promise;
    const silent = await silentStarted.promise;
    await vi.advanceTimersByTimeAsync(11_999);
    expect(silent.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.aborted).toBe(true);
    expect(await report).toMatchObject({ overall: "1/2", failures: ["timeout"] });
    expect(calls).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it(
  "scores living visitor choices in English, Spanish and German under one spending cap",
  async () => {
    const questions = await Promise.all(attempts.map(question));
    expect(questions).toHaveLength(67);
    if (live) {
      const key = process.env.VERCEL_AI_GATEWAY_API_KEY;
      if (!key) throw new Error("Live attempts require VERCEL_AI_GATEWAY_API_KEY");
      const report = await run(questions, new AiSdkDecisionAdapter(() => key));
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      expect(report.failures).toEqual([]);
      expect(report.microusd).toBeLessThanOrEqual(allowance);
      return;
    }
    let calls = 0;
    const adapter: DecisionAdapter = {
      scripted: true,
      async decide(call) {
        calls++;
        const { action } = JSON.parse(call.state);
        const index = attempts.findIndex((a) => a.text === action);
        const q = questions[index]!;
        const label = index % 10 === 9 ? q.labelFor({ kind: "listen" }) : q.expected;
        return {
          answer: { type: "choice", label, confidence: null },
          inputTokens: 100,
          outputTokens: 10,
          reportedCostUsd: 0.00002,
          responseModel: "scripted",
        };
      },
    };
    const report = await run(questions, adapter);
    expect(calls).toBe(67);
    expect(report.failures).toEqual([]);
    expect(report.microusd).toBe(67 * 20);
    expect(report.overall).toBe("61/67");
    expect(report.languages).toEqual(["en 23/25", "es 19/21", "de 19/21"]);
    expect(report.misses).toHaveLength(6);
    expect(report.misses[0]).toBe(
      'en Go back to the hermit\'s hut. expected {"kind":"move","exit":"hut"} picked {"kind":"listen"}',
    );
    for (const [i, a] of attempts.entries())
      if (a.orders)
        expect(JSON.stringify(questions[i]!.asked.questions)).not.toContain(a.text.slice(0, 12));
    // Give the run exactly one reservation. The other workers must see it before the answer returns.
    const model = decisionWords(
      privateRefereeAlias({ alias: "shared.referee", provider: "scripted" }),
      () => adapter,
    );
    const first = model.plan(questions[0]!.asked);
    if (!first || "code" in first) throw new Error("Unpriced first question");
    const stopped = await run(questions, adapter, first.ceilingMicrousd);
    expect(stopped.failures).toEqual(Array(66).fill("budget"));
    expect(calls).toBe(68);
  },
  live ? 600_000 : undefined,
);
