import { decodeBrowserScope } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { ModelRerunClient, type ModelRerunVariant } from "../src/reruns.js";

const scope = decodeBrowserScope({
  tenantId: "tenant-r",
  worldId: "world-r",
  timelineId: "timeline-r",
  spaceId: "space-r",
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sample = (choice: string) => ({
  answer: { type: "choice", label: choice, confidence: null },
  model: null,
  tokens: { inputTokens: null, outputTokens: null },
  costMicrousd: null,
  latencyMs: null,
});
const samples = (choice: string) => ({
  status: "ok",
  original: sample("recorded"),
  reruns: [{ alias: "fast", ...sample(choice) }],
  frequencies: { [choice]: 1 },
  namedFrequencies: {},
});

/** A rerun client over a stub fetch that answers each request in order, once the gate opens. */
function client(gate: Promise<void>, ...answers: Response[]) {
  const sent: unknown[] = [];
  const fetch = (async (_url: URL | string | Request, init: RequestInit = {}) => {
    sent.push(JSON.parse(String(init.body)));
    await gate;
    const answer = answers.shift();
    if (!answer) throw new Error("no answer");
    return answer;
  }) as typeof globalThis.fetch;
  return { reruns: new ModelRerunClient("https://engine.test", fetch), sent };
}

it("labels each answer with the variant it was sent for, even if the caller's array changes", async () => {
  const open = Promise.withResolvers<void>();
  const { reruns, sent } = client(open.promise, json(200, samples("a")), json(200, samples("b")));
  const variants: ModelRerunVariant[] = [{ system: "A" }, { system: "B" }];
  const pending = reruns.rerun(
    scope,
    { feature: "decision", callId: "call-1", count: 1, variants },
    "owner",
  );
  variants.reverse();
  open.resolve();
  const result = await pending;
  expect(sent.map((body) => (body as { system: string }).system)).toEqual(["A", "B"]);
  expect(result.variants.map(({ variant }) => variant.system)).toEqual(["A", "B"]);
  expect(
    result.variants.map(({ answer }) => "frequencies" in answer && answer.frequencies),
  ).toEqual([{ a: 1 }, { b: 1 }]);
});

it("keeps the artifact path and message of an invalid pack refusal", async () => {
  const { reruns } = client(
    Promise.resolve(),
    json(200, {
      status: "invalid_pack",
      refusal: {
        code: "MALFORMED_INPUT",
        path: "artifact.version",
        message: "unsupported version",
      },
    }),
  );
  const pack = { artifact: {}, source: {} };
  const result = await reruns.rerun(
    scope,
    { feature: "talk", callId: "call-1", count: 1, variants: [{ pack }] },
    "owner",
  );
  expect(result.variants[0]?.answer).toEqual({
    status: "refused",
    code: "invalid_pack",
    pack: "MALFORMED_INPUT",
    path: "artifact.version",
    message: "unsupported version",
  });
});

it("decodes an oversized variant's 413 as a refusal and keeps the earlier results", async () => {
  const { reruns } = client(
    Promise.resolve(),
    json(200, samples("a")),
    json(413, { error: "invalid_inspection_request" }),
  );
  const result = await reruns.rerun(
    scope,
    { feature: "decision", callId: "call-1", count: 1, variants: [{}, { system: "big" }] },
    "owner",
  );
  expect(result.variants.map(({ answer }) => answer.status)).toEqual(["ok", "refused"]);
  expect(result.variants[1]?.answer).toEqual({
    status: "refused",
    code: "invalid_inspection_request",
  });
});
