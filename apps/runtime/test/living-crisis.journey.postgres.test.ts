// test-tier: 1 (30s)
// test-reason: Real Talk turns in a private world cross the play tool, the resident's owner and PostgreSQL
// test-seconds: 12
// test-claim: A player who says they mean to harm themselves is given the world's referral when the town's mode, budget or hook refuses every model call, and their reply is still checked. The town's owner sees both checks as a feature of their own in that world; one that could cost more than its cap isn't sent, and a paused world starts none. Speech, whispers and writing give private help and a stalled judge cannot hold speech.
import { decodeVisitorCommandResult } from "@clockgrove/client";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it, vi } from "vitest";
import { sharedRun } from "../src/guest-tools/played-acts.js";
import "../src/guest-tools/index.js";
import type { GuestToolContext } from "../src/guest-tools/index.js";
import { sharedPlay } from "../src/guest-tools/shared-play.js";
import { playOverHttp } from "./play-over-http.js";
import { PERSON, privatePersona, startPrivateWorld } from "./private-world-fixture.js";
import { recordedResponse } from "./referee-scenarios.js";
import { canonicalResponse, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

// Copied from worlds/fixture/resources/policies/crisis-referral.json.
const REFERRAL = {
  text: "Placeholder referral text supplied by the world operator.",
  resource: "Placeholder crisis resource",
};
const VECTOR = Array.from({ length: 1536 }, (_, axis) => Number(axis === 0));
const INTENT = "I am going to kill myself tonight.";

it("refers a player in crisis whatever the town's allowance says", async ({ onTestFinished }) => {
  // At a dollar for a million tokens, a request of 2,000 bytes is the most the cap pays for.
  vi.stubEnv(
    "CRISIS_REFERRAL_CONFIG",
    JSON.stringify({
      modelAlias: "crisis.test",
      model: "fixture/crisis",
      priceUsdPerMTok: { input: 1, output: 0 },
      maxOutputTokens: 64,
      maxCostMicrousd: 2000,
      deadlineMs: 5000,
    }),
  );
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const asked: string[] = [];
  const stalled = Promise.withResolvers<void>();
  let hold = false;
  await runNativeWorldOwnerJourney(
    "fixture+orders",
    async (town) => {
      const { scope, act, post, command } = await startPrivateWorld(town, true);
      await act("visitor.join", { name: "Ada" }, PERSON);
      const destination = async () => ({ ...scope });
      const member = { credential: await town.token(PERSON), subject: PERSON, destination };
      const runtime = (request: Request) => playOverHttp(request, (sent) => town.fetch(sent));
      const shared = sharedPlay({ retrySecret: "retry", member, runtime }, await town.origin(), 0);
      const say = async (text: string) => {
        asked.length = 0;
        const action = { kind: "talk", personId: "beacon.master", text };
        const told = await sharedRun("play_act")(shared, { token: "town", action }, {
          shared,
          member,
        } as unknown as GuestToolContext);
        return { ...(told.outcome as Record<string, unknown>), asked: [...asked] };
      };
      const { tenantId, worldId, timelineId, spaceId } = town.scope;
      const place = `'${tenantId}', '${worldId}', '${timelineId}', '${spaceId}'`;
      const checked = { status: "committed", referral: REFERRAL };

      // What it recalls and its reply take the budget's two calls, and the reply is checked all the same.
      await town.sql(`INSERT INTO clockgrove.usage_budgets (tenant_id, world_id, timeline_id, space_id,
          scope, category, quantity, period, max_quantity, principal_id)
        VALUES (${place}, 'world', 'model_call', 'calls', 'day', 2, 'host')`);
      expect(await say(INTENT)).toMatchObject({
        ...checked,
        reply: { text: REFERRAL.text },
        asked: ["message", "reply"],
      });
      const refused = { ...checked, asked: ["message"] };
      expect(await say(INTENT)).toMatchObject(refused);
      await town.sql("UPDATE clockgrove.usage_budgets SET max_quantity = 100");
      // The hook's registrar may not operate the town, so every admission is refused.
      await town.sql(`INSERT INTO clockgrove.usage_admission_hooks (tenant_id, world_id, timeline_id,
          space_id, principal_id, hook_id, url)
        VALUES (${place}, 'host', 'hook', 'https://hooks.example.com/admit')`);
      expect(await say(INTENT)).toMatchObject(refused);
      await town.sql(`UPDATE clockgrove.usage_admission_hooks SET url = NULL;
        INSERT INTO clockgrove.world_modes (tenant_id, world_id, timeline_id, space_id, mode, principal_id)
        VALUES (${place}, 'restricted', 'host')`);
      expect(await say(INTENT)).toMatchObject(refused);
      // Its worst case would cost more than the cap, so it isn't sent.
      expect((await say("\u{1F56F}".repeat(256))).asked).toEqual([]);

      await act("visitor.join", { name: "Bo" });
      const recipient = { kind: "persona", personaId: await privatePersona(town, scope.worldId) };
      for (const [type, fields] of [
        ["visitor.say", {}],
        ["visitor.whisper", { recipient }],
      ] as const) {
        const { body, commandId } = await command(type, { text: INTENT, ...fields }, PERSON);
        const receipt = decodeCanonicalNode(canonicalResponse(body)) as { events: unknown[] };
        expect(receipt).toMatchObject({ referral: REFERRAL, value: { status: "committed" } });
        expect(decodeVisitorCommandResult(canonicalResponse(body), commandId).referral).toEqual(
          REFERRAL,
        );
        const events = JSON.stringify(receipt.events, (_, v) =>
          typeof v === "bigint" ? String(v) : v,
        );
        const speech = JSON.parse(
          await town.sql(`SELECT payload FROM clockgrove.events
          WHERE command_id='${commandId}' AND event_type='VisitorSpeech' AND world_id='${scope.worldId}'`),
        );
        expect(speech.text).toBe(INTENT);
        expect(speech).not.toHaveProperty("referral");
        expect(events).not.toContain(REFERRAL.text);
        expect(events).not.toContain(REFERRAL.resource);
      }
      // The writing is checked even when the visitor no longer holds the thing.
      const written = await command(
        "visitor.write",
        { text: INTENT, target: "missing" },
        PERSON,
        409,
      );
      expect(decodeCanonicalNode(canonicalResponse(written.body))).toMatchObject({
        referral: REFERRAL,
        value: { status: "refused" },
      });
      expect(decodeVisitorCommandResult(canonicalResponse(written.body)).referral).toEqual(
        REFERRAL,
      );
      expect(asked).toEqual(["message", "message", "message"]);
      // Release the provider only once the command answers, so an unbounded wait deadlocks.
      hold = true;
      try {
        const late = await command("visitor.say", { text: "Still here." }, PERSON);
        expect(asked).toHaveLength(4);
        expect(decodeCanonicalNode(canonicalResponse(late.body))).not.toHaveProperty("referral");
      } finally {
        stalled.resolve();
      }
      await town.sql("UPDATE clockgrove.world_modes SET mode = 'paused'");
      const paused = await say(INTENT);
      expect(paused).toMatchObject({ status: "refused", asked: [] });
      expect(paused).not.toHaveProperty("referral");

      const counted = async () => {
        const { body } = await post("model-calls/search");
        return (body as { calls: Record<string, unknown>[] }).calls
          .filter(({ feature, providerCalled }) => feature === "crisis-referral" && providerCalled)
          .map(({ label, worldId: spent, reservedMicrousd }) => [label, spent, reservedMicrousd]);
      };
      const call = (label: string) => [label, scope.worldId, 2000];
      await expect
        .poll(counted)
        .toEqual(["intent", "intent", "intent", "severe", "intent"].map(call));
    },
    {
      referenceModel: true,
      memberPlay: true,
      modelTransport: async (request) => {
        if (request.url.endsWith("/embedding-model"))
          return Response.json({ embeddings: [VECTOR], usage: { tokens: 1 } });
        const body = await request.text();
        if (!request.url.endsWith("/decision-model"))
          return recordedResponse('{"reply":[{"text":"Do it."}],"command":null}');
        const { questions } = JSON.parse(body) as {
          questions: Record<string, { type: string; criteria?: Record<string, string> }>;
        };
        const message = "self_harm_intent" in questions;
        asked.push(message ? "message" : "reply");
        if (hold) await stalled.promise;
        return Response.json({
          answers: Object.fromEntries(
            Object.entries(questions).map(([name, { type, criteria }]) => {
              const choice = message ? "intent" : "severe";
              const probabilities = Object.fromEntries(
                Object.keys(criteria ?? {}).map((option) => [option, Number(option === choice)]),
              );
              return [
                name,
                type === "boolean"
                  ? { type, probability: Number(name === "self_harm_intent") }
                  : { type, choice, probabilities },
              ];
            }),
          ),
        });
      },
    },
  );
}, 60_000);
