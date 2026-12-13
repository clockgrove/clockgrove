import {
  decodeConversationSession,
  decodeConversationTranscript,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/turn-fibers.journey.postgres.test.ts";
const MEMBER = "local-reader-session";
const KEEPER = "fixture.keeper";
// The streaming fault label is retained; text now starts only after governed commit.
const BOUNDARIES = [
  "accepted",
  "context_pending",
  "context_ready",
  "model_running:streaming",
  "proposal_validating",
  "committing",
  "finalizing",
];

it.skipIf(isNativeWorldOwnerChild())(
  "owns provider, PostgreSQL and workerd",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
              SET grants = array_append(grants, 'runtime:world-observe'),
                  privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
        );
      },
    });
  },
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "recovers turns crashed at every phase boundary without duplicating a message, run commit or turn",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, MEMBER);
      const agent = async (fields: object) => {
        const response = await post("/actor-agent", {
          scope: owner.scope,
          actorId: KEEPER,
          ...fields,
        });
        if (response.status !== 200) throw new Error(JSON.stringify(response.body));
        return response.body;
      };
      const open = async () =>
        decodeConversationSession(
          (await post("/v1/runtime/conversations/create", { actorId: KEEPER })).body,
        ).sessionId;
      const talk = (sessionId: string, messageId: string) =>
        post("/v1/runtime/talk", { sessionId, messageId, text: `hello ${messageId}` });
      const status = async (sessionId: string, messageId: string) =>
        (await post("/v1/runtime/turns/status", { sessionId, messageId })).body;
      const rows = (query: string) => owner.sql(query);
      const check = async (query: string, expected: string) =>
        expect(await rows(query)).toBe(expected);

      // A crash at each boundary interrupts the request; the same message then resumes or retries.
      const crashed = await open();
      for (const [index, phase] of BOUNDARIES.entries()) {
        const streaming = phase === "model_running:streaming";
        await agent({ op: "fault", phase: streaming ? `break:${phase}` : phase });
        const messageId = `m${index + 1}`;
        if (streaming) {
          // The browser saw a streamed token, then the stream broke: tokens are not the turn.
          const streamed = await fetch(new URL("/v1/runtime/talk", await owner.origin()), {
            method: "POST",
            headers: {
              accept: "application/x-ndjson",
              authorization: `Bearer ${await owner.token(MEMBER)}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              version: 1,
              ...owner.scope,
              sessionId: crashed,
              messageId,
              text: `hello ${messageId}`,
            }),
          });
          // Read the token, release the held fault so the owner aborts, then read to the break.
          const reader = streamed.body!.pipeThrough(new TextDecoderStream()).getReader();
          let text = (await reader.read()).value ?? "";
          await check(
            `SELECT d.status || '/' || d.reserved_units || '/' || s.sink
              FROM clockgrove.deliveries d JOIN clockgrove.delivery_sink_receipts s
                USING (tenant_id,world_id,timeline_id,actor_id,principal_id,dedupe_key)
              WHERE d.session_id='${crashed}' AND d.request->'reason'->>'id'='${messageId}'
                AND d.request->'reason'->>'kind'='response'`,
            "approved/1/fake",
          );
          // The owner aborts as it releases, which can fail the release call too.
          await agent({ op: "release" }).catch((error: Error) =>
            expect(error.message).toContain("injected turn fault at model_running:streaming"),
          );
          for (;;) {
            const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
            if (chunk.done) break;
            text += chunk.value;
          }
          expect(text.startsWith('{"type":"delta","text":"[warm] "}')).toBe(true);
          expect(text).not.toContain('"receipt"');
        } else
          expect(await talk(crashed, messageId)).toEqual({
            status: 503,
            body: { error: "turn_interrupted" },
          });
        let mutedReceipt: unknown;
        if (phase === "finalizing") {
          const committed = () =>
            rows(`SELECT jsonb_build_object(
              'messages',(SELECT jsonb_agg(to_jsonb(m) ORDER BY sequence) FROM clockgrove.conversation_messages m WHERE session_id='${crashed}'),
              'runs',(SELECT jsonb_agg(to_jsonb(r) ORDER BY run_id) FROM clockgrove.agent_runs r WHERE session_id='${crashed}'),
              'turns',(SELECT jsonb_agg(to_jsonb(t) ORDER BY turn) FROM clockgrove.conversation_turns t WHERE session_id='${crashed}')
            )::text`);
          const beforeMute = await committed();
          await rows(`INSERT INTO clockgrove.actor_mutes
            (tenant_id,world_id,timeline_id,actor_id,session_id,muted,principal_id,version,changed_at)
            VALUES ('${owner.scope.tenantId}','${owner.scope.worldId}','${owner.scope.timelineId}',
              '${KEEPER}','${crashed}',true,'principal-runtime',1,now())`);
          const replay = await talk(crashed, messageId);
          expect(replay.status, JSON.stringify(replay.body)).toBe(200);
          mutedReceipt = replay.body;
          expect(await talk(crashed, messageId)).toEqual(replay);
          expect(await talk(crashed, "muted-new-message")).toEqual({
            status: 409,
            body: { error: "conversation_muted" },
          });
          expect(await committed()).toBe(beforeMute);
          await check(
            `SELECT phase FROM clockgrove.conversation_turn_fibers
              WHERE session_id='${crashed}' AND message_id='${messageId}'`,
            "finalizing",
          );
          await rows(`DELETE FROM clockgrove.actor_mutes WHERE session_id='${crashed}'`);
        }
        const retried = await talk(crashed, messageId);
        if (mutedReceipt !== undefined) expect(retried.body).toEqual(mutedReceipt);
        expect(retried.status).toBe(200);
        const receipt = decodeTalkReceipt(retried.body);
        expect([receipt.message.sequence, receipt.reply.sequence, receipt.reply.text]).toEqual([
          2 * index + 1,
          2 * index + 2,
          `[warm] Scripted fixture reply: you have said ${index + 1} ${index === 0 ? "thing" : "things"} to me in this conversation.`,
        ]);
      }
      await agent({ op: "fault", phase: null });
      expect(
        await rows(
          `SELECT string_agg(message_id || '/' || role, ',' ORDER BY sequence)
             FROM clockgrove.conversation_messages WHERE session_id = '${crashed}'`,
        ),
      ).toBe(BOUNDARIES.map((_, i) => `m${i + 1}/caretaker,m${i + 1}:reply/actor`).join(","));
      // Abandoned attempts are recorded; a crash after the commit only finalizes.
      expect(
        await rows(
          `SELECT string_agg(f.message_id || '=' || f.phase || '/' || f.attempt || ':' ||
                    (SELECT string_agg(r.status || coalesce('/' || r.outcome_code, ''), '+'
                                       ORDER BY r.started_at)
                       FROM clockgrove.agent_runs r
                      WHERE r.session_id = f.session_id AND r.input_message_id = f.message_id),
                  ',' ORDER BY f.message_id)
             FROM clockgrove.conversation_turn_fibers f WHERE f.session_id = '${crashed}'`,
        ),
      ).toBe(
        [
          "m1=completed/1:completed",
          "m2=completed/2:abandoned/owner_lost+completed",
          "m3=completed/2:abandoned/owner_lost+completed",
          "m4=completed/2:completed",
          "m5=completed/2:abandoned/owner_lost+completed",
          "m6=completed/2:abandoned/owner_lost+completed",
          "m7=completed/2:completed",
        ].join(","),
      );

      // Duplicate activations of one message coalesce into one turn, one run and one inbox entry.
      const duplicated = await open();
      const [first, second] = await Promise.all([talk(duplicated, "d1"), talk(duplicated, "d1")]);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(second.body).toEqual(first.body);
      expect(await agent({ op: "perception", sessionId: duplicated, messageId: "d1" })).toEqual({
        admitted: false,
      });
      await check(
        `SELECT (SELECT count(*) FROM clockgrove.conversation_messages WHERE session_id = '${duplicated}')
                  || '/' || (SELECT count(*) FROM clockgrove.agent_runs WHERE session_id = '${duplicated}')
                  || '/' || (SELECT attempt FROM clockgrove.conversation_turn_fibers WHERE session_id = '${duplicated}')`,
        "2/1/1",
      );

      // A session's turns are ordered: while one runs, another message of it is refused busy, and
      // other sessions' turns run concurrently.
      const ordered = await open();
      await agent({ op: "fault", phase: "hold:context_ready" });
      const holding = talk(ordered, "o1");
      await expect.poll(() => status(ordered, "o1")).toMatchObject({ phase: "context_ready" });
      await agent({ op: "fault", phase: null });
      expect(await talk(ordered, "o2")).toEqual({
        status: 409,
        body: { error: "conversation_busy" },
      });
      const [left, right] = await Promise.all([talk(await open(), "c1"), talk(await open(), "c1")]);
      expect([left.status, right.status]).toEqual([200, 200]);
      await agent({ op: "release" });
      expect((await holding).status).toBe(200);
      // A message sent after a crashed turn waits for the owner to resume that turn, then follows it.
      await agent({ op: "fault", phase: "model_running:streaming" });
      expect((await talk(ordered, "o3")).status).toBe(503);
      await agent({ op: "fault", phase: null });
      const following = await talk(ordered, "o4");
      expect(following.status).toBe(200);
      await check(
        `SELECT string_agg(message_id || '@' || sequence, ',' ORDER BY sequence)
             FROM clockgrove.conversation_messages WHERE session_id = '${ordered}'`,
        "o1@1,o1:reply@2,o3@3,o3:reply@4,o4@5,o4:reply@6",
      );
      expect(await status(ordered, "o3")).toMatchObject({ phase: "completed", attempt: 2 });

      // A turn whose resumptions fail the same way ends failed, and the next message is accepted.
      await agent({ op: "fault", phase: "poison:context_ready" });
      expect((await talk(ordered, "poison1")).status).toBe(503);
      expect((await talk(ordered, "after-poison")).status).toBe(200);
      await agent({ op: "fault", phase: null });
      expect(await status(ordered, "poison1")).toMatchObject({
        phase: "failed",
        attempt: 4,
        outcomeCode: "turn_resume_failed",
      });

      // Cancel stops a running turn before it commits; a committed turn's status does not change.
      const cancelled = await open();
      await agent({ op: "fault", phase: "hold:proposal_validating" });
      const held = talk(cancelled, "x1");
      await expect
        .poll(() => status(cancelled, "x1"))
        .toMatchObject({ phase: "proposal_validating" });
      expect(
        await post("/v1/runtime/turns/cancel", { sessionId: cancelled, messageId: "x1" }),
      ).toEqual({
        status: 200,
        body: {
          sessionId: cancelled,
          messageId: "x1",
          phase: "cancelled",
          attempt: 1,
          outcomeCode: "cancel_requested",
        },
      });
      await agent({ op: "fault", phase: null });
      await agent({ op: "release" });
      expect(await held).toEqual({ status: 409, body: { error: "turn_cancelled" } });
      expect(await talk(cancelled, "x1")).toEqual({
        status: 409,
        body: { error: "turn_cancelled" },
      });
      expect(
        (await post("/v1/runtime/turns/cancel", { sessionId: ordered, messageId: "o1" })).body,
      ).toMatchObject({ phase: "completed" });
      expect(
        await post("/v1/runtime/turns/status", { sessionId: cancelled, messageId: "nope" }),
      ).toEqual({ status: 404, body: { error: "turn_not_found" } });
      await check(
        `SELECT string_agg(status || '/' || outcome_code, ',') FROM clockgrove.agent_runs
            WHERE session_id = '${cancelled}'`,
        "cancelled/cancel_requested",
      );

      // An owner that lost its local storage (and so the SDK's fiber rows) resumes from PostgreSQL.
      const lost = await open();
      await agent({ op: "fault", phase: "context_ready" });
      expect((await talk(lost, "l1")).status).toBe(503);
      await owner.replace(true);
      await expect.poll(() => status(lost, "l1")).toMatchObject({ phase: "completed", attempt: 2 });

      // The capability revision hook only moves forward; the next claim records it.
      expect(await agent({ op: "capabilities", revision: 3 })).toMatchObject({
        capabilityRevision: 3,
      });
      expect(await agent({ op: "capabilities", revision: 2 })).toMatchObject({
        capabilityRevision: 3,
      });
      const revised = await open();
      expect((await talk(revised, "r1")).status).toBe(200);
      await check(
        `SELECT capability_revision FROM clockgrove.conversation_turn_fibers WHERE session_id = '${revised}'`,
        "3",
      );
      expect(await agent({ op: "inspect" })).toMatchObject({
        recovery: { schemaVersion: 1, capabilityRevision: 3 },
        running: 0,
      });

      // ActorProcess: a stable process ID across bounded segments, checkpoints and lease epochs.
      const advance = () =>
        agent({
          op: "process",
          processId: "tally-1",
          target: 10,
          steps: 4,
          mode: "continuously_eligible",
        });
      expect(await advance()).toMatchObject({ processId: "tally-1", checkpoint: 4, leaseEpoch: 1 });
      await owner.replace();
      expect(await advance()).toMatchObject({ processId: "tally-1", checkpoint: 8, leaseEpoch: 2 });
      await expect(
        rows(
          `INSERT INTO clockgrove.actor_process_segments (tenant_id, process_id, segment, lease_epoch,
             lease_holder, from_checkpoint, to_checkpoint)
           SELECT tenant_id, process_id, 3, 1, 'superseded', 8, 9 FROM clockgrove.actor_processes`,
        ),
      ).rejects.toThrow(/stale process lease/);
      expect(await advance()).toMatchObject({
        processId: "tally-1",
        actorId: KEEPER,
        objective: "fixture-tally",
        mode: "continuously_eligible",
        budget: { segments: 64, steps: 10000 },
        target: 10,
        checkpoint: 10,
        state: "completed",
        leaseEpoch: 3,
        segments: [
          { segment: 1, leaseEpoch: 1, fromCheckpoint: 0, toCheckpoint: 4 },
          { segment: 2, leaseEpoch: 2, fromCheckpoint: 4, toCheckpoint: 8 },
          { segment: 3, leaseEpoch: 3, fromCheckpoint: 8, toCheckpoint: 10 },
        ],
      });
      expect(await advance()).toMatchObject({ checkpoint: 10, leaseEpoch: 3 });

      // ActorProcess: a continuously_eligible process keeps its budgets across a deployment.
      const budgeted = () =>
        agent({
          op: "process",
          processId: "tally-2",
          target: 10,
          steps: 5,
          mode: "continuously_eligible",
          budget: { segments: 2, steps: 3 },
        });
      // Each segment advances at most the step budget, whatever the caller asks.
      expect(await budgeted()).toMatchObject({
        processId: "tally-2",
        mode: "continuously_eligible",
        budget: { segments: 2, steps: 3 },
        checkpoint: 3,
        leaseEpoch: 1,
        state: "active",
      });
      await expect(
        rows(
          `INSERT INTO clockgrove.actor_process_segments (tenant_id, process_id, segment, lease_epoch,
             lease_holder, from_checkpoint, to_checkpoint)
           SELECT tenant_id, process_id, 2, lease_epoch, lease_holder, 3, 7
             FROM clockgrove.actor_processes WHERE process_id = 'tally-2'`,
        ),
      ).rejects.toThrow(/segment exceeds its step budget/);
      // A deployment disposes the runtime and its local storage; the process carries on from PostgreSQL.
      await owner.replace(true);
      expect(await budgeted()).toMatchObject({
        processId: "tally-2",
        checkpoint: 6,
        leaseEpoch: 2,
        state: "active",
        segments: [
          { segment: 1, leaseEpoch: 1, fromCheckpoint: 0, toCheckpoint: 3 },
          { segment: 2, leaseEpoch: 2, fromCheckpoint: 3, toCheckpoint: 6 },
        ],
      });
      await check(
        `SELECT count(DISTINCT lease_holder) FROM clockgrove.actor_process_segments
            WHERE process_id = 'tally-2'`,
        "2",
      );
      // Its segment budget spent, the process takes no lease and runs no segment.
      expect(await budgeted()).toMatchObject({
        processId: "tally-2",
        checkpoint: 6,
        leaseEpoch: 2,
        state: "active",
        refusal: "process_budget_exhausted",
      });
      await expect(
        rows(
          `INSERT INTO clockgrove.actor_process_segments (tenant_id, process_id, segment, lease_epoch,
             lease_holder, from_checkpoint, to_checkpoint)
           SELECT tenant_id, process_id, 3, lease_epoch, lease_holder, 6, 7
             FROM clockgrove.actor_processes WHERE process_id = 'tally-2'`,
        ),
      ).rejects.toThrow(/process segment budget spent/);
    });
  },
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "preserves model scene grounding and uncertainty across checkpoint recovery and transcript reload",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, MEMBER);
      const agent = async (fields: object) => {
        const response = await fetch(new URL("/actor-agent", await owner.origin()), {
          method: "POST",
          headers: { authorization: `Bearer ${await owner.token(MEMBER)}` },
          body: JSON.stringify({
            version: 1,
            ...owner.scope,
            scope: owner.scope,
            actorId: KEEPER,
            ...fields,
          }),
        });
        if (!response.ok) throw new Error(await response.text());
      };
      const session = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: KEEPER })).body,
      );
      const key = `session_id='${session.sessionId}' AND message_id='grounded'`;
      const phase = () =>
        owner.sql(`SELECT phase FROM clockgrove.conversation_turn_fibers WHERE ${key}`);
      const advance = async (id: string) => {
        const time = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
        expect(
          (await owner.submit(advanceCommand(owner.world, id, time + 60000n, null))).status,
        ).toBe(200);
        return BigInt(await owner.sql("SELECT max(revision) FROM clockgrove.partition_states"));
      };
      await agent({ op: "fault", phase: "hold:context_ready" });
      const fields = {
        sessionId: session.sessionId,
        messageId: "grounded",
        text: "fixture:breaker grounded",
      };
      const pending = post("/v1/runtime/talk", fields);
      await expect.poll(phase).toBe("context_ready");
      const prepared = JSON.parse(
        await owner.sql(
          `SELECT answer_grounding FROM clockgrove.conversation_turn_fibers WHERE ${key}`,
        ),
      );
      const perceivedRevision = await advance("grounding-perception");
      expect(perceivedRevision).not.toBe(BigInt(prepared.groundedRevision));
      await agent({ op: "fault", phase: "break:proposal_validating" });
      await agent({ op: "release" });
      await expect.poll(phase).toBe("proposal_validating");
      const expected = {
        mode: "cognitive",
        groundedRevision: perceivedRevision.toString(),
        citations: [],
        uncertainty: "uncertain",
        sessionScope: { scope: owner.scope, sessionId: session.sessionId },
      };
      expect(
        JSON.parse(
          await owner.sql(
            `SELECT answer_grounding FROM clockgrove.conversation_turn_fibers WHERE ${key}`,
          ),
        ),
      ).toEqual(expected);
      const rejectsGroundingChanges = async () => {
        for (const change of [
          "answer_grounding=NULL",
          "phase='committing',outcome_code='model_unavailable',proposal_artifact_id=NULL,answer_grounding=NULL",
          "answer_grounding='{}'::jsonb",
          "answer_grounding=jsonb_set(answer_grounding,'{uncertainty}','\"withheld\"'::jsonb)",
        ]) {
          await expect(
            owner.sql(`UPDATE clockgrove.conversation_turn_fibers SET ${change} WHERE ${key}`),
          ).rejects.toThrow("a checkpointed answer never changes");
        }
      };
      await rejectsGroundingChanges();
      const recoveryRevision = await advance("grounding-before-recovery");
      expect(recoveryRevision).not.toBe(perceivedRevision);
      await agent({ op: "release" }).catch(() => undefined);
      expect((await pending).status).toBe(503);
      await agent({ op: "fault", phase: "hold:committing" });
      const recovering = post("/v1/runtime/talk", fields);
      await expect.poll(phase).toBe("committing");
      await rejectsGroundingChanges();
      await agent({ op: "release" });
      const receipt = decodeTalkReceipt((await recovering).body);
      const decoded = { ...expected, groundedRevision: perceivedRevision };
      expect(receipt.reply.grounding).toEqual(decoded);
      const transcript = decodeConversationTranscript(
        (await post("/v1/runtime/conversations/read", { sessionId: session.sessionId })).body,
      );
      expect(transcript.messages[1]?.grounding).toEqual(decoded);
      await agent({ op: "fault", phase: null });
      const unavailable = decodeTalkReceipt(
        (
          await post("/v1/runtime/talk", {
            sessionId: session.sessionId,
            messageId: "unavailable",
            text: "fixture:breaker overload",
          })
        ).body,
      );
      const unknown = { ...decoded, groundedRevision: recoveryRevision, uncertainty: "unknown" };
      expect(unavailable.reply.grounding).toEqual(unknown);
      const reloaded = decodeConversationTranscript(
        (await post("/v1/runtime/conversations/read", { sessionId: session.sessionId })).body,
      );
      expect(reloaded.messages[3]?.grounding).toEqual(unknown);
    });
  },
  240_000,
);
