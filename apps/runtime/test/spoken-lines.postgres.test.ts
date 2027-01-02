// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: In a talk aloud, a character answers only for the claims in the lines that were
//   journaled. The reply, sources and verdicts commit together, a refused command stays refused
//   after recovery, and a save waiting on deletion, withdrawal, undo or death honors cancellation.
//   A stale key or unavailable rerun bucket preserves the paid reply.
import type {
  ClaimedTurnInput,
  ConversationParticipant,
  ConversationResponse,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, type ReplySource } from "@clockgrove/contracts";
import {
  deferTalkCall,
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
      const thread = {
        scope,
        actorId: decodeOpaqueId("actor", "ObjectId"),
        voiceMode: "cognitive" as const,
        threadId: guestThread("actor"),
      };
      const { sessionId } = await store.open(participant, thread);
      const running = async (
        messageId: string,
        text: string,
        onInput?: (input: ClaimedTurnInput) => void,
      ) => {
        const { fiber } = await store.acceptTurn(
          participant,
          {
            scope,
            sessionId,
            messageId,
            text,
            ...(["talk", "rotated"].includes(messageId) && { guestThread: thread }),
          },
          "owner",
        );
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

      const speaking = await running("talk", "Tell me all.");
      // Another writer initializes the private key after this turn claimed its prompt.
      const rotate = () =>
        artifacts.rotateDataKey(
          {
            ...participant,
            privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
          },
          { tenantId: scope.tenantId, worldId: scope.worldId, privacyClass: "private_cognition" },
        );
      expect(await rotate()).toBe(1);
      const done = (await store.answerTurn(
        participant,
        speaking,
        {
          ...aloud(REPLY),
          judged: [{ text: SENTENCES[0]!, verdict: "supported" }],
        },
        await store.turnInput(participant, speaking),
      ))!;
      expect(done.phase).toBe("completed");
      expect(done.receipt).toEqual(await store.turnReceipt(participant, done));
      expect(
        (
          await sql(`SELECT count(*) FROM clockgrove.artifact_references a
        JOIN clockgrove.conversation_messages m ON m.xmin=a.xmin
        WHERE m.session_id='${sessionId}' AND m.message_id='talk:reply'
          AND (a.artifact_id=m.content_artifact_id OR a.artifact_id=m.content_artifact_id||':sources'
            OR a.privacy_class='private_cognition' AND a.artifact_id LIKE '%verdicts%')`)
        ).trim(),
      ).toBe("3");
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
      expect((await store.turnReceipt(participant, ended)).command).toEqual({
        capability: "world.command",
        commandId: null,
        status: "refused",
        code: "capability_refused",
        summary: "World command refused: not hers to do",
      });
      expect(await heard()).toEqual(SENTENCES);

      const rotated = await running("rotated", "Once more?");
      expect(await rotate()).toBe(2);
      expect(
        (
          await store.answerTurn(
            participant,
            rotated,
            {
              text: "Once more.",
              judged: [{ text: "Once more.", verdict: "supported" }],
            },
            await store.turnInput(participant, rotated),
          )
        )?.phase,
      ).toBe("completed");
      expect(
        (
          await sql(
            "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id LIKE '%verdicts%' AND data_key_version=2",
          )
        ).trim(),
      ).toBe("1");

      const paid = await running("spill", "What happened?");
      await sql(`INSERT INTO clockgrove.model_calls
        (tenant_id,world_id,session_id,run_id,actor_id,call_id,trace_id)
        SELECT tenant_id,world_id,session_id,run_id,actor_id,'spill',repeat('a',32)
        FROM clockgrove.agent_runs WHERE run_id='${paid.runId}'`);
      deferTalkCall(participant, paid.runId!, {
        sessionId,
        callId: "spill",
        record: { feature: "talk", requestSha256: "a".repeat(64), attempts: [], costMicrousd: 17 },
        usage: { costMicrousd: 17, inputTokens: 8, outputTokens: 2, calls: 1 },
        source: {
          ...scope,
          partitionId: decodeOpaqueId("partition-a", "PartitionId"),
          artifactId: decodeOpaqueId("rerun-spill", "ArtifactId"),
          privacyClass: "conversation",
          retentionClass: "durable",
          mediaType: "application/json",
          bytes: new Uint8Array(129 * 1024),
        },
        saveSource: async () => {
          throw new Error("unexpected interruption");
        },
      });
      const saved = await store.answerTurn(
        participant,
        paid,
        { text: "It rained." },
        await store.turnInput(participant, paid),
      );
      expect(saved?.receipt?.reply.text).toBe("It rained.");
      expect(
        (
          await sql(`SELECT cost_microusd FROM clockgrove.run_steps
        JOIN clockgrove.model_calls USING (tenant_id,run_id)
        WHERE call_id='spill' AND kind='model_attempt' AND evidence->>'costMicrousd'='17'`)
        ).trim(),
      ).toBe("17");

      // Hold each invalidator's first lock until the actual save is waiting.
      // The invalidator must still be able to end the turn without a lock cycle.
      const writer = connect(fixture.environment, undefined, fixture.environment.PGUSER);
      try {
        await writer.query(
          "INSERT INTO clockgrove.undo_lines(tenant_id,world_id,timeline_id) VALUES ('tenant-a','world-a','timeline-a') ON CONFLICT DO NOTHING",
        );
        for (const [id, lock] of [
          [
            "forget",
            "SELECT pg_advisory_xact_lock(hashtextextended('brought-media/tenant-a/world-a',1930))",
          ],
          [
            "undo",
            "SELECT pg_advisory_xact_lock(hashtextextended('undo/tenant-a/timeline-a',2172))",
          ],
          [
            "withdraw",
            "SELECT FROM clockgrove.timeline_partitions WHERE world_id='world-a' FOR UPDATE",
          ],
          ["death", "SELECT FROM clockgrove.partition_states WHERE world_id='world-a' FOR UPDATE"],
        ] as const) {
          const active = await running(id, "Still here?");
          const input = await store.turnInput(participant, active);
          const { pid } = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as {
            pid: number;
          };
          await writer.query("BEGIN");
          await writer.query(lock);
          const save = store.answerTurn(participant, active, { text: "Too late." }, input);
          const waiting = async () =>
            (
              await writer.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked", [
                pid,
              ])
            ).rows[0];
          await Promise.race([
            expect.poll(waiting).toEqual({ blocked: true }),
            save.then(() => {
              throw new Error(`Save bypassed ${id} fence`);
            }),
          ]);
          if (id === "withdraw") {
            // The visitor.withdrawn trigger takes this lock while holding the head.
            expect(
              (
                await writer.query(
                  "SELECT pg_try_advisory_xact_lock(hashtextextended('brought-media/tenant-a/world-a',1930)) AS acquired",
                )
              ).rows[0],
            ).toEqual({ acquired: true });
          }
          await writer.query(
            `UPDATE clockgrove.conversation_turn_fibers SET phase='cancelled',lease_holder=NULL
            WHERE session_id=$1 AND message_id=$2`,
            [sessionId, id],
          );
          await writer.query("COMMIT");
          expect(await save).toBeUndefined();
        }
        expect(
          (
            await sql(
              "SELECT count(*) FROM clockgrove.conversation_messages WHERE message_id IN ('forget:reply','withdraw:reply','undo:reply','death:reply')",
            )
          ).trim(),
        ).toBe("0");
      } finally {
        await writer.close();
      }
    } finally {
      await client.close();
    }
  });
}, 120_000);
