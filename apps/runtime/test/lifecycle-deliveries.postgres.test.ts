// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Canonical actor death rejects delayed deliveries once, preserves private provenance
//   and stops pending work without a send
import type { ConversationParticipant } from "@clockgrove/application";
import {
  type DeliveryReceipt,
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
    const deliver = async (request: DeliveryRequested) =>
      (await store((delivery) => delivery.request(participant, request))).receipt;
    const recorded = async (key: string): Promise<DeliveryReceipt> =>
      JSON.parse(
        await owner.sql(`SELECT receipt FROM clockgrove.deliveries WHERE dedupe_key='${key}'`),
      );
    const state = (id: string) =>
      owner.sql(`SELECT state FROM clockgrove.conversation_sessions WHERE session_id='${id}'`);
    const rejection = { status: "rejected", reason: "actor_dead", sink: null };
    const terminal = (
      receipt: DeliveryReceipt,
      initial: DeliveryReceipt,
      at = receipt.evaluatedAt,
    ) => {
      expect(receipt).toEqual({ ...initial, evaluatedAt: at, ...rejection });
      expect(new Date(receipt.evaluatedAt).toISOString()).toBe(receipt.evaluatedAt);
    };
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
    const waiting = await deliver(request);
    expect(waiting).toMatchObject({ status: "delayed", reason: "quiet_hours", sink: null });
    const promise = {
      ...request,
      reason: { kind: "promise" as const, id: "promised-note" },
      dedupeKey: "pending-promise",
      budgetReservation: { id: "promise-reservation", units: 1 },
    };
    const promised = await deliver(promise);
    expect(promised.status).toBe("delayed");
    const unswept = {
      ...promise,
      dedupeKey: "a-unswept-promise",
      budgetReservation: { id: "unswept-reservation", units: 1 },
    };
    const unsweptReceipt = await deliver(unswept);
    expect(unsweptReceipt.status).toBe("delayed");
    const deletingReceipt = await deliver({
      ...promise,
      sessionId: deleting.sessionId,
      channelBinding: { channel: "fake", threadId: "death-before-consumption" },
      contentArtifactId: deletingArtifact,
      dedupeKey: "0-delete-before-consumption",
      budgetReservation: { id: "deleted-reservation", units: 1 },
    });
    expect(deletingReceipt.status).toBe("delayed");
    const { session: predeath, artifactId: predeathArtifact } = await open("delete-before-death");
    const predeathReceipt = await deliver({
      ...promise,
      sessionId: predeath.sessionId,
      channelBinding: { channel: "fake", threadId: "delete-before-death" },
      contentArtifactId: predeathArtifact,
      dedupeKey: "predeath-promise",
      budgetReservation: { id: "predeath", units: 1 },
    });
    expect(predeathReceipt.status).toBe("delayed");
    await post("/v1/runtime/conversations/delete", { sessionId: predeath.sessionId });
    const predeathSettled = await recorded("predeath-promise");
    expect(predeathSettled).toEqual({
      ...predeathReceipt,
      status: "rejected",
      reason: "policy_changed",
      sink: null,
      evaluatedAt: predeathSettled.evaluatedAt,
    });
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
    const advanced = await owner.submit(
      advanceCommand(owner.world, "death-delivery-lock", 10800000000n, null, {
        maxInputs: 1024,
        maxEvents: 4096,
      }),
    );
    expect(advanced.status).toBe(200);
    now = "2026-12-10T02:30:00Z";
    expect(await state(session.sessionId)).toBe("active");
    expect(
      await store((delivery) => delivery.resumePending(address, unswept.dedupeKey)),
    ).toBeNull();
    for (const pending of [request, promise]) {
      expect(
        await store((delivery) => delivery.replay(participant, target, pending.dedupeKey)),
      ).toMatchObject(rejection);
    }
    expect((await recorded(unswept.dedupeKey)).status).toBe("delayed");
    expect(await state(deleting.sessionId)).toBe("active");
    await post("/v1/runtime/conversations/delete", { sessionId: deleting.sessionId });
    terminal(await recorded("0-delete-before-consumption"), deletingReceipt);
    const afterDeath = {
      ...request,
      dedupeKey: "after-death",
      budgetReservation: { id: "after-death", units: 1 },
    };
    expect(await deliver(afterDeath)).toMatchObject(rejection);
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
    terminal(rejected!, waiting, "2026-12-10T02:30:00.000Z");
    expect(
      await store((delivery) => delivery.resume(participant, target, request.dedupeKey)),
    ).toEqual(rejected);
    expect(await store((delivery) => delivery.request(participant, request))).toEqual({
      disposition: "deduplicated",
      receipt: rejected,
    });
    terminal(
      (await store((delivery) => delivery.resume(participant, target, promise.dedupeKey)))!,
      promised,
      "2026-12-10T02:30:00.000Z",
    );
    const settled = await recorded(unswept.dedupeKey);
    terminal(settled, unsweptReceipt);
    await post("/v1/runtime/conversations/delete", { sessionId: session.sessionId });
    expect(await store((delivery) => delivery.resumePending(address, null))).toBeNull();
    expect(await recorded(unswept.dedupeKey)).toEqual(settled);
    expect(await recorded("predeath-promise")).toEqual(predeathSettled);
    expect(await store((delivery) => delivery.pending(address))).toBe(false);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe(sinks);
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.deliveries WHERE status='delayed'"),
    ).toBe("0");
  });
});
