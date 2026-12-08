import {
  beliefPolicyOf,
  decodeCanonicalNode,
  perceptionPolicyOf,
  rebuildActorCognition,
  relationshipPolicyOf,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlArtifactStore } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { advanceCommand } from "./world-fixture.js";
import { openGuideTalk, prepareGuideReaders } from "./world-owner/guide-talk.js";
import { guideWorldCommands } from "./world-owner/guide-world-commands.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";
import { recordWave6Observation } from "./world-owner/wave6-evidence.js";
import { writeFieldGuideEdition } from "./world-owner/write-field-guide-edition.js";

const file = "apps/runtime/test/field-guide.journey.postgres.test.ts";
const title = "an elder earns and revises a private rain guide from her own shelter observations";
it.skipIf(isNativeWorldOwnerChild())(
  title,
  () => runNativeWorldOwnerProcess(file, elderKitPack, { prepare: prepareGuideReaders }),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "preserves the elder's first edition after contradictory shelter evidence",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const actorId = "fixture.companion";
        const state = decodeCanonicalNode(
          JSON.parse(await owner.sql("SELECT document::text FROM clockgrove.partition_states")),
        ) as { state: { lifecycle: { entries: unknown[] } } };
        expect(state.state.lifecycle.entries).toContainEqual(
          expect.objectContaining({ objectId: actorId, bornAt: 0n, stageIndex: 3 }),
        );
        const { perceive, command: submit, move } = guideWorldCommands(owner);
        let sequence = 0;
        const command = (type: string, payload: object) =>
          submit(`guide-command-${++sequence}`, type, payload);
        const moveToShelter = (y: bigint) =>
          move(`guide-command-${++sequence}`, actorId, [9000n, y]);
        await moveToShelter(18000n);
        await command("world.weather.set", { schemaVersion: 2, rainIntensity: 9000 });
        const editions: string[] = [];
        for (const [index, destination] of [
          [1, "fixture.den"],
          [2, "fixture.porch"],
          [3, "fixture.porch"],
        ] as const) {
          if (index === 2) {
            await command("object.retire", {
              schemaVersion: 1,
              objectId: "fixture.den",
              disposition: "discard",
            });
            await moveToShelter(10000n);
          }
          if (index === 3) await moveToShelter(10001n);
          expect(
            (
              await owner.submit(
                advanceCommand(
                  owner.world,
                  `guide-advance-${index}`,
                  112n * 86_400_000n + (index === 1 ? 120_000n : BigInt(index) * 300_000n),
                  BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states")),
                ),
              )
            ).status,
          ).toBe(200);
          await perceive();
          const evidence = JSON.parse(
            await owner.sql(
              `SELECT json_agg(json_build_object('id',event_id,'payload',payload) ORDER BY actor_sequence DESC) FROM clockgrove.cognitive_events WHERE actor_id='${actorId}' AND (event_type='EpisodeRecorded' AND payload->>'sourceEventType'='movement.completed' OR event_type='BeliefRevised' AND payload->'proposition'->>'relation'='shelters' AND payload->'proposition'->>'subject'='${destination}')`,
            ),
          ) as { id: string; payload: Record<string, unknown> }[];
          const belief = evidence.find(
            (item) =>
              (item.payload.proposition as { subject?: string } | undefined)?.subject ===
              destination,
          )!;
          if (index !== 3)
            expect(belief.payload.provenance).toMatchObject({
              ownerActorId: actorId,
              acquisition: "direct-perception",
            });
          const episode = evidence.find(
            (item) =>
              item.payload.episodeId === belief.payload.episodeId &&
              item.payload.sourceEventType === "movement.completed",
          )!;
          expect(episode.payload.participants).toContain(actorId);
          const proposal = {
            guide: {
              title: "Where to shelter in rain",
              audience: { kind: "actor" as const, actorId },
              changes: {
                what: index === 1 ? "First edition" : "Use the porch instead of the den",
                why:
                  index === 1
                    ? "Observed dry shelter"
                    : "The den was retired; the porch now shelters me",
              },
            },
            sentences: [
              {
                text:
                  index === 3 ? `Do not shelter in ${destination}.` : `Shelter in ${destination}.`,
                cites: [episode.id, belief.id],
                confidence: 7500,
                limits: "While this shelter remains available in rain",
              },
            ],
          };
          await writeFieldGuideEdition(owner, actorId, proposal, index);
          const content = await owner.sql(
            `SELECT content FROM clockgrove.actor_document_versions WHERE version=${index}`,
          );
          expect(content).toContain(
            `${index === 3 ? "Do not shelter" : "Shelter"} in ${destination}. [event:${episode.id}] [event:${belief.id}] Confidence: 7500/10000; limits: While this shelter remains available in rain`,
          );
          editions.push(content);
        }
        const { open, talk, use: useTool, member, recipient } = openGuideTalk(owner);
        const elderSession = await open(actorId, member);
        const kitSession = await open("fixture.keeper", recipient);
        let turn = 0;
        const use = (session: string, capability: string, input: object) =>
          useTool(session, `guide-tool-${++turn}`, capability, input);
        expect(
          await use(elderSession, "subscription.create", {
            eventType: "ClockPolicyChanged",
            input: "Notice a clock policy change.",
          }),
        ).toMatchObject({ status: "succeeded" });
        const documentId = await owner.sql(
          "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
        );
        const shareInput = {
          documentId,
          version: 1,
          audienceActorIds: ["fixture.keeper"],
          recipientActorIds: ["fixture.keeper"],
        };
        expect(
          await use(elderSession, "guide.share", {
            ...shareInput,
            recipientActorIds: ["fixture.dependent"],
          }),
        ).toMatchObject({ status: "failed", code: "invalid_input" });
        const shared = await use(elderSession, "guide.share", shareInput);
        expect(shared.status, JSON.stringify(shared)).toBe("succeeded");
        const read = await use(kitSession, "guide.read", { documentId, version: 1 });
        expect(read.status).toBe("succeeded");
        const sharedAdvice = "Shelter in fixture.den.";
        const inspectedGuidePrompt = async (messageId: string) => {
          await talk(kitSession, messageId, "What rain shelter advice has the elder shared?");
          const runId = await owner.sql(
            `SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id='${messageId}'`,
          );
          const prior = await owner.sql(
            "SELECT to_jsonb(m)::text FROM clockgrove.world_memberships m WHERE principal_id='principal-outsider'",
          );
          const rights = JSON.parse(prior);
          // Inspect the existing participant's saved prompt after the ordinary turn completes.
          await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect'),
            privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
            WHERE principal_id='principal-outsider'`);
          try {
            const inspection = await owner.request(
              "/v1/runtime/runs/inspect",
              { version: 1, ...owner.scope, runId },
              recipient,
            );
            expect(inspection.status).toBe(200);
            const raw = (inspection.body as { runs: { prompt: { text: string | null } }[] })
              .runs[0]!.prompt.text;
            if (raw === null) throw new Error("The participant could not inspect its saved prompt");
            return JSON.parse(raw) as {
              governed: unknown[];
              protected: unknown[];
              untrusted: { text: string }[];
            };
          } finally {
            await owner.withSqlClient((client) =>
              client.query(
                "UPDATE clockgrove.world_memberships SET grants=$1,privacy_ceiling=$2::jsonb WHERE principal_id='principal-outsider'",
                [rights.grants, JSON.stringify(rights.privacy_ceiling)],
              ),
            );
          }
        };
        const receivedPrompt = await inspectedGuidePrompt("kit-guide-understanding");
        expect(
          receivedPrompt.untrusted.some((entry) => entry.text.includes(sharedAdvice)),
          "the ordinary kit's saved untrusted inputs include the exact admitted elder advice",
        ).toBe(true);
        expect(JSON.stringify([receivedPrompt.governed, receivedPrompt.protected])).not.toContain(
          sharedAdvice,
        );
        await command("world.weather.set", { schemaVersion: 2, rainIntensity: 8000 });
        const testimonyQuery = `SELECT json_agg(json_build_object('principal',event.principal_id,'payload',event.payload))
          FROM clockgrove.cognitive_events event WHERE event.actor_id='fixture.keeper'
            AND event.event_type='BeliefRevised'
            AND event.payload->'provenance'->>'acquisition'='testimony'
            AND event.payload->'proposition'->>'subject'='fixture.den'`;
        const testimony = JSON.parse(await owner.sql(testimonyQuery));
        expect(testimony).toHaveLength(1);
        expect(testimony[0]).toMatchObject({
          principal: `system:world:${owner.scope.worldId}`,
          payload: {
            confidence: 375,
            proposition: { subject: "fixture.den", relation: "shelters", object: "fixture.keeper" },
            provenance: { acquisition: "testimony", epistemic: "hearsay" },
          },
        });
        const readingEpisode = JSON.parse(
          await owner.sql(`SELECT payload::text FROM clockgrove.cognitive_events
          WHERE actor_id='fixture.keeper' AND event_type='EpisodeRecorded' AND payload->>'sourceEventType'='guide.read' LIMIT 1`),
        );
        expect(readingEpisode.provenance.sources).toContainEqual({
          kind: "event",
          id: shared.result.eventId,
          revision: expect.any(Number),
        });
        expect(readingEpisode.guide).toEqual({
          documentId,
          version: 1,
          grantEventId: shared.result.eventId,
        });
        expect(JSON.stringify(read.result)).toContain("Shelter in fixture.den.");
        // Direct SQL calls must recheck both privacy layers even for existing participants.
        const projectedRead = `clockgrove.read_shared_field_guide('${owner.scope.tenantId}',
          '${owner.scope.worldId}', '${owner.scope.timelineId}', '${kitSession}',
          'fixture.keeper', '${documentId}', 1, NULL)`;
        await owner.sql(`BEGIN;
          SELECT set_config('app.tenant_id','${owner.scope.tenantId}',true);
          SELECT set_config('app.principal_id','principal-outsider',true);
          SELECT set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
          SET LOCAL ROLE clockgrove_runtime;
          DO $$ BEGIN
            IF ${projectedRead}->>'refused' IS DISTINCT FROM 'not_granted' THEN
              RAISE EXCEPTION 'shared guide bypassed runtime conversation ceiling';
            END IF;
          END $$;
          RESET ROLE;
          SELECT set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","conversation"]}',true);
          UPDATE clockgrove.world_memberships SET privacy_ceiling =
            '{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-outsider';
          SET LOCAL ROLE clockgrove_runtime;
          DO $$ BEGIN
            IF ${projectedRead}->>'refused' IS DISTINCT FROM 'not_granted' THEN
              RAISE EXCEPTION 'shared guide bypassed current membership conversation ceiling';
            END IF;
          END $$;
          ROLLBACK;`);
        expect(await use(kitSession, "guide.read", { documentId, version: 1 })).toMatchObject({
          status: "succeeded",
        });
        const sourceIds = JSON.parse(
          await owner.sql(
            "SELECT json_agg(event_id) FROM clockgrove.cognitive_events WHERE actor_id='fixture.companion' AND event_type IN ('EpisodeRecorded','BeliefRevised')",
          ),
        ) as string[];
        for (const id of sourceIds) {
          expect(JSON.stringify(read.result)).not.toContain(id);
          expect(JSON.stringify(receivedPrompt)).not.toContain(id);
        }
        const citation = await use(kitSession, "guide.read", {
          documentId,
          version: 1,
          citationOrdinal: 1,
        });
        expect(citation.status).toBe("succeeded");
        expect(JSON.stringify(citation.result)).toContain("withheld");
        for (const id of sourceIds) expect(JSON.stringify(citation.result)).not.toContain(id);
        expect(await use(kitSession, "guide.read", { documentId, version: 2 })).toMatchObject({
          status: "failed",
        });
        expect(
          await use(elderSession, "guide.revoke", { shareId: shared.result.shareId }),
        ).toMatchObject({ status: "succeeded" });
        const denied = await use(kitSession, "guide.read", { documentId, version: 1 });
        expect(denied.status).toBe("failed");
        expect(
          JSON.parse(
            await owner.sql(`
          SELECT json_agg(json_build_array(e.event_type,e.principal_id,r.status) ORDER BY e.actor_sequence)::text
          FROM clockgrove.cognitive_events e JOIN clockgrove.command_receipts r USING(tenant_id,command_id)
          WHERE e.event_type IN ('FieldGuideShared','FieldGuideShareRevoked')
        `),
          ),
        ).toEqual([
          ["FieldGuideShared", "principal-runtime", "committed"],
          ["FieldGuideShareRevoked", "principal-runtime", "committed"],
        ]);
        const withdrawnPrompt = await inspectedGuidePrompt("kit-guide-after-revocation");
        expect(withdrawnPrompt.untrusted.some((entry) => entry.text.includes(sharedAdvice))).toBe(
          false,
        );
        expect(JSON.parse(await owner.sql(testimonyQuery))).toEqual(testimony);
        const evidence = await owner.withSqlClient(async (client) => {
          const { rows } = await client.query(
            `SELECT episode.event_id AS "retainedEpisodeId", belief.event_id AS "retainedBeliefEventId",
               episode.payload->'guide'->>'grantEventId' AS "retainedGrantEventId",
               revoke.event_id AS "revocationEventId", run.run_id AS "deniedReadRunId",
               (SELECT count(*)::integer FROM clockgrove.run_steps step WHERE (step.tenant_id,step.run_id)=(run.tenant_id,run.run_id)
                 AND step.kind='world_command_proposal' AND step.tool='guide.read' AND step.status='succeeded') AS "recipientReadsAfterRevocation"
             FROM clockgrove.cognitive_events episode JOIN clockgrove.cognitive_events belief USING(tenant_id,world_id,timeline_id,actor_id)
             JOIN clockgrove.cognitive_events revoke USING(tenant_id,world_id,timeline_id)
             JOIN clockgrove.agent_runs run ON run.tenant_id=episode.tenant_id AND run.session_id=$1 AND run.run_id=$2
             WHERE episode.actor_id='fixture.keeper' AND episode.event_type='EpisodeRecorded' AND episode.payload->'guide'->>'grantEventId'=$3
               AND belief.event_type='BeliefRevised' AND belief.payload->>'episodeId'=episode.payload->>'episodeId'
               AND revoke.event_type='FieldGuideShareRevoked' AND revoke.payload->>'shareId'=$4`,
            [kitSession, denied.runId, shared.result.eventId, shared.result.shareId],
          );
          expect(rows).toHaveLength(1);
          return rows[0]!;
        });
        await recordWave6Observation("guideWithdrawal", {
          file,
          fullName: "preserves the elder's first edition after contradictory shelter evidence",
          evidence: {
            ...evidence,
            shareId: shared.result.shareId,
            editionDocumentId: read.result.documentId,
            version: read.result.version,
            grantEventId: shared.result.eventId,
            privateDisclosures: sourceIds.filter((id) =>
              JSON.stringify([read.result, citation.result]).includes(id),
            ).length,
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
          principalId: decodeOpaqueId(`system:world:${owner.scope.worldId}`, "PrincipalId"),
          privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
        };
        const policies = owner.world.birth.resources
          .filter((r) => r.kind === "policies")
          .map(({ id, version, bytes, path }) => ({
            id,
            version,
            value: decodeResource(bytes, path),
          }));
        const rebuilt = await owner.withSqlClient(async (client) =>
          rebuildActorCognition(
            writer,
            replayScope,
            perceptionPolicyOf(policies)!,
            "fixture.keeper",
            BigInt(await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors")),
            perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), writer),
            beliefPolicyOf(policies),
            relationshipPolicyOf(policies),
          ),
        );
        expect(
          rebuilt.drafts.find(
            (draft) =>
              draft.type === "EpisodeRecorded" &&
              draft.payload.sourceEventId === shared.result.eventId,
          )?.payload,
        ).toEqual(readingEpisode);
        expect(
          rebuilt.drafts.find(
            (draft) =>
              draft.type === "BeliefRevised" &&
              (draft.payload.proposition as { subject?: string }).subject === "fixture.den",
          )?.payload,
        ).toEqual(testimony[0].payload);
        const contraryShare = await use(elderSession, "guide.share", {
          ...shareInput,
          version: 3,
        });
        expect(contraryShare.status).toBe("succeeded");
        const contrary = await use(kitSession, "guide.read", { documentId, version: 3 });
        expect(contrary.status).toBe("succeeded");
        expect(JSON.stringify(contrary.result)).toContain("Do not shelter in fixture.porch.");
        await command("world.weather.set", { schemaVersion: 2, rainIntensity: 7000 });
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.cognitive_events WHERE actor_id='fixture.keeper' AND event_type='BeliefRevised' AND payload->'provenance'->>'acquisition'='testimony' AND payload->'proposition'->>'subject'='fixture.porch'",
          ),
        ).toBe("0");
        expect(editions[1]).toContain("Changed: Use the porch instead of the den");
        expect(
          await owner.sql("SELECT content FROM clockgrove.actor_document_versions WHERE version=1"),
        ).toBe(editions[0]);
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
