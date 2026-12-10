import {
  type ContextInspection,
  decodeConversationSession,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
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
      const answers: string[] = [];
      for (const [actorId, style] of [
        ["fixture.keeper", "warm"],
        ["fixture.companion", "terse"],
      ]) {
        for (let repeat = 0; repeat < 2; repeat++) {
          const session = decodeConversationSession(
            (await post("/v1/runtime/conversations/create", { actorId })).body,
          );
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
    });
  },
);
