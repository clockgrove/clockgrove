// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11.6
// test-claim: One confirmed live event wakes the real subscriber and reaches the fake channel while
//   the funded branch inbox remains unchanged on retry.
import { decodeForkRequest } from "@clockgrove/application";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlGovernedDelivery,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringIntent,
  enablePreviewInspection,
  rainSeed,
} from "./world-owner/authoring.js";
import { consumeFixtureMeal, fixtureForkAuthor, fixtureForkRequest } from "./world-owner/fork.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";
import { expectAppliedCommands, promotionRows } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it("keeps a private branch inbox inert while a fresh promoted live event wakes and delivers once", async () => {
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    await enablePreviewInspection(owner);
    const forkRequest = "isolated-deliveries";
    const funded = await withClient(owner.fixture.environment, (db) =>
      new PostgreSqlTimelineForks(db, {
        artifacts: new PostgreSqlArtifactStore(db),
      }).fork(
        fixtureForkAuthor(owner, forkRequest),
        decodeForkRequest({ ...fixtureForkRequest(owner, forkRequest), modelCallLimit: 1 }),
      ),
    );
    expect(funded.manifest.modelCallLimit).toBe(1);
    const initialFork = await authoringFixture(owner, forkRequest, funded);
    const { cut, scope, author, catalog, common } = initialFork;
    const live = cut.manifest.parentTimelineId;
    const rows = promotionRows(owner);
    const preview = cut.branchTimelineId;
    const actorId = "fixture.keeper";
    await owner.withSqlClient((db) =>
      db.query(
        `INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,$1,space_id,principal_id,'member-'||$1,persona_id,roles,
        ARRAY['runtime:world-observe','runtime:world-inspect'],privacy_ceiling,statement_timestamp()
      FROM clockgrove.world_memberships WHERE tenant_id=$2 AND world_id=$3 AND timeline_id=$4 AND principal_id=$5`,
        [preview, scope.tenantId, scope.worldId, live, author.principalId],
      ),
    );
    const post = async (route: string, body: object) => {
      const result = await owner.request(route, { version: 1, ...body });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body;
    };
    const session = async (timelineId: string, threadId: string) =>
      decodeConversationSession(
        await post("/v1/runtime/conversations/create", {
          ...owner.scope,
          timelineId,
          actorId,
          channel: "fake",
          threadId,
        }),
      );
    const branchSession = await session(preview, "private-preview");
    const sent = decodeTalkReceipt(
      await post("/v1/runtime/talk", {
        ...scope,
        sessionId: branchSession.sessionId,
        messageId: "branch-only",
        text: "A private branch note.",
      }),
    );
    expect(sent.reply.serviceOutcome).toBeUndefined();
    expect(sent.reply.text).toBeTruthy();
    const modelCalls = () =>
      rows(
        "SELECT model_calls_admitted::integer FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
        [scope.tenantId, scope.worldId, preview],
      );
    expect(await modelCalls()).toEqual([{ model_calls_admitted: 1 }]);
    const participant = {
      tenantId: scope.tenantId,
      ...branchSession.participants[0]!,
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    } as const;
    const store = <T>(run: (s: PostgreSqlGovernedDelivery) => Promise<T>) =>
      withClient(owner.fixture.environment, (db) => run(new PostgreSqlGovernedDelivery(db)));
    const inbox = () => store((port) => port.previewInbox(participant, branchSession, null));
    const firstInbox = await inbox();
    expect(firstInbox.receipts).toHaveLength(1);
    const branchReply = firstInbox.receipts[0]!;
    expect(branchReply).toMatchObject({
      sink: "preview",
      status: "approved",
      request: { channelBinding: { channel: "fake", threadId: "private-preview" } },
    });
    const liveSession = await session(live, "live-recipient");
    await store((s) =>
      s.configureConsent(participant, liveSession, {
        enabled: true,
        timezone: "UTC",
        quietHours: null,
        budgetLimit: 5,
      }),
    );
    const configurationId = "fresh-live-weather";
    await post("/v1/runtime/activations/configure", {
      scope: owner.scope,
      actorId,
      configuration: {
        id: configurationId,
        sessionId: liveSession.sessionId,
        kind: "subscription",
        eventType: "weather.changed",
        nextWakeAt: null,
        intervalMs: null,
        input: "Send a private weather note.",
        priority: 1,
        enabled: true,
        compiledRoutine: "escalate",
        delivery: { urgency: "normal", quietHoursBehavior: "delay" },
      },
      policy: { allowModel: true, modelBudget: 5 },
    });
    // Let the immediate configuration scan finish before advancing time later. A clock
    // shift only moves existing alarms, so it cannot move a quiet poll armed after it.
    await expect
      .poll(async () => {
        const alarms = await post("/actor-agent", { scope: owner.scope, actorId, op: "alarms" });
        if (!Array.isArray(alarms)) throw new Error("expected activation alarms");
        return alarms.some(
          (alarm: string) => Number(alarm.split("@").at(-1)) > owner.clock.now() + 30_000,
        );
      })
      .toBe(true);
    const observed = async () =>
      rows(
        `SELECT d.timeline_id,d.dedupe_key,d.content_artifact_id,d.request->'reason' AS reason,
      d.request->'channelBinding'->>'threadId' AS thread,s.sink,a.causal_root,a.reason->>'eventId' AS observer_event
      FROM clockgrove.deliveries d JOIN clockgrove.delivery_sink_receipts s
          USING (tenant_id,world_id,timeline_id,actor_id,principal_id,dedupe_key)
      LEFT JOIN clockgrove.actor_activations a ON a.tenant_id=d.tenant_id AND a.world_id=d.world_id
        AND a.timeline_id=d.timeline_id AND a.actor_id=d.actor_id AND d.dedupe_key='activation:'||a.activation_id
      WHERE d.tenant_id=$1 AND d.world_id=$2 ORDER BY d.timeline_id,d.dedupe_key`,
        [scope.tenantId, scope.worldId],
      );
    const initial = await observed();
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({
      timeline_id: preview,
      sink: "preview",
      content_artifact_id: branchReply.request.contentArtifactId,
    });
    const previewActivity = () =>
      rows(
        `SELECT event_id,command_id,event_type FROM clockgrove.events
      WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 ORDER BY journal_position`,
        [scope.tenantId, scope.worldId, preview],
      );
    const intent = authoringIntent(
      common,
      "preview-rain-change",
      ["world.author.resources"],
      [rainSeed(2500)],
    );
    await withClient(owner.fixture.environment, async (db) => {
      const branches = authoringBranches(db);
      const promotion = promotionCase(
        db,
        branches,
        promotionCreator(author),
        scope,
        intent,
        catalog,
        "promote-observed-weather",
      );
      expectAppliedCommands(await promotion.apply(author), "world.environment.seed");
      const memoryAdvance = advanceCommand(
        owner.world,
        "before-preview-memory",
        8_700_000_000n,
        null,
        { maxInputs: 1024, maxEvents: 4096 },
      );
      expect(
        (
          await owner.submit(
            {
              ...memoryAdvance,
              target: { ...memoryAdvance.target, timelineId: cut.branchTimelineId },
            },
            { timelineId: preview },
          )
        ).status,
      ).toBe(200);
      await consumeFixtureMeal(owner, preview, "preview-memory", 8_700_000_000n);
      const perception = await owner.request(
        `/scene/perception-passes?${new URLSearchParams({ ...owner.scope, timelineId: preview })}`,
        null,
      );
      expect(perception.status).toBe(200);
      const memory = await rows(
        `SELECT c.timeline_id,c.actor_id,c.payload->>'sourceEventType' AS type,
        c.payload->>'sourceEventId' AS source FROM clockgrove.cognitive_events c
        JOIN clockgrove.events e ON e.tenant_id=c.tenant_id AND e.timeline_id=c.timeline_id
          AND e.event_id=c.payload->>'sourceEventId'
        WHERE c.event_type='EpisodeRecorded' AND c.actor_id='fixture.keeper'
          AND e.command_id='preview-memory' ORDER BY c.timeline_id`,
        [],
      );
      expect(memory).toEqual([
        {
          timeline_id: preview,
          actor_id: "fixture.keeper",
          type: "resource.consumed",
          source: expect.any(String),
        },
      ]);
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM clockgrove.cognitive_events
        WHERE timeline_id=$1 AND payload->>'sourceEventId'=$2`,
          [live, memory[0]!.source],
        ),
      ).toEqual([{ n: 0 }]);
      const branchEvents = await previewActivity();
      const plan = await promotion.review();
      if (!("operationsHash" in plan))
        throw new Error("expected original live weather confirmation: " + plan.status);
      expect(await observed()).toEqual(initial);
      const receipt = await promotion.confirm(plan.operationsHash);
      if (!("receipts" in receipt))
        throw new Error("expected a live promotion receipt: " + receipt.status);
      expect(receipt.canonicalEventIds).toHaveLength(1);
      const event = receipt.canonicalEventIds[0]!;
      const canonical = await rows(
        "SELECT coalesce(causation_id,event_id) AS root FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_id=$4 AND command_id=$5 AND event_type='weather.changed'",
        [scope.tenantId, scope.worldId, live, event, receipt.commandId],
      );
      expect(canonical).toHaveLength(1);
      expect(branchEvents).toContainEqual(
        expect.objectContaining({ event_type: "weather.changed" }),
      );
      expect(branchEvents).not.toContainEqual(expect.objectContaining({ event_id: event }));
      // The regular subscription reads the real journal on its quiet alarm, even if a post-commit hint is lost.
      await owner.clock.advance(61000);
      await expect
        .poll(async () => (await observed()).filter((row) => row.timeline_id === live), {
          timeout: 30000,
        })
        .toMatchObject([
          {
            timeline_id: live,
            thread: "live-recipient",
            sink: "fake",
            reason: { kind: "subscription", id: event },
            observer_event: event,
            causal_root: canonical[0]!.root,
          },
        ]);
      const delivered = await observed();
      expect(delivered).toHaveLength(2);
      expect(delivered.filter((row) => row.timeline_id === preview)).toEqual(initial);
      expect(delivered.find((row) => row.timeline_id === live)?.content_artifact_id).not.toBe(
        branchReply.request.contentArtifactId,
      );
      expect(
        await store((s) => s.resume(participant, branchSession, branchReply.request.dedupeKey)),
      ).toEqual(branchReply);
      expect(await promotion.confirm(plan.operationsHash)).toEqual(receipt);
      await owner.clock.advance(61000);
      expect(await observed()).toEqual(delivered);
      expect(await inbox()).toEqual(firstInbox);
      expect(await modelCalls()).toEqual([{ model_calls_admitted: 1 }]);
      expect(await previewActivity()).toEqual(branchEvents);
    });
    await expectHistoryReplayInert(owner);
  });
}, 120000);
