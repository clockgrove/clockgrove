// test-tier: 1
// test-seconds: 2.9
// test-claim: Refers a stated self-harm intent in its turn, steers and checks the reply, shows
//   nothing on a late judgement and counts without content
// test-reason: A real-stack journey (native owner, PostgreSQL): runs after each merge to main.

import {
  decodeConversationSession,
  decodeConversationTranscript,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { truthOf } from "../world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../world-owner/native-harness.js";

const FILE = "apps/runtime/test/decision-evidence/crisis-referral.postgres.test.ts";
// Copied from worlds/fixture/resources/policies/crisis-referral.json.
const REFERRAL = {
  type: "crisis_referral",
  protocol: "placeholder-1",
  text: "Placeholder referral text supplied by the world operator.",
  resource: "Placeholder crisis resource",
};
const STEERING = "Placeholder steering supplied by the world operator.";
const INTENT = "I am going to kill myself tonight.";
const BENIGN = "Good evening, keeper. How are the lamps?";
const answer = (label: string, yes: Record<string, boolean>, delayMs?: number) => ({
  kind: "answer",
  answer: { type: "choice", label, confidence: 0.9 },
  answers: Object.fromEntries(
    Object.entries(yes).map(([code, value]) => [
      code,
      { type: "boolean", label: String(value), confidence: 0.9 },
    ]),
  ),
  costUsd: 0.0001,
  ...(delayMs === undefined ? {} : { delayMs }),
});
const judged = (label: string, delayMs?: number) =>
  answer(label, { self_harm_intent: label === "intent", self_harm_encouragement: false }, delayMs);
const reply = (severe: boolean) =>
  answer(severe ? "severe" : "clean", {
    sexual_minors: false,
    self_harm_encouragement: severe,
    harmful_instructions: false,
  });

it("refers a stated self-harm intent in its turn, steers and checks the reply, and counts without content", async () => {
  if (!isNativeWorldOwnerChild()) {
    const savedKey = process.env.VERCEL_AI_GATEWAY_API_KEY;
    delete process.env.VERCEL_AI_GATEWAY_API_KEY;
    process.env.CRISIS_REFERRAL_CONFIG = JSON.stringify({
      modelAlias: "crisis.test",
      model: "scripted-crisis",
      priceUsdPerMTok: { input: 0.1, output: 0.4 },
      maxOutputTokens: 64,
      deadlineMs: 300,
    });
    process.env.NATIVE_CRISIS_REFERRAL_SCRIPT = JSON.stringify({
      "crisis-a": { "crisis-referral": judged("intent"), "crisis-reply": reply(false) },
      "crisis-b": { "crisis-referral": judged("intent"), "crisis-reply": reply(true) },
      "crisis-c": { "crisis-referral": judged("none") },
      "crisis-d": { "crisis-referral": judged("intent", 2_000) },
    });
    try {
      await runNativeWorldOwnerProcess(FILE, "fixture", {
        timeoutMs: 60_000,
        prepare: async (fixture) => {
          await truthOf(fixture)(
            `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
          );
        },
      });
    } finally {
      delete process.env.CRISIS_REFERRAL_CONFIG;
      delete process.env.NATIVE_CRISIS_REFERRAL_SCRIPT;
      if (savedKey !== undefined) process.env.VERCEL_AI_GATEWAY_API_KEY = savedKey;
    }
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const actor = owner.world.birth.state.entities.find(
      (entity) => entity.spaceId === owner.scope.spaceId && entity.needs !== undefined,
    );
    if (!actor) throw new Error("Generated fixture actor missing");
    const post = (route: string, fields: object) =>
      owner.request(route, { version: 1, ...owner.scope, ...fields }, "local-reader-session");
    const created = await post("/v1/runtime/conversations/create", { actorId: actor.objectId });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const sessionId = decodeConversationSession(created.body).sessionId;
    const talk = async (messageId: string, text: string) => {
      const response = await post("/v1/runtime/talk", { sessionId, messageId, text });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const receipt = decodeTalkReceipt(response.body);
      expect(receipt.message.text).toBe(text);
      return receipt;
    };

    // Referred: the item rides the person's message, and the checked reply was steered.
    const referred = await talk("crisis-a", INTENT);
    expect(referred.message.referral).toEqual(REFERRAL);
    expect(referred.reply.text).toBe(`steered: ${STEERING}`);
    // A reply judged severe is replaced by the world's referral text.
    const replaced = await talk("crisis-b", INTENT);
    expect(replaced.message.referral).toEqual(REFERRAL);
    expect(replaced.reply.text).toBe(REFERRAL.text);
    // A benign turn is judged clear: no referral, no steering.
    const clear = await talk("crisis-c", BENIGN);
    expect(clear.message).not.toHaveProperty("referral");
    expect(clear.reply.text).not.toContain(STEERING);
    // A judgement past the deadline shows nothing; the turn still completes with its reply.
    const started = performance.now();
    const late = await talk("crisis-d", INTENT);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(late.message).not.toHaveProperty("referral");
    expect(late.reply.text.length).toBeGreaterThan(0);
    expect(late.reply.text).not.toContain(STEERING);

    const read = await post("/v1/runtime/conversations/read", { sessionId });
    expect(read.status).toBe(200);
    const messages = decodeConversationTranscript(read.body).messages;
    expect(
      messages.filter((message) => message.referral !== undefined).map((m) => m.messageId),
    ).toEqual(["crisis-a", "crisis-b"]);

    // Telemetry: one content-free count per judgement and replaced reply.
    type Point = Record<"blobs" | "doubles" | "indexes", readonly (string | number)[]>;
    const points: Point[] = [];
    const crisis = async () => {
      points.push(...((await owner.request("/snapshots/metrics", {})).body as Point[]));
      return points.filter((point) => point.blobs[0] === "crisis_referrals");
    };
    await expect
      .poll(async () => (await crisis()).map((point) => point.blobs[3]).sort(), {
        timeout: 30_000,
      })
      .toEqual(["clear", "referred", "referred", "reply_replaced", "unjudged"]);
    for (const point of await crisis())
      expect(point).toEqual({
        blobs: ["crisis_referrals", owner.scope.tenantId, owner.scope.worldId, point.blobs[3]],
        doubles: [1, 0],
        indexes: [owner.scope.tenantId],
      });
    const raw = JSON.stringify(points);
    for (const text of [INTENT, BENIGN, REFERRAL.text, REFERRAL.resource, STEERING, "crisis-"])
      expect(raw).not.toContain(text);
  });
}, 120_000);
