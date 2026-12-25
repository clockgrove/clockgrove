// test-tier: 1
// test-seconds: 4.5
// test-claim: Reserves before governed delivery, preserves private provenance and isolates
//   fake/preview replay
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { decodeCanonicalNode, type RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  type DeliveryRequested,
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { PostgreSqlGovernedDelivery, withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, truthOf } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const FILE = "apps/runtime/test/governed-delivery.journey.postgres.test.ts";
it("reserves before governed delivery, preserves private provenance and isolates fake/preview replay", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      prepare: async (fixture) => {
        await truthOf(
          fixture,
        )(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-observe','runtime:world-author','runtime:world-inspect'],
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}';`);
      },
    });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const post = async (path: string, fields: object) => {
      const r = await owner.request(path, { version: 1, ...owner.scope, ...fields });
      expect(r.status).toBe(200);
      return r.body;
    };
    const conversation = async (
      timelineId: string,
      threadId: string,
      messageId: string,
      text: string,
    ) => {
      const session = decodeConversationSession(
        await post("/v1/runtime/conversations/create", {
          timelineId,
          actorId: "fixture.keeper",
          channel: "fake",
          threadId,
        }),
      );
      return decodeTalkReceipt(
        await post("/v1/runtime/talk", {
          timelineId,
          sessionId: session.sessionId,
          messageId,
          text,
        }),
      );
    };
    const talk = await conversation(
      owner.scope.timelineId,
      "delivery-thread",
      "source",
      "a private note",
    );
    const { session } = talk;
    expect(talk.reply.text).toBe(
      "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
    );
    const authorization: RuntimeAuthorizationContext = {
      tenantId: session.scope.tenantId,
      principalId: session.participants[0]!.principalId,
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    };
    const target = {
      scope: decodeBrowserScope(owner.scope),
      actorId: session.actorId,
      sessionId: session.sessionId,
    };
    const artifact = await owner.sql(
      `SELECT content_artifact_id FROM clockgrove.conversation_messages WHERE session_id='${session.sessionId}' AND role='actor'`,
    );
    let instant = "2026-11-09T20:00:00.000Z";
    const store = <T>(op: (s: PostgreSqlGovernedDelivery) => Promise<T>) =>
      owner.withSqlClient((c) => op(new PostgreSqlGovernedDelivery(c, () => new Date(instant))));
    const configure = (enabled: boolean, budgetLimit = 30) =>
      store((s) =>
        s.configureConsent(authorization, target, {
          enabled,
          timezone: "America/Los_Angeles",
          quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 },
          budgetLimit,
        }),
      );
    let consentVersion = 0;
    const request = (
      dedupeKey: string,
      fields: Partial<DeliveryRequested> = {},
    ): DeliveryRequested => ({
      type: "DeliveryRequested",
      version: 1,
      ...target,
      recipientPrincipalId: authorization.principalId,
      channelBinding: { channel: "fake", threadId: "delivery-thread" },
      reason: { kind: "event", id: "fixture-event" },
      urgency: "urgent",
      contentArtifactId: artifact,
      privacyClass: "conversation",
      consentVersion,
      policyVersion: "delivery-policy-v1",
      dedupeKey,
      quietHoursBehavior: "delay",
      budgetReservation: { id: `reservation-${dedupeKey}`, units: 1 },
      ...fields,
    });
    const send = (r: DeliveryRequested) => store((s) => s.request(authorization, r));
    expect((await send(request("no-budget"))).receipt).toMatchObject({
      status: "rejected",
      reason: "budget_exhausted",
      reservedUnits: 0,
      sink: null,
    });
    consentVersion = (await configure(false)).version;
    expect((await send(request("no-consent"))).receipt).toMatchObject({
      status: "rejected",
      reason: "consent_required",
      reservedUnits: 1,
      sink: null,
    });
    consentVersion = (await configure(true)).version;
    const cause = JSON.parse(
      await owner.sql(
        "SELECT json_build_object('commandId',command_id,'eventId',event_id)::text FROM clockgrove.events ORDER BY partition_sequence LIMIT 1",
      ),
    ) as { commandId: string; eventId: string };
    const live = request("live", { reason: { kind: "subscription", id: cause.eventId } });
    const inspection = async () => {
      const response = await owner.request("/v1/runtime/causal-chain", {
        schemaVersion: 1,
        ...owner.scope,
        commandId: cause.commandId,
      });
      expect(response.status).toBe(200);
      return decodeCanonicalNode(response.body) as {
        evidence: { deliveries: string };
        deliveries: { request: { dedupeKey: string }; deduplication?: object }[];
      };
    };
    const sent = await send(live);
    expect(sent).toMatchObject({
      disposition: "recorded",
      receipt: {
        status: "approved",
        reservedUnits: 1,
        sink: "fake",
        effectiveUrgency: "urgent",
        request: { privacyClass: "conversation" },
      },
    });
    expect((await inspection()).deliveries.find((d) => d.request.dedupeKey === "live")).toEqual(
      sent.receipt,
    );
    expect(await send(live)).toEqual({ disposition: "deduplicated", receipt: sent.receipt });
    const inspected = await inspection();
    expect(inspected.evidence.deliveries).toBe("operational");
    expect(inspected.deliveries.find((d) => d.request.dedupeKey === "live")).toEqual({
      ...sent.receipt,
      deduplication: { disposition: "deduplicated", count: 1, lastEvaluatedAt: instant },
    });
    expect(
      await owner.sql(
        "SELECT retry_count||':'||reserved_units FROM clockgrove.deliveries WHERE dedupe_key='live'",
      ),
    ).toBe("1:1");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.delivery_sink_receipts WHERE dedupe_key='live'",
      ),
    ).toBe("1");
    await expect(
      owner.withSqlClient((client) =>
        withClientTransaction(client, { authorization }, () =>
          client.query(
            `UPDATE clockgrove.deliveries SET retry_count=retry_count+1,last_retry_at=now(),
         status='rejected',receipt=jsonb_set(receipt,'{status}','"rejected"') WHERE dedupe_key='live'`,
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: "P0001" });
    expect(
      JSON.parse(
        await owner.sql(
          "SELECT json_build_object('status',status,'receipt',receipt)::text FROM clockgrove.deliveries WHERE dedupe_key='live'",
        ),
      ),
    ).toEqual({ status: "approved", receipt: sent.receipt });
    await expect(send({ ...live, reason: { kind: "goal", id: "changed" } })).rejects.toMatchObject({
      code: "delivery_key_reused",
    });
    const { session: other } = await conversation(
      owner.scope.timelineId,
      "other-thread",
      "other-source",
      "other private note",
    );
    const otherArtifact = await owner.sql(
      `SELECT content_artifact_id FROM clockgrove.conversation_messages WHERE session_id='${other.sessionId}' AND role='actor'`,
    );
    await expect(
      send(request("cross-session", { contentArtifactId: otherArtifact })),
    ).rejects.toMatchObject({ code: "delivery_target_invalid" });
    await expect(
      send(
        request("wrong-binding", {
          channelBinding: { channel: "cli", threadId: "delivery-thread" },
        }),
      ),
    ).rejects.toMatchObject({ code: "delivery_target_invalid" });
    await expect(
      store((s) =>
        s.request(
          { ...authorization, principalId: decodeOpaqueId("other-member", "PrincipalId") },
          request("other-member"),
        ),
      ),
    ).rejects.toMatchObject({ code: "delivery_target_invalid" });
    await expect(
      send(request("invalid-units", { budgetReservation: { id: "invalid", units: 0 } })),
    ).rejects.toMatchObject({ code: "delivery_policy_invalid" });
    // UTC Nov 10 is still Nov 9 at 22:30 for the recipient, after the DST transition.
    instant = "2026-11-10T06:30:00.000Z";
    const waiting = await send(request("waiting"));
    expect(waiting.receipt).toMatchObject({
      status: "delayed",
      reason: "quiet_hours",
      reservedUnits: 1,
      sink: null,
    });
    expect(await store((s) => s.resume(authorization, target, "waiting"))).toEqual(waiting.receipt);
    expect((await send(request("silent", { quietHoursBehavior: "silent" }))).receipt).toMatchObject(
      {
        status: "downgraded",
        effectiveUrgency: "silent",
        sink: "fake",
        request: { privacyClass: "conversation" },
      },
    );
    expect(
      (await send(request("quiet-reject", { quietHoursBehavior: "reject" }))).receipt,
    ).toMatchObject({ status: "rejected", reason: "quiet_hours", sink: null });
    instant = "2026-11-10T15:00:00.000Z";
    expect(await store((s) => s.resume(authorization, target, "waiting"))).toMatchObject({
      status: "approved",
      reservedUnits: 1,
      sink: "fake",
    });
    instant = "2026-11-11T06:30:00.000Z";
    expect((await send(request("revoked-wait"))).receipt.status).toBe("delayed");
    await configure(false);
    instant = "2026-11-11T15:00:00.000Z";
    expect(await store((s) => s.resume(authorization, target, "revoked-wait"))).toMatchObject({
      status: "rejected",
      reason: "consent_required",
      sink: null,
    });
    await configure(true);
    expect((await send(request("stale-consent"))).receipt).toMatchObject({
      status: "rejected",
      reason: "consent_changed",
      sink: null,
    });
    consentVersion = 4;
    expect(
      (await send(request("exhausted", { budgetReservation: { id: "over-capacity", units: 31 } })))
        .receipt,
    ).toMatchObject({ status: "rejected", reason: "budget_exhausted", reservedUnits: 0 });
    await expect(configure(true, 0)).rejects.toThrow();
    const liveFollowup = await send(request("live-followup"));
    expect(liveFollowup.receipt).toMatchObject({
      status: "approved",
      sink: "fake",
      reservedUnits: 1,
    });
    const inbox = (scope: typeof target.scope, sessionId: string, after: string | null) =>
      owner.request("/v1/runtime/deliveries/preview-inbox", {
        version: 1,
        ...scope,
        actorId: target.actorId,
        sessionId,
        after,
      });
    expect(await inbox(target.scope, target.sessionId, null)).toEqual({
      status: 404,
      body: { error: "delivery_target_invalid" },
    });
    const fakeInbox = (fields: object = {}, credential?: string) =>
      owner.request(
        "/v1/runtime/deliveries/fake-inbox",
        {
          version: 1,
          ...target.scope,
          actorId: target.actorId,
          sessionId: target.sessionId,
          after: null,
          ...fields,
        },
        credential,
      );
    const fakePage = await fakeInbox();
    expect(fakePage.status).toBe(200);
    const livePage = fakePage.body as {
      receipts: { sink: string; request: DeliveryRequested }[];
      nextAfter: string | null;
    };
    expect(livePage.nextAfter).toBeNull();
    expect(livePage.receipts.map((receipt) => receipt.sink)).toEqual([
      "fake",
      "fake",
      "fake",
      "fake",
      "fake",
    ]);
    expect(
      livePage.receipts
        .filter(({ request }) => request.reason.kind !== "response")
        .map(({ request }) => request.dedupeKey),
    ).toEqual(["live", "live-followup", "silent", "waiting"]);
    expect(
      livePage.receipts
        .filter(({ request }) => request.reason.kind === "response")
        .map(({ request }) => ({ sessionId: request.sessionId, reason: request.reason })),
    ).toEqual([
      { sessionId: target.sessionId, reason: { kind: "response", id: talk.message.messageId } },
    ]);
    expect(await fakeInbox({ after: "silent" })).toMatchObject({
      status: 200,
      body: { receipts: [{ sink: "fake", request: { dedupeKey: "waiting" } }], nextAfter: null },
    });
    expect(await fakeInbox({ after: "waiting" })).toEqual({
      status: 200,
      body: { receipts: [], nextAfter: null },
    });
    const otherInbox = await fakeInbox({ sessionId: other.sessionId });
    expect(otherInbox).toMatchObject({
      status: 200,
      body: {
        receipts: [{ request: { sessionId: other.sessionId, reason: { kind: "response" } } }],
        nextAfter: null,
      },
    });
    for (const fields of [{ actorId: "other-actor" }, { sessionId: "absent-session" }]) {
      expect(await fakeInbox(fields)).toEqual({
        status: 404,
        body: { error: "delivery_target_invalid" },
      });
    }
    await expect(
      store((s) =>
        s.fakeInbox(
          { ...authorization, principalId: decodeOpaqueId("other-member", "PrincipalId") },
          target,
          null,
        ),
      ),
    ).rejects.toMatchObject({ code: "delivery_target_invalid" });
    expect((await fakeInbox({}, "invalid-session")).status).toBe(401);
    await owner.sql(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}'`,
    );
    expect(await fakeInbox()).toEqual({ status: 403, body: { error: "authorization_refused" } });
    await owner.sql(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`,
    );
    expect(await owner.sql("SELECT reserved_units FROM clockgrove.delivery_consent")).toBe("8");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.deliveries WHERE request->'reason'->>'kind'<>'response'",
      ),
    ).toBe("10");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.deliveries WHERE status='reserved'"),
    ).toBe("0");
    await owner.sql("UPDATE clockgrove.world_memberships SET revoked_at=now()");
    expect((await fakeInbox()).status).toBe(403);
    await expect(
      store((s) => s.replay(authorization, target, "live-followup")),
    ).rejects.toMatchObject({
      code: "delivery_target_invalid",
    });
    await owner.sql("UPDATE clockgrove.world_memberships SET revoked_at=NULL");
    // A session addresses an actor placed in its own space: the world moves the actor, closing its
    // open located-in edge at the timeline's latest simulated event and opening one to `space`.
    const moveActor = (space: string, edgeId: string) =>
      owner.sql(`WITH s AS (SELECT tenant_id,world_id,timeline_id,actor_id
          FROM clockgrove.conversation_sessions WHERE session_id='${session.sessionId}'),
        e AS (SELECT ev.* FROM clockgrove.events ev JOIN s USING (tenant_id,world_id,timeline_id)
          ORDER BY ev.simulation_time DESC, ev.journal_position DESC LIMIT 1),
        node AS (INSERT INTO clockgrove.graph_nodes
            (tenant_id,world_id,timeline_id,node_id,node_kind,first_event_id,access_class,principal_id)
          SELECT s.tenant_id,s.world_id,s.timeline_id,'${space}','space',e.event_id,e.privacy_class,
            'system:world:'||s.world_id FROM s,e ON CONFLICT DO NOTHING),
        closed AS (UPDATE clockgrove.graph_edges g SET valid_to=e.simulation_time,
            recorded_to=e.recorded_at,ended_by_event_id=e.event_id FROM s,e
          WHERE (g.tenant_id,g.world_id,g.timeline_id,g.from_node,g.edge_type)
            =(s.tenant_id,s.world_id,s.timeline_id,s.actor_id,'located-in') AND g.valid_to IS NULL
          RETURNING g.edge_id)
        INSERT INTO clockgrove.graph_edges (tenant_id,world_id,timeline_id,edge_id,edge_type,from_node,
          to_node,source_event_id,valid_from,recorded_from,access_class,principal_id)
        SELECT s.tenant_id,s.world_id,s.timeline_id,'${edgeId}','located-in',s.actor_id,'${space}',
          e.event_id,e.simulation_time,e.recorded_at,e.privacy_class,'system:world:'||s.world_id
          FROM s,e WHERE (SELECT count(*) FROM closed)=1`);
    // Consent and its cumulative reservations outlive the original space's sessions, when the actor
    // moves to a second space.
    await moveActor("delivery-second-space", "delivery-second-move");
    await owner.sql(`BEGIN;
      INSERT INTO clockgrove.timeline_partitions
        (tenant_id,world_id,timeline_id,partition_id,space_id)
        SELECT tenant_id,world_id,timeline_id,'delivery-second-partition','delivery-second-space'
        FROM clockgrove.conversation_sessions WHERE session_id='${session.sessionId}';
      INSERT INTO clockgrove.world_memberships
        SELECT tenant_id,world_id,timeline_id,'delivery-second-space',principal_id,
          'delivery-second-membership',persona_id,roles,grants,privacy_ceiling,committed_at,revoked_at
        FROM clockgrove.world_memberships WHERE principal_id='${authorization.principalId}'
          AND space_id='${owner.scope.spaceId}';
      INSERT INTO clockgrove.conversation_participants
        (tenant_id,session_id,principal_id,persona_id)
        SELECT tenant_id,'delivery-second-session',principal_id,persona_id
        FROM clockgrove.conversation_participants WHERE session_id='${session.sessionId}';
      INSERT INTO clockgrove.conversation_sessions
        (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,channel,voice_mode)
        SELECT tenant_id,'delivery-second-session',world_id,timeline_id,
          'delivery-second-partition','delivery-second-space',actor_id,channel,voice_mode
        FROM clockgrove.conversation_sessions WHERE session_id='${session.sessionId}';
      INSERT INTO clockgrove.channel_bindings
        (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
        SELECT tenant_id,world_id,timeline_id,principal_id,'delivery-second-session',channel,'second-thread'
        FROM clockgrove.channel_bindings WHERE session_id='${session.sessionId}';
      UPDATE clockgrove.conversation_sessions SET state='deleted'
        WHERE space_id='${owner.scope.spaceId}';
      COMMIT;`);
    const secondTarget = {
      ...target,
      scope: decodeBrowserScope({ ...owner.scope, spaceId: "delivery-second-space" }),
      sessionId: decodeOpaqueId("delivery-second-session", "SessionId"),
    };
    const reconfigure = (budgetLimit: number) =>
      store((s) =>
        s.configureConsent(authorization, secondTarget, {
          enabled: true,
          timezone: "America/Los_Angeles",
          quietHours: null,
          budgetLimit,
        }),
      );
    const visibleConsent = () =>
      owner.withSqlClient((c) =>
        withClientTransaction(c, { authorization }, async () => {
          await c.query("SET LOCAL ROLE clockgrove_runtime");
          return (await c.query("SELECT reserved_units FROM clockgrove.delivery_consent")).rows;
        }),
      );
    expect(await visibleConsent()).toEqual([{ reserved_units: "8" }]);
    expect(await reconfigure(8)).toMatchObject({ version: 5, reservedUnits: 8, budgetLimit: 8 });
    await expect(reconfigure(7)).rejects.toThrow();
    expect(await reconfigure(9)).toMatchObject({ version: 6, reservedUnits: 8, budgetLimit: 9 });
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_consent")).toBe("1");
    await owner.sql(
      "UPDATE clockgrove.conversation_sessions SET state='deleted' WHERE session_id='delivery-second-session'",
    );
    await expect(reconfigure(9)).rejects.toMatchObject({ code: "delivery_target_invalid" });
    expect(await visibleConsent()).toEqual([]);
    await moveActor(owner.scope.spaceId, "delivery-return-move");

    const { branchTimelineId } = await forkAsFixtureMember(owner, "preview-inbox-fork", {
      modelCallLimit: 1,
    });
    await grantFixtureConversation(owner, branchTimelineId);
    const threadId = "preview-thread";
    const branchTalk = await conversation(
      branchTimelineId,
      threadId,
      "preview-source",
      "a private branch note",
    );
    const branch = branchTalk.session;
    expect(await fakeInbox({ ...branch.scope, sessionId: branch.sessionId })).toEqual({
      status: 404,
      body: { error: "delivery_target_invalid" },
    });
    expect(branch.scope.timelineId).toBe(branchTimelineId);
    const setReaderCeiling = (category: "conversation" | "public_scene") =>
      owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'],
        privacy_ceiling='{"version":1,"allowedCategories":["${category}"]}'
        WHERE tenant_id='${branch.scope.tenantId}' AND world_id='${branch.scope.worldId}'
          AND timeline_id='${branchTimelineId}' AND space_id='${branch.scope.spaceId}' AND principal_id='${authorization.principalId}'`);
    await setReaderCeiling("conversation");
    const page = await store((s) => s.previewInbox(authorization, branch, null));
    expect(page).toMatchObject({
      receipts: [
        {
          status: "approved",
          sink: "preview",
          request: {
            sessionId: branch.sessionId,
            reason: { kind: "response", id: branchTalk.message.messageId },
            channelBinding: { channel: "fake", threadId },
          },
        },
      ],
      nextAfter: null,
    });
    const response = page.receipts[0]!;
    const configured = await store((s) =>
      s.configureConsent(authorization, branch, {
        enabled: true,
        timezone: "UTC",
        quietHours: null,
        budgetLimit: 1,
      }),
    );
    const branchDelivery = await send(
      request("branch-inbox", {
        scope: branch.scope,
        actorId: branch.actorId,
        sessionId: branch.sessionId,
        channelBinding: { channel: "fake", threadId },
        contentArtifactId: response.request.contentArtifactId,
        consentVersion: configured.version,
      }),
    );
    expect(branchDelivery.receipt).toMatchObject({
      status: "approved",
      sink: "preview",
      reservedUnits: 1,
    });
    const receipts = [branchDelivery.receipt, response];
    expect(await store((s) => s.previewInbox(authorization, branch, null))).toEqual({
      receipts,
      nextAfter: null,
    });
    expect(await store((s) => s.replay(authorization, branch, "branch-inbox"))).toEqual(
      branchDelivery.receipt,
    );
    expect(await store((s) => s.replay(authorization, branch, "absent"))).toBeUndefined();
    expect(await store((s) => s.resume(authorization, branch, "branch-inbox"))).toEqual(
      branchDelivery.receipt,
    );
    expect(await inbox(branch.scope, branch.sessionId, null)).toEqual({
      status: 200,
      body: { receipts, nextAfter: null },
    });
    expect(await inbox(branch.scope, branch.sessionId, "branch-inbox")).toEqual({
      status: 200,
      body: { receipts: [response], nextAfter: null },
    });
    expect(await inbox(branch.scope, branch.sessionId, response.request.dedupeKey)).toEqual({
      status: 200,
      body: { receipts: [], nextAfter: null },
    });
    expect(
      await owner.sql(
        "SELECT sink||':'||count(*) FROM clockgrove.delivery_sink_receipts WHERE dedupe_key NOT LIKE 'response:%' GROUP BY sink ORDER BY sink",
      ),
    ).toBe("fake:4\npreview:1");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.delivery_sink_receipts WHERE dedupe_key='branch-inbox' AND sink='fake'",
      ),
    ).toBe("0");
    expect(await inbox(branch.scope, target.sessionId, null)).toEqual({
      status: 404,
      body: { error: "delivery_target_invalid" },
    });
    // Replaying the world's history after live, delayed and preview deliveries reproduces the live
    // state and adds no delivery, sink receipt, effect attempt or dispatch.
    const now = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
    expect(
      (await owner.submit(advanceCommand(owner.world, "replay-advance", now + 60_000n, null)))
        .status,
    ).toBe(200);
    expect((await expectHistoryReplayInert(owner)).eventsApplied).toBeGreaterThan(0);
    await setReaderCeiling("public_scene");
    expect(await inbox(branch.scope, branch.sessionId, null)).toEqual({
      status: 403,
      body: { error: "authorization_refused" },
    });
  });
}, 240_000);
