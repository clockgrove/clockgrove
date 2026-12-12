import type { ConversationParticipant } from "@clockgrove/application";
import {
  type DeliveryRequested,
  decodeBrowserScope,
  decodeConversationList,
  decodeConversationSession,
  decodeConversationTranscript,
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
it("a canonical death rejects delayed private delivery once without sending or retaining pending work", async () => {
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
    const session = decodeConversationSession(
      await post("/v1/runtime/conversations/create", {
        actorId: "fixture.keeper",
        channel: "fake",
        threadId: "death-delivery",
      }),
    );
    await post("/v1/runtime/talk", {
      sessionId: session.sessionId,
      messageId: "source",
      text: "Keep this note private.",
    });
    const artifactId =
      await owner.sql(`SELECT content_artifact_id FROM clockgrove.conversation_messages
      WHERE session_id='${session.sessionId}' AND message_id='source:reply'`);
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
    const store = <T>(operation: (delivery: PostgreSqlGovernedDelivery) => Promise<T>) =>
      owner.withSqlClient((client) =>
        operation(new PostgreSqlGovernedDelivery(client, () => new Date("2026-12-10T01:30:00Z"))),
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
    expect(await store((delivery) => delivery.pending(address))).toBe(true);
    const sinks = await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts");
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
    await expect
      .poll(() =>
        owner.sql(`SELECT state FROM clockgrove.conversation_sessions
      WHERE session_id='${session.sessionId}'`),
      )
      .toBe("locked");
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
    expect(await store((delivery) => delivery.resumePending(address, null))).toBeNull();
    const rejected = await store((delivery) =>
      delivery.replay(participant, target, request.dedupeKey),
    );
    expect(rejected).toEqual({
      ...waiting.receipt,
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
      status: "rejected",
      reason: "actor_dead",
    });
    expect(await store((delivery) => delivery.pending(address))).toBe(false);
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
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe(sinks);
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.deliveries WHERE status='delayed'"),
    ).toBe("0");
  });
});
