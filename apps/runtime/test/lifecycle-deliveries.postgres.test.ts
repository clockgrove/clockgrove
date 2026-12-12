import type { ConversationParticipant } from "@clockgrove/application";
import {
  type DeliveryRequested,
  decodeBrowserScope,
  decodeConversationList,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeQueueEnvelope,
} from "@clockgrove/contracts";
import { PostgreSqlGovernedDelivery } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/lifecycle-deliveries.postgres.test.ts";
it("native death recovery sweeps delayed deliveries before consumption and settles active-session deletion", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      queues: true,
      prepare: async (fixture) => {
        await truthOf(fixture)(`UPDATE clockgrove.world_memberships
          SET grants=array_append(grants,'runtime:world-observe'),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
      },
    });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const post = async (path: string, fields: object) => {
      const result = await owner.request(path, { version: 1, ...owner.scope, ...fields });
      expect(result.status).toBe(200);
      return result.body;
    };
    const open = async (threadId: string) => {
      const session = decodeConversationSession(
        await post("/v1/runtime/conversations/create", {
          actorId: "fixture.keeper",
          channel: "fake",
          threadId,
        }),
      );
      await post("/v1/runtime/talk", {
        sessionId: session.sessionId,
        messageId: "source",
        text: "Keep this note private.",
      });
      const artifactId = await owner.sql(`SELECT content_artifact_id
        FROM clockgrove.conversation_messages
        WHERE session_id='${session.sessionId}' AND message_id='source:reply'`);
      return { session, artifactId };
    };
    const { session, artifactId } = await open("death-delivery");
    const { session: deleting, artifactId: deletingArtifact } = await open(
      "death-before-consumption",
    );
    const participant: ConversationParticipant = {
      tenantId: session.scope.tenantId,
      ...session.participants[0]!,
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    };
    const target = {
      scope: decodeBrowserScope(owner.scope),
      actorId: session.actorId,
      sessionId: session.sessionId,
    };
    const address = { ...target, participant };
    let now = "2026-12-10T01:30:00Z";
    const store = <T>(operation: (delivery: PostgreSqlGovernedDelivery) => Promise<T>) =>
      owner.withSqlClient((client) =>
        operation(new PostgreSqlGovernedDelivery(client, () => new Date(now))),
      );
    const consent = await store((delivery) =>
      delivery.configureConsent(participant, target, {
        enabled: true,
        timezone: "UTC",
        quietHours: { startMinute: 60, endMinute: 120 },
        budgetLimit: 10,
      }),
    );
    const request: DeliveryRequested = {
      type: "DeliveryRequested",
      version: 1,
      ...target,
      recipientPrincipalId: participant.principalId,
      channelBinding: { channel: "fake", threadId: "death-delivery" },
      reason: { kind: "goal", id: "private-note" },
      urgency: "normal",
      contentArtifactId: artifactId,
      privacyClass: "conversation",
      consentVersion: consent.version,
      policyVersion: "delivery-policy-v1",
      dedupeKey: "waiting-for-quiet-hours",
      quietHoursBehavior: "delay",
      budgetReservation: { id: "waiting-reservation", units: 1 },
    };
    const waiting = await store((delivery) => delivery.request(participant, request));
    expect(waiting.receipt).toMatchObject({ status: "delayed", reason: "quiet_hours", sink: null });
    const promise = {
      ...request,
      reason: { kind: "promise" as const, id: "promised-note" },
      dedupeKey: "pending-promise",
      budgetReservation: { id: "promise-reservation", units: 1 },
    };
    const promised = await store((delivery) => delivery.request(participant, promise));
    expect(promised.receipt.status).toBe("delayed");
    const unswept = {
      ...promise,
      dedupeKey: "a-unswept-promise",
      budgetReservation: { id: "unswept-reservation", units: 1 },
    };
    const unsweptReceipt = (await store((delivery) => delivery.request(participant, unswept)))
      .receipt;
    expect(unsweptReceipt.status).toBe("delayed");
    const deletingReceipt = (
      await store((delivery) =>
        delivery.request(participant, {
          ...promise,
          sessionId: deleting.sessionId,
          channelBinding: { channel: "fake", threadId: "death-before-consumption" },
          contentArtifactId: deletingArtifact,
          dedupeKey: "0-delete-before-consumption",
          budgetReservation: { id: "deleted-reservation", units: 1 },
        }),
      )
    ).receipt;
    expect(deletingReceipt.status).toBe("delayed");
    expect(await store((delivery) => delivery.pending(address))).toBe(true);
    const sinks = await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts");
    // Suppress automatic publication and fail the owner's perception write. The sequence
    // survives rollback so the queue cannot race a successful owner pass.
    await owner.sql(`CREATE SEQUENCE clockgrove.owner_attempt;
      CREATE FUNCTION clockgrove.lose_owner() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        IF TG_TABLE_NAME='perception_cursors' THEN PERFORM nextval('clockgrove.owner_attempt'); END IF;
        RAISE EXCEPTION USING ERRCODE='40001';
      END $$;
      CREATE TRIGGER lose_hint BEFORE UPDATE ON clockgrove.event_dispatches
        FOR EACH ROW WHEN (NEW.status='leased') EXECUTE FUNCTION clockgrove.lose_owner();
      CREATE TRIGGER lose_pass BEFORE UPDATE ON clockgrove.perception_cursors
        FOR EACH ROW EXECUTE FUNCTION clockgrove.lose_owner()`);
    expect(
      (
        await owner.submit(
          advanceCommand(owner.world, "death-delivery-lock", 10800000000n, null, {
            maxInputs: 1024,
            maxEvents: 4096,
          }),
        )
      ).status,
    ).toBe(200);
    now = "2026-12-10T02:30:00Z";
    expect(
      await owner.sql(
        `SELECT state FROM clockgrove.conversation_sessions WHERE session_id='${session.sessionId}'`,
      ),
    ).toBe("active");
    expect(
      await store((delivery) => delivery.resumePending(address, unswept.dedupeKey)),
    ).toBeNull();
    for (const pending of [request, promise]) {
      expect(
        await store((delivery) => delivery.replay(participant, target, pending.dedupeKey)),
      ).toMatchObject({ status: "rejected", reason: "actor_dead", sink: null });
    }
    expect(
      await owner.sql(
        "SELECT status FROM clockgrove.deliveries WHERE dedupe_key='a-unswept-promise'",
      ),
    ).toBe("delayed");
    expect(
      await owner.sql(`SELECT state FROM clockgrove.conversation_sessions
        WHERE session_id='${deleting.sessionId}'`),
    ).toBe("active");
    await post("/v1/runtime/conversations/delete", { sessionId: deleting.sessionId });
    const deletedReceipt = JSON.parse(
      await owner.sql(
        "SELECT receipt FROM clockgrove.deliveries WHERE dedupe_key='0-delete-before-consumption'",
      ),
    );
    expect(deletedReceipt).toEqual({
      ...deletingReceipt,
      evaluatedAt: deletedReceipt.evaluatedAt,
      status: "rejected",
      reason: "actor_dead",
      sink: null,
    });
    expect(new Date(deletedReceipt.evaluatedAt).toISOString()).toBe(deletedReceipt.evaluatedAt);
    const afterDeath = {
      ...request,
      dedupeKey: "after-death",
      budgetReservation: { id: "after-death", units: 1 },
    };
    expect(
      (await store((delivery) => delivery.request(participant, afterDeath))).receipt,
    ).toMatchObject({
      status: "rejected",
      reason: "actor_dead",
      sink: null,
    });
    const envelope = JSON.parse(
      await owner.sql(`SELECT jsonb_build_object('schemaVersion',2,'messageId',d.dispatch_id,'channel',d.channel,
      'tenantId',d.tenant_id,'worldId',d.world_id,'timelineId',d.timeline_id,'sourceEventId',d.event_id,
      'correlationId',e.correlation_id,'attemptHint',d.attempts,'payload',d.payload) FROM clockgrove.event_dispatches d
      JOIN clockgrove.events e ON e.tenant_id=d.tenant_id AND e.event_id=d.event_id
      WHERE d.dispatch_id='death-delivery-lock:dispatch:world-reactions'`),
    );
    await expect
      .poll(() => owner.sql("SELECT is_called::text FROM clockgrove.owner_attempt"))
      .toBe("true");
    await owner.sql("DROP TRIGGER lose_pass ON clockgrove.perception_cursors");
    await owner.enqueue(decodeQueueEnvelope(envelope, (payload) => payload));
    await expect
      .poll(() =>
        owner.sql(`SELECT count(*) FROM clockgrove.event_dispatches
      WHERE dispatch_id='death-delivery-lock:dispatch:world-reactions' AND consumed_at IS NOT NULL
      AND (SELECT covered_sequence FROM clockgrove.perception_cursors) >=
          (SELECT max(partition_sequence) FROM clockgrove.events WHERE command_id='death-delivery-lock')`),
      )
      .toBe("1");
    const transcript = decodeConversationTranscript(
      await post("/v1/runtime/conversations/read", { sessionId: session.sessionId }),
    );
    expect(transcript.session.state).toBe("locked");
    expect(transcript.messages.map((message) => message.text)).toEqual([
      "Keep this note private.",
      "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
    ]);
    expect(
      decodeConversationList(
        await post("/v1/runtime/conversations/list", {
          actorId: session.actorId,
        }),
      ).sessions.map(({ sessionId, state }) => ({ sessionId, state })),
    ).toEqual([{ sessionId: session.sessionId, state: "locked" }]);
    for (const [path, fields] of [
      [
        "/v1/runtime/talk",
        { sessionId: session.sessionId, messageId: "after-death", text: "Hello?" },
      ],
      ["/v1/runtime/conversations/create", { actorId: session.actorId }],
    ] as const) {
      expect(await owner.request(path, { version: 1, ...owner.scope, ...fields })).toEqual({
        status: 409,
        body: { error: "conversation_not_active" },
      });
    }
    const rejected = await store((delivery) =>
      delivery.replay(participant, target, request.dedupeKey),
    );
    expect(rejected).toEqual({
      ...waiting.receipt,
      evaluatedAt: "2026-12-10T02:30:00.000Z",
      status: "rejected",
      reason: "actor_dead",
    });
    expect(
      await store((delivery) => delivery.resume(participant, target, request.dedupeKey)),
    ).toEqual(rejected);
    expect(await store((delivery) => delivery.request(participant, request))).toEqual({
      disposition: "deduplicated",
      receipt: rejected,
    });
    expect(
      await store((delivery) => delivery.resume(participant, target, promise.dedupeKey)),
    ).toEqual({
      ...promised.receipt,
      evaluatedAt: "2026-12-10T02:30:00.000Z",
      status: "rejected",
      reason: "actor_dead",
    });
    const settled = JSON.parse(
      await owner.sql(
        "SELECT receipt FROM clockgrove.deliveries WHERE dedupe_key='a-unswept-promise'",
      ),
    );
    expect(settled).toEqual({
      ...unsweptReceipt,
      evaluatedAt: settled.evaluatedAt,
      status: "rejected",
      reason: "actor_dead",
      sink: null,
    });
    expect(new Date(settled.evaluatedAt).toISOString()).toBe(settled.evaluatedAt);
    await post("/v1/runtime/conversations/delete", { sessionId: session.sessionId });
    expect(await store((delivery) => delivery.resumePending(address, null))).toBeNull();
    expect(
      JSON.parse(
        await owner.sql(
          "SELECT receipt FROM clockgrove.deliveries WHERE dedupe_key='a-unswept-promise'",
        ),
      ),
    ).toEqual(settled);
    expect(await store((delivery) => delivery.pending(address))).toBe(false);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe(sinks);
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.deliveries WHERE status='delayed'"),
    ).toBe("0");
  });
});
