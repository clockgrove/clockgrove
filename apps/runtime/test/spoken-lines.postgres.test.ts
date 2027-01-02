// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: In a talk aloud, a character answers only for the claims in the lines that were
//   journaled, and a refused command stays refused when its owner is lost before the reply commits
import type {
  ClaimedTurnInput,
  ConversationParticipant,
  ConversationResponse,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, type ReplySource } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { TurnFibers } from "../src/actor-agent.js";
import { aloud, guestThread } from "../src/guest-talk.js";
import { connect, type DatabaseFixture } from "./world-fixture.js";

const scope = decodeBrowserScope({
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "space-a",
});
const participant: ConversationParticipant = {
  tenantId: scope.tenantId,
  principalId: decodeOpaqueId("principal-a", "PrincipalId"),
  personaId: decodeOpaqueId("persona-a", "WorldPersonaId"),
  privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
};
const claim = (text: string): ReplySource => ({
  claim: text,
  words: "I saw it",
  how: { way: "saw" },
  record: { kind: "episode", id: text, revision: 1 },
});
/** Three sentences from one record, so its source is said once, at the end: the last is on line two. */
const SENTENCES = [
  "The well is low.",
  `The ${"long ".repeat(98)}rope is wet.`,
  "The gate is open.",
];
const first = (count: number) => ({
  text: `${SENTENCES.slice(0, count).join(" ")} I saw it.`,
  sources: SENTENCES.slice(0, count).map(claim),
});
const REPLY: ConversationResponse = { ...first(3), cut: { sentences: 3, first } };

it("answers for the claims that were journaled, and keeps a refused command refused", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const sql = (query: string) => psqlQuery(fixture.tools, fixture.environment, query);
    const client = connect(fixture.environment);
    try {
      const keyring = await WebCryptoKeyring.fromJson(
        JSON.stringify({
          version: 1,
          current: "fixture",
          keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
        }),
      );
      const artifacts = new PostgreSqlArtifactStore(client, { keyring });
      const store = new PostgreSqlConversationStore(client, artifacts, () => "s1");
      const { sessionId } = await store.open(participant, {
        scope,
        actorId: decodeOpaqueId("actor", "ObjectId"),
        voiceMode: "cognitive",
        threadId: guestThread("actor"),
      });
      const running = async (
        messageId: string,
        text: string,
        onInput?: (input: ClaimedTurnInput) => void,
      ) => {
        const { fiber } = await store.acceptTurn(participant, {
          scope,
          sessionId,
          messageId,
          text,
        });
        const claimed = (await store.claimTurn(participant, fiber!, "owner", 1, onInput))!;
        return claimed;
      };
      /** What the next turn finds she said, asked how she knows it; that turn is then cancelled. */
      let asked = 0;
      const heard = async () => {
        const messageId = `ask-${++asked}`;
        const inputs: ClaimedTurnInput[] = [];
        const fiber = await running(messageId, "How do you know?", (input) => inputs.push(input));
        const durable = await store.turnInput(participant, fiber);
        expect(inputs).toEqual([durable]);
        const { said } = durable;
        await store.cancelTurn(participant, { scope, sessionId, messageId });
        return said.map((source) => source.claim);
      };

      const told = (await store.answerTurn(
        participant,
        await running("talk", "Tell me all."),
        aloud(REPLY),
      ))!;
      const committing = (await store.advanceTurn(participant, told, "committing"))!;
      const done = (await store.commitTurn(participant, committing))!;
      await store.endTurn(participant, done, "completed");
      const journaled = (line: number) =>
        sql(`INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash,
              command_bytes, target_address, status, provenance, attribution, action_id, correlation_id, expected)
            VALUES ('tenant-a', 'talk:answer-${line}', repeat('0', 64), '', '{}', 'pending', 'attributed',
              '{"effectiveActorId":"actor","causalRootActionId":"answer-${line}"}', 'answer-${line}', 'talk', '{}');
            INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome,
              world_id, timeline_id, action_id, attribution, inputs)
              SELECT tenant_id, 'decision-${line}', command_id, 'allow', 'world-a', 'timeline-a',
                action_id, attribution, '{}' FROM clockgrove.command_receipts
              WHERE tenant_id = 'tenant-a' AND command_id = 'talk:answer-${line}';
            UPDATE clockgrove.command_receipts SET status = 'committed', committed_at = now(),
              authority_decision_id = 'decision-${line}'
              WHERE tenant_id = 'tenant-a' AND command_id = 'talk:answer-${line}'`);
      // The worker was interrupted before its first line, then before its second.
      expect(await heard()).toEqual([]);
      await journaled(0);
      // Damage the sealed sources for the next claim, then restore them for the same turn's retry.
      const flipSourceByte = () =>
        sql(`UPDATE clockgrove.artifact_references
              SET inline_content = set_byte(inline_content, 1, get_byte(inline_content, 1) # 1),
                  content_hash = 'sha256:' || encode(sha256(set_byte(inline_content, 1, get_byte(inline_content, 1) # 1)), 'hex')
              WHERE artifact_id LIKE '%:sources'`);
      const pending = await store.acceptTurn(participant, {
        scope,
        sessionId,
        messageId: `ask-${asked + 1}`,
        text: "How do you know?",
      });
      const owner = new TurnFibers({
        holder: "reader",
        actorId: "actor",
        stores: async (operation) => operation(store),
        respond: async () => {
          throw new Error("unexpected dispatch");
        },
        capabilityRevision: () => 1,
        checkpointed: async () => {},
        durable: async (_fiber, _participant, run) => run(),
      });
      await flipSourceByte();
      await expect(owner.activate(participant, pending.fiber!)).rejects.toThrow(
        "stored artifact failed verification: decrypt",
      );
      expect(
        (
          await sql(`SELECT r.status || '/' || coalesce(r.outcome_code, '-') || '/' ||
          count(*) FILTER (WHERE s.status = 'running')
        FROM clockgrove.agent_runs r LEFT JOIN clockgrove.run_steps s USING (tenant_id, run_id)
        WHERE r.input_message_id = '${pending.fiber!.messageId}'
        GROUP BY r.run_id, r.status, r.outcome_code`)
        ).trim(),
      ).toBe("abandoned/attempt_failed/0");
      await flipSourceByte();
      expect(await heard()).toEqual(SENTENCES.slice(0, 1));
      await journaled(1);
      expect(await heard()).toEqual(SENTENCES);

      // Her command is refused, and the owner is lost before the reply commits.
      const acting = (await store.answerTurn(participant, await running("act", "Do it."), {
        ...aloud({ text: "Gladly. The gate is shut.", sources: [claim("The gate is shut.")] }),
        command: { capability: "world.command", input: {} },
      }))!;
      await store.recordCommand(participant, acting, async () => ({
        capability: "world.command",
        commandId: null,
        status: "refused",
        code: "capability_refused",
        summary: "World command refused: not hers to do",
      }));
      const { fiber } = await store.acceptTurn(participant, {
        scope,
        sessionId,
        messageId: "act",
        text: "Do it.",
      });
      const recovered = (await store.claimTurn(participant, fiber!, "next owner", 1))!;
      expect(recovered).toMatchObject({ phase: "committing", attempt: 2 });
      const ended = (await store.commitTurn(participant, recovered))!;
      await store.endTurn(participant, ended, "completed");
      expect((await store.turnReceipt(participant, ended)).command).toEqual({
        capability: "world.command",
        commandId: null,
        status: "refused",
        code: "capability_refused",
        summary: "World command refused: not hers to do",
      });
      expect(await heard()).toEqual(SENTENCES);
    } finally {
      await client.close();
    }
  });
}, 120_000);
