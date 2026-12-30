// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7.4
// test-claim: A real fork routes a fake-channel turn and usage webhook to their local receipts and
//   replays both without another callback.
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeTalkReceipt,
  type UsageWebhookRegistration,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { FakeConversationAdapter } from "../src/channel-adapters.js";
import { sweepUsageWebhooks } from "../src/usage-webhooks.js";
import { withClient } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const file = "apps/runtime/test/preview-usage-callback.journey.postgres.test.ts";
it("records a fake-channel turn and its preview usage callback once under their ordinary receipt identities", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(async (owner) => {
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-observe','runtime:world-author'],
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
      WHERE principal_id='principal-runtime'`);
    const { branchTimelineId } = await forkAsFixtureMember(owner, "callback-fixture", {
      modelCallLimit: 2,
    });
    await grantFixtureConversation(owner, branchTimelineId);
    const scope = decodeBrowserScope({ ...owner.scope, timelineId: branchTimelineId });
    await owner.withSqlClient((db) =>
      db.query(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:usage-webhook') WHERE (tenant_id,world_id,timeline_id,principal_id)=($1,$2,$3,'principal-runtime')",
        [scope.tenantId, scope.worldId, scope.timelineId],
      ),
    );
    const post = async (path: string, body: object) => {
      const result = await owner.request(path, body);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body;
    };
    const registration = (await post("/v1/runtime/usage/webhook", {
      version: 1,
      ...scope,
      url: "https://callbacks.example/preview-usage",
    })) as UsageWebhookRegistration;
    expect(registration).toMatchObject({
      url: "https://callbacks.example/preview-usage",
      signingSecret: null,
    });
    expect(
      await post("/v1/runtime/usage/admission-hook", {
        version: 1,
        ...scope,
        url: "https://callbacks.example/preview-admission",
      }),
    ).toMatchObject({ signingSecret: null });
    const channel = new FakeConversationAdapter(post, scope);
    const session = decodeConversationSession(
      await channel.create("fixture.keeper", "callback-garden-thread"),
    );
    const talk = async (messageId = "callback-garden-message") =>
      decodeTalkReceipt(
        await channel.talk(session.sessionId, messageId, "Check the garden at noon."),
      );
    await owner.sql("ALTER SEQUENCE clockgrove.usage_events_sequence_seq RESTART WITH 9");
    const turn = await talk();
    const inbox = async () =>
      post("/v1/runtime/deliveries/preview-inbox", {
        version: 1,
        ...scope,
        actorId: "fixture.keeper",
        sessionId: session.sessionId,
        after: null,
      });
    const recordedInbox = await inbox();
    expect(recordedInbox).toMatchObject({
      receipts: [
        {
          sink: "preview",
          status: "approved",
          request: {
            sessionId: session.sessionId,
            reason: { kind: "response", id: turn.message.messageId },
            channelBinding: { channel: "fake", threadId: "callback-garden-thread" },
          },
        },
      ],
      nextAfter: null,
    });
    const usageEvents = () =>
      owner.withSqlClient(
        async (sql) =>
          (
            await sql.query(
              "SELECT event_id,sequence::text FROM clockgrove.usage_events e WHERE (tenant_id,world_id,timeline_id,space_id)=($1,$2,$3,$4) ORDER BY e.sequence",
              [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
            )
          ).rows as { event_id: string; sequence: string }[],
      );
    const events = await usageEvents();
    expect(events.map((event) => event.sequence)).toEqual(["9", "10"]);
    let signerReads = 0;
    let externalPosts = 0;
    const sweep = (pageSize?: number) =>
      withClient(owner.fixture.environment, (db) =>
        sweepUsageWebhooks(db, {
          ...(pageSize === undefined ? {} : { pageSize }),
          secret: () => {
            signerReads++;
            return "local-test-marker";
          },
          fetch: async () => {
            externalPosts++;
            return new Response(null, { status: 204 });
          },
        }),
      );
    const receipt = () =>
      owner.withSqlClient(
        async (sql) =>
          (
            await sql.query(
              `SELECT preview_receipt,delivered_through::text AS through,last_status FROM clockgrove.usage_webhooks
         WHERE tenant_id=$1 AND webhook_id=$2`,
              [scope.tenantId, registration.webhookId],
            )
          ).rows[0],
      );
    expect(await sweep()).toEqual({ delivered: 1, failed: 0 });
    const first = events[0]!;
    const last = events.at(-1)!;
    const expected = {
      preview_receipt: {
        sink: "preview",
        messageId: `${registration.webhookId}:${first.sequence}:${last.sequence}`,
        eventIds: events.map((e) => e.event_id),
      },
      through: last.sequence,
      last_status: "preview_delivered",
    };
    expect(await receipt()).toEqual(expected);
    expect(await talk()).toEqual(turn);
    expect(await inbox()).toEqual(recordedInbox);
    expect(await sweep()).toEqual({ delivered: 0, failed: 0 });
    expect(await receipt()).toEqual(expected);

    // Drain another turn one event per page across the next decimal boundary.
    await owner.sql("ALTER SEQUENCE clockgrove.usage_events_sequence_seq RESTART WITH 99");
    const followUp = await talk("callback-garden-follow-up");
    const allEvents = await usageEvents();
    expect(allEvents.map((event) => event.sequence)).toEqual(["9", "10", "99", "100"]);
    expect(await sweep(1)).toEqual({ delivered: 2, failed: 0 });
    const final = {
      preview_receipt: {
        sink: "preview",
        messageId: `${registration.webhookId}:100:100`,
        eventIds: [allEvents.at(-1)!.event_id],
      },
      through: "100",
      last_status: "preview_delivered",
    };
    expect(await receipt()).toEqual(final);
    expect(await talk("callback-garden-follow-up")).toEqual(followUp);
    expect(await sweep(1)).toEqual({ delivered: 0, failed: 0 });
    expect(await receipt()).toEqual(final);
    expect({ signerReads, externalPosts }).toEqual({ signerReads: 0, externalPosts: 0 });
  });
}, 120_000);
