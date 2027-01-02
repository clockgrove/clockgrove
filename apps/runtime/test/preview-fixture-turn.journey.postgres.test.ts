// test-tier: 2
// test-seconds: 13
// test-claim: A declared private greeting charges each preview's real model allowance once and an
//   exhausted arm stops both physical steps.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  ArtifactAccessDeniedError,
  type ForkResult,
  PAIRED_FIXTURE_INPUT,
  PAIRED_FIXTURE_MODEL,
  pairedPreviewRunKey,
} from "@clockgrove/application";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeTalkReceipt,
  type PreviewPairHandles,
} from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { previewSeedProjection } from "@clockgrove/simulator";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../../../packages/simulator/test/cli/helpers.js";
import { rewriteFixture } from "../local/showcase.js";
import { sweepUsageWebhooks } from "../src/usage-webhooks.js";
import { testWorld, withClient } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { fundedPondFixture } from "./world-owner/funded-pond.js";
import {
  isNativeWorldOwnerChild,
  NATIVE_ARTIFACT_KEYRING,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-fixture-turn.journey.postgres.test.ts";
it("charges each authored fixture turn once and stops the physical pair at its first exhausted reservation", async () => {
  if (!isNativeWorldOwnerChild()) {
    const scratch = await temporaryDirectory();
    try {
      const base = await testWorld("fixture/reference+pond-stock");
      expect(base.source.dependencyArtifacts).toEqual([]);
      const source = rewriteFixture(
        { ...base.source, dependencyArtifacts: [] },
        {
          base: "fixture/reference",
          rewrites: {
            "actors/keeper.json": (resource) => {
              const actor = resource as { overrides: readonly unknown[] };
              return {
                ...actor,
                overrides: [
                  ...actor.overrides,
                  {
                    type: "clockgrove.conversation-mode",
                    version: 1,
                    state: { mode: "cognitive", scriptedLines: ["Authored keeper reply."] },
                  },
                ],
              };
            },
          },
        },
      );
      const preview = await previewSeedProjection(source, { sha256: async (b) => sha256Hex(b) });
      if (!preview.ok) throw new Error(preview.error.code);
      source.manifest.expectedSeedProjectionHash = preview.value.actual;
      for (const [path, bytes] of Object.entries({
        "manifest.json": encodeResource(source.manifest),
        ...Object.fromEntries(
          Object.entries(source.resources).map(([path, bytes]) => [`resources/${path}`, bytes]),
        ),
      })) {
        const target = join(scratch.path, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      return await runNativeWorldOwnerProcess(file, scratch.path);
    } finally {
      await scratch.dispose();
    }
  }
  const modelRequests: string[] = [];
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-command','runtime:usage-webhook'])),
      privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',(privacy_ceiling->'allowedCategories') || '["operator_evidence"]'::jsonb)
      WHERE timeline_id='${owner.scope.timelineId}' AND principal_id='principal-runtime'`);
      const created = await owner.request("/v1/runtime/previews/fork-pair", {
        version: 1,
        ...owner.scope,
        pairId: "fixture-greeting",
        modelCallLimit: 2,
      });
      expect(created, JSON.stringify(created)).toMatchObject({ status: 200 });
      const { controlTimelineId, previewTimelineId } = created.body as PreviewPairHandles;
      const cut = await owner.withSqlClient(
        async (db) =>
          (
            await db.query(
              `SELECT branch_timeline_id AS "branchTimelineId",manifest,manifest_hash AS "manifestHash",barrier_pause_ms AS "barrierPauseMs"
      FROM clockgrove.fork_manifests WHERE tenant_id=$1 AND branch_timeline_id=$2`,
              [owner.scope.tenantId, previewTimelineId],
            )
          ).rows[0] as ForkResult,
      );
      const { changeset, applyPond } = await fundedPondFixture(owner, "fixture-greeting", cut);
      await withClient(owner.fixture.environment, applyPond);
      const actorId = "fixture.keeper";
      const sessions = async (timelineId: string) => {
        await owner.sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,'${timelineId}',space_id,principal_id,'conversation-${timelineId}',persona_id,roles,grants,privacy_ceiling,statement_timestamp()
        FROM clockgrove.world_memberships WHERE timeline_id='${owner.scope.timelineId}' AND principal_id='principal-runtime'`);
        const callback = await owner.request("/v1/runtime/usage/webhook", {
          version: 1,
          ...owner.scope,
          timelineId,
          url: "https://callbacks.example/paired-usage",
        });
        expect(callback).toMatchObject({ status: 200, body: { signingSecret: null } });
        const opened = await owner.request("/v1/runtime/conversations/create", {
          version: 1,
          ...owner.scope,
          timelineId,
          actorId,
          channel: "fake",
          threadId: "paired-greeting",
        });
        expect(opened, JSON.stringify(opened)).toMatchObject({ status: 200 });
        return decodeConversationSession(opened.body);
      };
      const controlSession = await sessions(controlTimelineId);
      const controlSessionId = controlSession.sessionId;
      const { sessionId: previewSessionId } = await sessions(previewTimelineId);
      const independentSession = await owner.request("/v1/runtime/conversations/create", {
        version: 1,
        ...owner.scope,
        timelineId: controlTimelineId,
        actorId: "fixture.companion",
        channel: "fake",
        threadId: "independent-greeting",
      });
      expect(independentSession.status).toBe(200);
      const independent = await owner.request("/v1/runtime/talk", {
        version: 1,
        ...owner.scope,
        timelineId: controlTimelineId,
        sessionId: decodeConversationSession(independentSession.body).sessionId,
        messageId: "unrelated",
        text: "Hello",
      });
      expect(independent).toMatchObject({ status: 200 });
      expect(decodeTalkReceipt(independent.body).reply.serviceOutcome).toBeUndefined();
      const through = cut.manifest.forkSimulationTime;
      const fixtureTurn = { fixture: "greeting-v1", actorId, previewSessionId, controlSessionId };
      const run = (runId: string, extra = {}) =>
        owner.request("/v1/runtime/previews/fast-forward", {
          version: 1,
          ...owner.scope,
          changesetId: changeset.changesetId,
          controlTimelineId,
          previewTimelineId,
          runId,
          through,
          fixtureTurn,
          ...extra,
        });
      const balance = () =>
        owner.sql(`SELECT string_agg(model_calls_admitted::text,',' ORDER BY timeline_id='${controlTimelineId}')
      FROM clockgrove.timelines WHERE timeline_id IN ('${previewTimelineId}','${controlTimelineId}')`);
      expect(await balance()).toBe("0,1");
      expect(
        (
          await run("foreign", {
            fixtureTurn: {
              ...fixtureTurn,
              controlSessionId: previewSessionId,
              previewSessionId: controlSessionId,
            },
          })
        ).status,
      ).toBe(403);
      expect(await balance()).toBe("0,1");
      // A turn handed to the owner before a pause may reach its store after the pause commits.
      expect(await run("first", { action: "prepare" })).toMatchObject({
        status: 200,
        body: { state: "ready", controlVersion: 0 },
      });
      const principal = controlSession.participants[0]!;
      const key = pairedPreviewRunKey(
        {
          scope: decodeBrowserScope(owner.scope),
          runId: "first",
          controlTimelineId,
          previewTimelineId,
        },
        principal.principalId,
      );
      const messageId = "preview-fixture:" + key;
      const pending = {
        scope: controlSession.scope,
        sessionId: controlSessionId,
        messageId,
        text: PAIRED_FIXTURE_INPUT,
        previewFixtureRunKey: key,
      };
      expect(await run("first", { action: "pause", expectedControlVersion: 0 })).toMatchObject({
        status: 200,
        body: { state: "paused", controlVersion: 1 },
      });
      await withClient(owner.fixture.environment, async (client) => {
        const keyring = await WebCryptoKeyring.fromJson(NATIVE_ARTIFACT_KEYRING);
        const store = new PostgreSqlConversationStore(
          client,
          new PostgreSqlArtifactStore(client, { keyring }),
        );
        await expect(
          store.acceptTurn(
            {
              ...principal,
              tenantId: controlSession.scope.tenantId,
              privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
            },
            pending,
          ),
        ).rejects.toBeInstanceOf(ArtifactAccessDeniedError);
        const refs = await owner.withSqlClient((db) =>
          db.query(
            "SELECT count(*)::int AS n FROM clockgrove.artifact_references WHERE tenant_id=$1 AND artifact_id=ANY($2::text[])",
            [
              controlSession.scope.tenantId,
              [
                controlSessionId + ":inbound:" + messageId,
                controlSessionId + ":message:" + messageId,
              ],
            ],
          ),
        );
        expect(refs.rows).toEqual([{ n: 0 }]);
      });
      expect(await balance()).toBe("0,1");
      expect(await run("first", { action: "resume", expectedControlVersion: 1 })).toMatchObject({
        status: 200,
        body: { state: "ready", controlVersion: 2 },
      });
      // Crash the second actor after its SQL reservation, before it can save a reply.
      const fault = (phase: string | null) =>
        owner.request("/actor-agent", {
          scope: { ...owner.scope, timelineId: previewTimelineId },
          actorId,
          op: "fault",
          phase,
        });
      expect((await fault("model_running:fixture_admission")).status).toBe(200);
      const interrupted = await run("first");
      expect(interrupted).toEqual({ status: 503, body: { error: "turn_interrupted" } });
      expect(await balance()).toBe("1,2");
      const controlDeclaration = () =>
        owner.sql(`SELECT encode(string_agg(command_bytes,''::bytea ORDER BY command_id),'hex') FROM clockgrove.command_receipts
        WHERE command_id LIKE 'trusted:preview-control:%' AND target_address->>'timelineId'='${previewTimelineId}'`);
      const beforeRetry = await controlDeclaration();
      expect(beforeRetry.length).toBeGreaterThan(0);
      const declaredBytes = Buffer.from(beforeRetry, "hex").toString("utf8");
      for (const individual of [actorId, controlSessionId, previewSessionId])
        expect(declaredBytes).not.toContain(individual);
      expect(declaredBytes).toContain("greeting-v1");
      const success = await run("first");
      expect(await controlDeclaration()).toBe(beforeRetry);
      expect(success, JSON.stringify(success)).toMatchObject({
        status: 200,
        body: {
          stop: "horizon",
          modelCalls: 2,
          fixtureAdmission: { control: "admitted", preview: "admitted" },
        },
      });
      const first = success.body as {
        preview: { commandId: string };
        control: { commandId: string };
      };
      expect(
        await owner.request("/v1/runtime/previews/compare", {
          version: 1,
          ...owner.scope,
          runId: "first",
          changesetId: changeset.changesetId,
          previewTimelineId,
          controlTimelineId,
          through,
          section: "execution-evidence",
          previewCommandId: first.preview.commandId,
          controlCommandId: first.control.commandId,
        }),
      ).toMatchObject({
        status: 200,
        body: {
          authoringPreparation: { status: "unavailable" },
          simulationCostMicrousd: { status: "recorded", control: null, preview: null },
          simulatedEffects: { status: "recorded", control: 1, preview: 1 },
        },
      });
      expect(await run("first")).toEqual(success);
      expect(await balance()).toBe("1,2");
      expect((await fault(null)).status).toBe(200);
      const next = { previousRunId: "first" };
      const blocked = await run("second", next);
      expect(blocked, JSON.stringify(blocked)).toMatchObject({
        status: 200,
        body: {
          through,
          stop: "model_budget",
          modelCalls: 1,
          fixtureAdmission: { control: "preview_model_budget_exhausted", preview: "admitted" },
        },
      });
      expect(await run("second", next)).toEqual(blocked);
      const finalReply = async (timelineId: string, sessionId: string) => {
        const result = await owner.request("/v1/runtime/conversations/read", {
          version: 1,
          ...owner.scope,
          timelineId,
          sessionId,
        });
        expect(result.status).toBe(200);
        return decodeConversationTranscript(result.body).messages.at(-1);
      };
      expect(await finalReply(controlTimelineId, controlSessionId)).toMatchObject({
        serviceOutcome: "model_unavailable",
      });
      expect(await finalReply(previewTimelineId, previewSessionId)).toMatchObject({
        text: "[warm] Scripted fixture reply: you have said 2 things to me in this conversation.",
      });

      // Each admitted call has a scoped audit, including the independent control Talk.
      // The interrupted preview's retry and the exhausted control create no further audits.
      const auditRows = await owner.withSqlClient((db) =>
        db.query(
          `SELECT timeline_id, count(*)::int AS calls FROM clockgrove.inspector_accesses WHERE
         tenant_id=$1 AND world_id=$2 AND space_id=$3 AND principal_id=$4 AND
         subject='model-provider-credential' AND decision='deny' AND reason_code='preview_credential_denied'
         GROUP BY timeline_id ORDER BY timeline_id`,
          [owner.scope.tenantId, owner.scope.worldId, owner.scope.spaceId, principal.principalId],
        ),
      );
      expect(auditRows.rows).toEqual(
        [controlTimelineId, previewTimelineId]
          .sort()
          .map((timeline_id) => ({ timeline_id, calls: 2 })),
      );
      const sweep = () =>
        withClient(owner.fixture.environment, (db) =>
          sweepUsageWebhooks(db, {
            previewOnly: true,
            secret: () => {
              throw Error("preview sweep requested a signer");
            },
            fetch: async () => {
              throw Error("preview sweep requested a transport");
            },
          }),
        );
      expect(await sweep()).toEqual({ delivered: 2, failed: 0 });
      const callbacks = () =>
        owner.withSqlClient((db) =>
          db.query(
            `SELECT w.timeline_id,w.preview_receipt,w.delivered_through::text AS through,
          jsonb_build_object('sink','preview','messageId',w.webhook_id||':'||min(e.sequence)||':'||max(e.sequence),
          'eventIds',jsonb_agg(e.event_id ORDER BY e.sequence)) AS expected,
          max(e.sequence)::text AS last, bool_or(e.resource=$5 AND e.category='model_call') AS has_fixture
        FROM clockgrove.usage_webhooks w JOIN clockgrove.usage_events e
          USING(tenant_id,world_id,timeline_id,space_id)
        WHERE w.tenant_id=$1 AND w.world_id=$2 AND w.space_id=$3 AND w.timeline_id=ANY($4::text[])
        GROUP BY w.tenant_id,w.webhook_id,w.timeline_id,w.preview_receipt,w.delivered_through ORDER BY w.timeline_id`,
            [
              owner.scope.tenantId,
              owner.scope.worldId,
              owner.scope.spaceId,
              [controlTimelineId, previewTimelineId],
              PAIRED_FIXTURE_MODEL,
            ],
          ),
        );
      const receipts = (await callbacks()).rows as readonly { expected: unknown; last: string }[];
      expect(receipts).toHaveLength(2);
      for (const row of receipts) {
        expect(row).toMatchObject({
          has_fixture: true,
          preview_receipt: row.expected,
          through: row.last,
        });
      }
      expect(await run("second", next)).toEqual(blocked);
      expect(await sweep()).toEqual({ delivered: 0, failed: 0 });
      expect((await callbacks()).rows).toEqual(receipts);
      expect(modelRequests).toEqual([]);
      expect(await balance()).toBe("2,2");
      expect(await run("second", { ...next, action: "pause", expectedControlVersion: 0 })).toEqual({
        status: 409,
        body: { error: "branch_run_complete" },
      });
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:preview-step:%'`,
        ),
      ).toBe("2");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE preview_fixture_run_key IS NOT NULL AND phase='completed'`,
        ),
      ).toBe("4");
      expect(
        await owner.sql(
          `SELECT model_calls_admitted FROM clockgrove.timelines WHERE timeline_id='${owner.scope.timelineId}'`,
        ),
      ).toBe("0");
      await owner.sql(`UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
        WHERE timeline_id='${controlTimelineId}' AND principal_id='principal-runtime'`);
      expect((await run("second", next)).status).toBe(403);
      expect(await balance()).toBe("2,2");
    },
    {
      embeddingGateway: (req) => {
        modelRequests.push(new URL(req.url).pathname);
        return new Response(null, { status: 503 });
      },
    },
  );
}, 180_000);
