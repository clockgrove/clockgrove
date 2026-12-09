import { decodeForkRequest } from "@clockgrove/application";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlGovernedDelivery,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { commitPhysicalPromotion, reviewPhysicalPromotion } from "../src/transfer-promotion.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringIntent,
  enablePreviewInspection,
  rainSeed,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor, fixtureForkRequest } from "./world-owner/fork.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";
import {
  confirmPromotion,
  expectAppliedCommands,
  promotionRows,
} from "./world-owner/physical-promotion.js";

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
    const { cut, scope, author, catalog, common } = await authoringFixture(
      owner,
      forkRequest,
      funded,
    );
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
    const deliveryTarget = ({ scope, actorId, sessionId }: typeof branchSession) => ({
      scope,
      actorId,
      sessionId,
    });
    const inboxTarget = deliveryTarget(branchSession);
    const participant = {
      tenantId: scope.tenantId,
      ...branchSession.participants[0]!,
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    } as const;
    const store = <T>(run: (s: PostgreSqlGovernedDelivery) => Promise<T>) =>
      withClient(owner.fixture.environment, (db) => run(new PostgreSqlGovernedDelivery(db)));
    const inbox = () => store((port) => port.previewInbox(participant, inboxTarget, null));
    const firstInbox = await inbox();
    expect(firstInbox.receipts).toHaveLength(1);
    const branchReply = firstInbox.receipts[0]!;
    expect(branchReply).toMatchObject({
      sink: "preview",
      status: "approved",
      request: { channelBinding: { channel: "fake", threadId: "private-preview" } },
    });
    const liveSession = await session(live, "live-recipient");
    const liveTarget = deliveryTarget(liveSession);
    await store((s) =>
      s.configureConsent(participant, liveTarget, {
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
    const observed = async () =>
      (await rows(
        `SELECT d.timeline_id,d.dedupe_key,d.content_artifact_id,d.request->'reason' AS reason,
      d.request->'channelBinding'->>'threadId' AS thread,s.sink,a.causal_root,a.reason->>'eventId' AS observer_event
      FROM clockgrove.deliveries d JOIN clockgrove.delivery_sink_receipts s
          USING (tenant_id,world_id,timeline_id,actor_id,principal_id,dedupe_key)
      LEFT JOIN clockgrove.actor_activations a ON a.tenant_id=d.tenant_id AND a.world_id=d.world_id
        AND a.timeline_id=d.timeline_id AND a.actor_id=d.actor_id AND a.activation_id=d.request->'reason'->>'id'
      WHERE d.tenant_id=$1 AND d.world_id=$2 ORDER BY d.timeline_id,d.dedupe_key`,
        [scope.tenantId, scope.worldId],
      )) as {
        timeline_id: string;
        dedupe_key: string;
        content_artifact_id: string;
        reason: { kind: string; id: string };
        thread: string;
        sink: string;
        causal_root: string | null;
        observer_event: string | null;
      }[];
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
    const creator = constructTrustedExecutionContext({
      ...author,
      grants: [...author.grants, "runtime:world-command"],
    });
    const intent = authoringIntent(
      common,
      "preview-rain-change",
      ["world.author.resources"],
      [rainSeed(2500)],
      "Change rain for the live observer",
    );
    await withClient(owner.fixture.environment, async (db) => {
      const branches = authoringBranches(db);
      const applied = await applyBranchChangeset(db, branches, author, scope, intent, catalog);
      expectAppliedCommands(applied, "world.environment.seed");
      const branchEvents = await previewActivity();
      const args = [
        db,
        branches,
        creator,
        scope,
        intent,
        catalog,
        "promote-observed-weather",
      ] as const;
      const plan = await reviewPhysicalPromotion(...args, []);
      if (!("operationsHash" in plan))
        throw new Error("expected original live weather confirmation: " + plan.status);
      expect(await observed()).toEqual(initial);
      const confirmation = confirmPromotion(plan.operationsHash);
      const receipt = await commitPhysicalPromotion(...args, [], confirmation);
      if (!("receipts" in receipt))
        throw new Error("expected a live promotion receipt: " + receipt.status);
      expect(receipt.canonicalEventIds).toHaveLength(1);
      const event = receipt.canonicalEventIds[0]!;
      const canonical = (await rows(
        "SELECT coalesce(causation_id,event_id) AS root FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_id=$4 AND command_id=$5 AND event_type='weather.changed'",
        [scope.tenantId, scope.worldId, live, event, receipt.commandId],
      )) as { root: string }[];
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
            reason: { kind: "event" },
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
        await store((s) => s.resume(participant, inboxTarget, branchReply.request.dedupeKey)),
      ).toEqual(branchReply);
      expect(await commitPhysicalPromotion(...args, [], confirmation)).toEqual(receipt);
      await owner.clock.advance(61000);
      expect(await observed()).toEqual(delivered);
      expect(await inbox()).toEqual(firstInbox);
      expect(await modelCalls()).toEqual([{ model_calls_admitted: 1 }]);
      expect(await previewActivity()).toEqual(branchEvents);
    });
  });
}, 120000);
