import {
  beliefPolicyOf,
  perceptionPolicyOf,
  rebuildActorCognition,
  relationshipPolicyOf,
} from "@clockgrove/application";
import {
  type BeliefRevisedPayload,
  decodeOpaqueId,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlPerceptionStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import { earnElderGuideEditions } from "./world-owner/earned-field-guide.js";
import { openGuideTalk } from "./world-owner/guide-talk.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";
import { recordWave6Observation } from "./world-owner/wave6-evidence.js";

const file = "apps/runtime/test/field-guide-testimony.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "retains the kit’s attributed reading after revocation",
  () => runNativeWorldOwnerProcess(file, elderKitPack),
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "records Tell-weighted hearsay and the exact elder edition as system cognition",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const contrary = "Do not shelter in fixture.porch.";
        const { author, editions } = await earnElderGuideEditions(owner, contrary);
        const { open, use, recipient, kit, member } = await openGuideTalk(owner);
        const elder = await open(author, member);
        const reader = await open(kit, recipient);
        const documentId = await owner.sql(
          "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
        );
        const edition = { documentId, version: 1 };
        const policies = owner.world.birth.resources
          .filter((r) => r.kind === "policies")
          .map(({ id, version, bytes, path }) => ({
            id,
            version,
            value: decodeResource(bytes, path),
          }));
        const beliefPolicy = beliefPolicyOf(policies);
        const relationshipPolicy = relationshipPolicyOf(policies);
        const scope = [
          owner.scope.tenantId,
          owner.scope.worldId,
          owner.scope.timelineId,
          kit,
          author,
        ];
        const priorTrust = await owner.withSqlClient(
          async (client) =>
            (
              await client.query(
                `SELECT (payload->>'magnitude')::int AS magnitude,(payload->>'simulationTime')::float8 AS time FROM clockgrove.cognitive_events
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND event_type='RelationshipRevised'
       AND payload->>'fromActorId'=$4 AND payload->>'toActorId'=$5 AND payload->>'type'='trust' ORDER BY actor_sequence DESC LIMIT 1`,
                scope,
              )
            ).rows[0] as { magnitude: number; time: number } | undefined,
        );
        const learned = (subject = "fixture.den") =>
          owner.withSqlClient(
            async (client) =>
              (
                await client.query(
                  `SELECT b.event_id AS belief_event_id,b.principal_id,b.payload,e.event_id AS episode_id,e.payload AS episode,e.principal_id AS episode_writer
       FROM clockgrove.cognitive_events b JOIN clockgrove.cognitive_events e USING(tenant_id,world_id,timeline_id,actor_id)
       WHERE b.tenant_id=$1 AND b.world_id=$2 AND b.timeline_id=$3 AND b.actor_id=$4 AND b.event_type='BeliefRevised'
       AND b.payload->'proposition'->>'subject'=$5 AND b.payload->'proposition'->>'relation'='shelters'
       AND b.payload->'provenance'->>'acquisition'='testimony' AND e.event_type='EpisodeRecorded'
       AND b.payload->>'episodeId'=e.payload->>'episodeId' ORDER BY b.actor_sequence`,
                  [...scope.slice(0, 4), subject],
                )
              ).rows as {
                belief_event_id: string;
                payload: BeliefRevisedPayload;
                episode_id: string;
                episode: EpisodeRecordedPayload;
              }[],
          );
        expect(await learned()).toEqual([]);
        expect(
          await use(elder, "grant-edition", "guide.share", {
            ...edition,
            audienceActorIds: [kit],
            recipientActorIds: [kit],
          }),
        ).toMatchObject({ status: "succeeded" });
        const shareKey = await owner.sql(
          "SELECT payload->>'shareId' FROM clockgrove.cognitive_events WHERE event_type='FieldGuideShared'",
        );
        const grant = await owner.sql(
          "SELECT event_id FROM clockgrove.cognitive_events WHERE event_type='FieldGuideShared'",
        );
        expect(await learned()).toEqual([]);
        const admittedRead = await use(reader, "read-edition", "guide.read", edition);
        expect(admittedRead).toMatchObject({
          status: "succeeded",
          result: { ...edition, authorActorId: author },
        });
        const citation = await use(reader, "read-private-citation", "guide.read", {
          ...edition,
          citationOrdinal: 1,
        });
        expect(citation).toMatchObject({ status: "succeeded", result: { status: "withheld" } });
        const privateIds = Array.from(
          editions[0]!.matchAll(/\[event:([^\]]+)\]/gu),
          (match) => match[1]!,
        );
        expect(privateIds).toHaveLength(2);
        const readEvidence = JSON.stringify([admittedRead.result, citation.result]);
        const privateDisclosures = privateIds.filter((id) => readEvidence.includes(id)).length;
        expect(privateDisclosures).toBe(0);
        expect(await use(reader, "reread-edition", "guide.read", edition)).toMatchObject({
          status: "succeeded",
        });
        const revised = { documentId, version: 2 };
        expect(
          await use(elder, "share-contrary", "guide.share", {
            ...revised,
            audienceActorIds: [kit],
            recipientActorIds: [kit],
          }),
        ).toMatchObject({ status: "succeeded" });
        expect(await use(reader, "read-contrary", "guide.read", revised)).toMatchObject({
          status: "succeeded",
          result: { ...revised, sentences: [expect.objectContaining({ text: contrary })] },
        });
        const revision = BigInt(
          await owner.sql("SELECT revision FROM clockgrove.partition_states"),
        );
        const time = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
        expect(
          (
            await owner.submit(
              advanceCommand(owner.world, "after-guide-read", time + 1000n, revision),
            )
          ).status,
        ).toBe(200);
        expect(
          (
            await owner.request(
              `/scene/perception-passes?${new URLSearchParams(owner.scope)}`,
              null,
            )
          ).status,
        ).toBe(200);
        expect(await learned("fixture.porch")).toEqual([]);
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.guide_readings WHERE edition=2 AND state='processed' AND claims='[]'::jsonb",
          ),
        ).toBe("1");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.guide_readings WHERE edition=1 AND state='processed'",
          ),
        ).toBe("2");
        const testimony = await learned();
        expect(
          testimony,
          "a successful exact-version guide read should yield one kit-owned system belief and its reading episode",
        ).toHaveLength(1);
        const record = testimony[0]!;
        const system = `system:world:${owner.scope.worldId}`;
        expect(record).toMatchObject({
          principal_id: system,
          episode_writer: system,
          payload: {
            provenance: { ownerActorId: kit, acquisition: "testimony", epistemic: "hearsay" },
          },
          episode: {
            provenance: {
              ownerActorId: kit,
              sources: expect.arrayContaining([
                expect.objectContaining({ kind: "event", id: grant }),
              ]),
            },
          },
        });
        const trust =
          priorTrust === undefined
            ? relationshipPolicy.strangerTrust
            : Math.max(
                0,
                priorTrust.magnitude -
                  Math.floor(
                    (record.payload.simulationTime - priorTrust.time) /
                      relationshipPolicy.decayIntervalMs,
                  ) *
                    relationshipPolicy.types.trust.decay,
              );
        expect(record.payload.confidence).toBe(
          Math.floor((beliefPolicy.testimonyConfidence * trust) / 10000),
        );
        expect(
          await use(elder, "revoke-edition", "guide.revoke", { shareId: shareKey }),
        ).toMatchObject({ status: "succeeded" });
        expect(await use(reader, "after-withdrawal", "guide.read", edition)).toMatchObject({
          status: "failed",
        });
        const afterWithdrawal = await learned();
        expect(afterWithdrawal).toEqual(testimony);
        const withdrawal = await owner.withSqlClient(async (client) => {
          const result = await client.query(
            `SELECT revoke.event_id AS revocation_event_id,run.run_id AS denied_read_run_id,
                count(*) FILTER (WHERE step.status='succeeded')::integer AS reads_after_revocation
               FROM clockgrove.cognitive_events revoke
               JOIN clockgrove.agent_runs run ON run.tenant_id=revoke.tenant_id AND run.session_id=$3 AND run.input_message_id='after-withdrawal'
               JOIN clockgrove.run_steps step ON (step.tenant_id,step.session_id,step.run_id)=(run.tenant_id,run.session_id,run.run_id)
              WHERE revoke.tenant_id=$1 AND revoke.event_type='FieldGuideShareRevoked' AND revoke.payload->>'shareId'=$2
                AND step.kind='world_command_proposal' AND step.tool='guide.read'
              GROUP BY revoke.event_id,run.run_id`,
            [owner.scope.tenantId, shareKey, reader],
          );
          expect(result.rows).toHaveLength(1);
          return result.rows[0] as {
            revocation_event_id: string;
            denied_read_run_id: string;
            reads_after_revocation: number;
          };
        });
        expect(withdrawal.reads_after_revocation).toBe(0);
        const retained = afterWithdrawal[0]!;
        await recordWave6Observation("guideWithdrawal", {
          file,
          fullName: "records Tell-weighted hearsay and the exact elder edition as system cognition",
          evidence: {
            shareId: shareKey,
            editionDocumentId: (admittedRead.result as typeof edition).documentId,
            version: (admittedRead.result as typeof edition).version,
            grantEventId: grant,
            revocationEventId: withdrawal.revocation_event_id,
            deniedReadRunId: withdrawal.denied_read_run_id,
            retainedEpisodeId: retained.episode_id,
            retainedBeliefEventId: retained.belief_event_id,
            retainedGrantEventId: retained.episode.provenance.sources.find(
              (source) => source.kind === "event" && source.id === grant,
            )?.id,
            privateDisclosures,
            recipientReadsAfterRevocation: withdrawal.reads_after_revocation,
          },
        });
        const replayScope = {
          tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
          worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
          timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
          partitionId: decodeOpaqueId(
            await owner.sql("SELECT partition_id FROM clockgrove.partition_states"),
            "PartitionId",
          ),
        };
        const writer = {
          tenantId: replayScope.tenantId,
          principalId: decodeOpaqueId(system, "PrincipalId"),
          privacyCeiling: {
            version: 1 as const,
            allowedCategories: ["public_scene" as const, "private_cognition" as const],
          },
        };
        await withClient(
          owner.fixture.environment,
          async (client) => {
            const total = async (categories: readonly ("public_scene" | "private_cognition")[]) =>
              withClientTransaction(
                client,
                {
                  authorization: {
                    ...writer,
                    privacyCeiling: { version: 1, allowedCategories: categories },
                  },
                },
                async () => {
                  const result = await client.query(
                    "SELECT count(*)::int AS count FROM clockgrove.guide_readings",
                  );
                  return (result.rows[0] as { count: number }).count;
                },
              );
            expect(await total(["public_scene"])).toBe(0);
            expect(await total(["private_cognition"])).toBe(3);
          },
          owner.fixture.database,
          "clockgrove_runtime",
        );
        const through = BigInt(
          await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors"),
        );
        const rebuilt = await owner.withSqlClient((client) =>
          rebuildActorCognition(
            writer,
            replayScope,
            perceptionPolicyOf(policies)!,
            kit,
            through,
            perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), writer),
            beliefPolicy,
            relationshipPolicy,
          ),
        );
        expect(
          rebuilt.drafts
            .filter((d) => d.type === "EpisodeRecorded" && d.payload.sourceEventId === grant)
            .map((d) => d.payload),
        ).toEqual([record.episode]);
        expect(
          rebuilt.drafts
            .filter((d) => d.type === "BeliefRevised" && d.payload.episodeId === record.episode_id)
            .map((d) => d.payload),
        ).toEqual([record.payload]);
        // Component recovery fixture: replay 17 copies of the already accepted immutable
        // observation. These records test transaction boundaries, separate from Talk admissions.
        await owner.withSqlClient(async (client) => {
          const restored = await client.query(
            `
            INSERT INTO clockgrove.guide_readings(tenant_id,world_id,timeline_id,partition_id,space_id,actor_id,
              session_id,run_id,share_id,author_id,document_id,edition,share_sequence,source_revision,covered_sequence,simulation_time,claims,state)
            SELECT r.tenant_id,r.world_id,r.timeline_id,r.partition_id,r.space_id,r.actor_id,r.session_id,
              'fixture-restored-'||copy,r.share_id,r.author_id,r.document_id,r.edition,r.share_sequence,
              r.source_revision,r.covered_sequence,r.simulation_time,r.claims,'read'
            FROM (SELECT * FROM clockgrove.guide_readings WHERE share_id=$1 AND state='processed' ORDER BY reading_sequence LIMIT 1) r
            CROSS JOIN generate_series(1,17) copy RETURNING run_id`,
            [grant],
          );
          expect(restored.rows).toHaveLength(17);
        });
        await withClient(
          owner.fixture.environment,
          async (client) => {
            const store = new PostgreSqlPerceptionStore(client);
            const installed = {
              policy: perceptionPolicyOf(policies)!,
              beliefs: beliefPolicy,
              relationships: relationshipPolicy,
            };
            const drain = () =>
              store.recordGuideReadings(
                writer,
                replayScope,
                "after-guide-read",
                through - 1n,
                installed,
              );
            expect(await drain()).toEqual({ recorded: 0, full: true });
            expect(
              await owner.sql("SELECT count(*) FROM clockgrove.guide_readings WHERE state='read'"),
            ).toBe("1");
            expect(await drain()).toEqual({ recorded: 0, full: false });
            expect(
              await owner.sql("SELECT count(*) FROM clockgrove.guide_readings WHERE state='read'"),
            ).toBe("0");
          },
          owner.fixture.database,
        );
        expect(await learned()).toEqual(testimony);
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
