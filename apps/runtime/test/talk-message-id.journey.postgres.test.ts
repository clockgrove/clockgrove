// test-tier: 1
// test-seconds: 9
// test-claim: Talk admits exactly the IDs whose replies fit transcript and run reads.
// test-reason: Exercises HTTP admission, the native owner and durable PostgreSQL writes together.

import {
  decodeConversationSession,
  decodeConversationTranscript,
  decodeRunWalk,
  decodeTalkReceipt,
  decodeTurnStatus,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/talk-message-id.journey.postgres.test.ts";

it.skipIf(isNativeWorldOwnerChild())(
  "owns provider, PostgreSQL and workerd",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(`UPDATE clockgrove.world_memberships
        SET grants = grants || ARRAY['runtime:world-observe','runtime:world-inspect'],
            privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'`);
      },
    });
  },
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "refuses the first overflowing Talk before storage and reads the last fitting reply",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(
          `/v1/runtime/${path}`,
          { version: 1, ...owner.scope, ...fields },
          "local-reader-session",
        );
      const { sessionId } = decodeConversationSession(
        (await post("conversations/create", { actorId: "fixture.keeper" })).body,
      );
      const talk = (messageId: string) => post("talk", { sessionId, messageId, text: "Hello." });
      const inspect = (messageId: string) => post("runs/inspect", { sessionId, messageId });
      const input = "é".repeat(509);
      const reply = `${input}:reply`;
      expect((await talk(`${input}x`)).status).toBe(400);
      expect(
        (
          await owner.sql(`SELECT
      (SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE session_id = '${sessionId}') +
      (SELECT count(*) FROM clockgrove.agent_runs WHERE session_id = '${sessionId}') +
      (SELECT count(*) FROM clockgrove.conversation_messages WHERE session_id = '${sessionId}') +
      (SELECT count(*) FROM clockgrove.conversation_turns WHERE session_id = '${sessionId}')`)
        ).trim(),
      ).toBe("0");

      const answer = await talk(input);
      expect(answer.status).toBe(200);
      const receipt = decodeTalkReceipt(answer.body);
      expect([receipt.message.messageId, receipt.reply.messageId]).toEqual([input, reply]);
      const status = await post("turns/status", { sessionId, messageId: input });
      expect(decodeTurnStatus(status.body)).toMatchObject({ sessionId, messageId: input });
      const transcript = decodeConversationTranscript(
        (await post("conversations/read", { sessionId })).body,
      );
      expect(transcript.messages.map((m) => [m.role, m.messageId])).toEqual([
        ["caretaker", input],
        ["actor", reply],
      ]);
      const walk = decodeRunWalk((await inspect(reply)).body);
      expect(walk.runs.map((run) => run.inputMessageId)).toEqual([input]);
      expect((await inspect(`${input}x:reply`)).status).toBe(400);
    });
  },
);
