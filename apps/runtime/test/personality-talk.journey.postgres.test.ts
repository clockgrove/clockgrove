import { encodeProvisioningSource } from "@clockgrove/application";
import {
  type ContextInspection,
  decodeConversationSession,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { rewriteFixture } from "../local/showcase.js";
import { advanceCommand, packArtifact } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/personality-talk.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "owns personality Talk's PostgreSQL and workerd",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference+personality", {
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(`UPDATE clockgrove.world_memberships
          SET grants = grants || ARRAY['runtime:world-observe', 'runtime:world-inspect'],
          privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`);
      },
    });
  },
  240_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "cites authored styles in cognitive Talk and deterministically changes scripted speech",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, "local-reader-session");
      let sessionId = "";
      const answers: string[] = [];
      for (const [actorId, style] of [
        ["fixture.keeper", "warm"],
        ["fixture.companion", "terse"],
      ]) {
        for (let repeat = 0; repeat < 2; repeat++) {
          const session = decodeConversationSession(
            (await post("/v1/runtime/conversations/create", { actorId })).body,
          );
          if (actorId === "fixture.keeper") sessionId = session.sessionId;
          const reply = await post("/v1/runtime/talk", {
            sessionId: session.sessionId,
            messageId: "hello",
            text: "Hello",
          });
          expect(reply.status).toBe(200);
          answers.push(decodeTalkReceipt(reply.body).reply.text);
          const inspection = await post("/v1/runtime/context/inspect", {
            sessionId: session.sessionId,
            turn: 1,
          });
          expect(inspection.status).toBe(200);
          const { manifest, reassembledHash } = inspection.body as ContextInspection;
          expect(manifest.entries.find((entry) => entry.source === "personality")).toMatchObject({
            sourceId: actorId,
            version: 1,
            label: `personality/communication-style:${style}`,
            decision: "included",
          });
          expect(reassembledHash).toBe(manifest.manifestHash);
        }
      }
      expect(answers).toEqual([
        "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
        "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
        "[terse] Scripted fixture reply: you have said 1 thing to me in this conversation.",
        "[terse] Scripted fixture reply: you have said 1 thing to me in this conversation.",
      ]);

      await owner.sql("UPDATE clockgrove.world_memberships SET roles = ARRAY['owner']");
      const mealTime = 8_700_000_000n;
      expect(
        (
          await owner.submit(
            advanceCommand(owner.world, "before-meal", mealTime, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          )
        ).status,
      ).toBe(200);
      const revision = BigInt(
        await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
      );
      expect(
        (
          await owner.submit({
            ...advanceCommand(owner.world, "meal", mealTime, revision),
            type: "resource.consume",
            payload: {
              schemaVersion: 1,
              objectId: "fixture.snack-dish",
              consumerId: "fixture.keeper",
              kind: "food",
              quantity: 1,
            },
          })
        ).status,
      ).toBe(200);
      await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
      expect(
        (
          await post("/v1/runtime/talk", {
            sessionId,
            messageId: "again",
            text: "fixture:breaker fallback snack dish",
          })
        ).status,
      ).toBe(200);
      const callId = await owner.sql("SELECT call_id FROM clockgrove.model_calls");
      const rerun = async (actors: readonly object[]) => {
        const source = rewriteFixture(
          { ...owner.world.source, dependencyArtifacts: [] },
          {
            base: "fixture/reference+personality",
            rewrites: {
              "policies/disclosure.json": (policy) => ({
                ...(policy as object),
                actors,
              }),
            },
          },
        );
        const { artifact } = await packArtifact(source);
        const { body } = await post("/v1/runtime/model-calls/rerun", {
          feature: "talk",
          count: 1,
          callId,
          alias: "keeper.conversation",
          pack: { artifact, source: encodeProvisioningSource(source) },
        });
        return body;
      };
      expect(
        (await post("/v1/runtime/model-calls/rerun-budget", { limitMicrousd: 10_000_000 })).status,
      ).toBe(200);
      const body = await rerun([{ actorId: "fixture.keeper", retrievalScopes: [], withhold: [] }]);
      expect(body).toMatchObject({
        status: "ok",
        requestDiff: {
          system: {
            before: expect.stringContaining("Use the admitted memory"),
            after: expect.not.stringContaining("Use the admitted memory"),
          },
          messages: {
            before: [{ text: expect.stringContaining('"withheld":1') }],
            after: [{ text: expect.stringContaining('"withheld":0') }],
          },
        },
      });
      const { before, after } = (
        body as { requestDiff: { messages: { before: unknown; after: unknown } } }
      ).requestDiff.messages;
      expect(JSON.stringify(before)).toContain("Hello");
      expect(JSON.stringify(after)).not.toContain("Hello");
      expect(JSON.stringify(after)).not.toContain("fixture.snack-dish");
      expect(await rerun([])).toMatchObject({
        status: "ok",
        requestDiff: {
          messages: {
            after: [
              {
                text: expect.stringContaining(
                  "belief fixture.snack-dish relieves-hunger fixture.keeper",
                ),
              },
            ],
          },
        },
      });
    });
  },
);
