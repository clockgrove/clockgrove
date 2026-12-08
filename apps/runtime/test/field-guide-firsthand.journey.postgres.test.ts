import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeConversationSession } from "@clockgrove/contracts";
import { DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { advanceCommand, truthOf } from "./world-fixture.js";
import { writeFixtureGuide } from "./world-owner/field-guide-writer.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

import { recordWave6Observation } from "./world-owner/wave6-evidence.js";

const file = "apps/runtime/test/field-guide-firsthand.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "a kit verifies shared food advice and authors a distinct edition",
  () =>
    runNativeWorldOwnerProcess(file, elderKitPack, {
      prepare: async (fixture) => {
        await truthOf(fixture)(`
    UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition"]}';
    INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) SELECT DISTINCT tenant_id,'principal-outsider' FROM clockgrove.world_memberships;
    INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-kit','persona-kit',roles,grants,'{"version":1,"allowedCategories":["public_scene","conversation"]}',now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';
  `);
      },
    }),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "revises testimony from an empty dish visit and preserves both guide histories",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const elder = "fixture.companion",
          kit = "fixture.keeper",
          dish = "fixture.snack-dish";
        let seq = 0;
        const revision = async () =>
          BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
        const perceive = async () => {
          const result = await owner.request(
            `/scene/perception-passes?${new URLSearchParams(owner.scope)}`,
            null,
          );
          expect(result.status).toBe(200);
        };
        const advance = async (to: bigint) => {
          const result = await owner.submit(
            advanceCommand(owner.world, `firsthand-${++seq}`, to, await revision()),
          );
          expect(result.status).toBe(200);
          await perceive();
        };
        const command = async (type: string, payload: object) => {
          const input = {
            ...advanceCommand(owner.world, `firsthand-${++seq}`, 0n, await revision()),
            type,
            payload,
          };
          let result = await owner.submit(input);
          if (
            result.status === 409 &&
            JSON.stringify(result.body) === '{"error":"world_command_conflict","kind":"partition"}'
          )
            result = await owner.submit({
              ...input,
              expected: {
                ...input.expected,
                partitionRevision: await revision(),
              },
            });
          expect(result, JSON.stringify(result)).toMatchObject({ status: 200 });
          await perceive();
        };
        const move = async (actor: string, x: bigint, y: bigint) =>
          command("movement.start", {
            schemaVersion: 1,
            objectId: actor,
            destination: {
              kind: "pose",
              pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [x, y] },
            },
            unitsPerSecond: 1000n,
          });
        await command("resource.transfer", {
          schemaVersion: 1,
          fromObjectId: "fixture.household-food",
          toObjectId: dish,
          kind: "food",
          quantity: 3,
        });
        await move(elder, 30000n, 13000n);
        await advance(112n * 86_400_000n + 120_000n);
        await command("resource.consume", {
          schemaVersion: 1,
          consumerId: elder,
          objectId: dish,
          kind: "food",
          quantity: 1,
        });
        const event = async (actor: string, where: string) =>
          JSON.parse(
            await owner.sql(
              `SELECT json_build_object('id',event_id,'payload',payload)::text FROM clockgrove.cognitive_events WHERE actor_id='${actor}' AND ${where} ORDER BY actor_sequence DESC LIMIT 1`,
            ),
          );
        const belief = await event(
          elder,
          `event_type='BeliefRevised' AND payload->'proposition'->>'subject'='${dish}'`,
        );
        expect(belief.payload.provenance.acquisition).toBe("direct-perception");
        const meal = await event(
          elder,
          `event_type='EpisodeRecorded' AND payload->>'episodeId'='${belief.payload.episodeId}'`,
        );
        const write = async (actorId: string, text: string, cites: string[]) => {
          await writeFixtureGuide(
            owner,
            actorId,
            {
              guide: {
                title: "Food advice",
                audience: { kind: "actor", actorId },
                changes: { what: "My edition", why: "My own evidence" },
              },
              sentences: [
                { text, cites, confidence: 7500, limits: "Verify the dish before eating" },
              ],
            },
            DEFAULT_CONSOLIDATION_POLICY.cadenceMs,
          );
          return JSON.parse(
            await owner.sql(
              `SELECT row_to_json(v)::text FROM clockgrove.actor_document_versions v JOIN clockgrove.actor_documents d USING(tenant_id,document_id) WHERE d.actor_id='${actorId}' AND d.kind='field-guide' ORDER BY version DESC LIMIT 1`,
            ),
          );
        };
        const original = await write(elder, `Food in ${dish}.`, [meal.id, belief.id]);
        const session = async (actorId: string, credential: string) =>
          decodeConversationSession(
            (
              await owner.request(
                "/v1/runtime/conversations/create",
                { version: 1, ...owner.scope, actorId },
                credential,
              )
            ).body,
          ).sessionId;
        const elderSession = await session(elder, "local-reader-session"),
          kitSession = await session(kit, "outsider-session-token");
        const use = async (
          sessionId: string,
          credential: string,
          capability: string,
          input: object,
        ) => {
          const messageId = `guide-firsthand-${++seq}`;
          const response = await owner.request(
            "/v1/runtime/talk",
            {
              version: 1,
              ...owner.scope,
              sessionId,
              messageId,
              text: `fixture:use ${capability} ${JSON.stringify(input)}`,
            },
            credential,
          );
          expect(response.status).toBe(200);
          const result = JSON.parse(
            await owner.sql(
              `SELECT json_build_object('status',s.status,'result',s.capability_evidence->'result')::text FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING(tenant_id,run_id) WHERE r.input_message_id='${messageId}' AND s.kind='world_command_proposal'`,
            ),
          );
          expect(result.status, JSON.stringify(result)).toBe("succeeded");
          return result.result;
        };
        await use(elderSession, "local-reader-session", "subscription.create", {
          eventType: "ClockPolicyChanged",
          input: "Notice a clock policy change.",
        });
        const shared = await use(elderSession, "local-reader-session", "guide.share", {
          documentId: original.document_id,
          version: 1,
          audienceActorIds: [kit],
          recipientActorIds: [kit],
        });
        await use(kitSession, "outsider-session-token", "guide.read", {
          documentId: original.document_id,
          version: 1,
        });
        await command("world.weather.set", { schemaVersion: 2, rainIntensity: 0 });
        const heard = await event(
          kit,
          `event_type='BeliefRevised' AND payload->'proposition'->>'subject'='${dish}'`,
        );
        expect(heard.payload).toMatchObject({
          provenance: { acquisition: "testimony" },
          confidence: 75,
        });
        const reading = await event(
          kit,
          `event_type='EpisodeRecorded' AND payload->>'episodeId'='${heard.payload.episodeId}'`,
        );
        expect(reading.payload.provenance.sources).toContainEqual({
          kind: "event",
          id: shared.eventId,
          revision: expect.any(Number),
        });
        expect(reading.payload.guide).toEqual({
          documentId: original.document_id,
          version: 1,
          grantEventId: shared.eventId,
        });
        const physical = decodeCanonicalNode(
          JSON.parse(await owner.sql("SELECT document::text FROM clockgrove.partition_states")),
        ) as { state: { entities: { objectId: string; resource?: { quantity: number } }[] } };
        const remaining = physical.state.entities.find((e) => e.objectId === dish)!.resource!
          .quantity;
        await command("resource.consume", {
          schemaVersion: 1,
          consumerId: elder,
          objectId: dish,
          kind: "food",
          quantity: remaining,
        });
        await advance(113n * 86_400_000n + 120_000n);
        const citedDecision = JSON.parse(
          await owner.sql(
            `SELECT json_build_object('commandId',command_id,'draftIndex',draft_index)::text FROM clockgrove.decision_cognition_reads WHERE object_id='${kit}' AND document::text LIKE '%learned:${heard.payload.beliefId}@1%' ORDER BY simulation_time LIMIT 1`,
          ),
        );
        const why = await owner.request("/v1/runtime/why", {
          version: 1,
          ...owner.scope,
          commandId: citedDecision.commandId,
        });
        expect(why.status).toBe(200);
        const drafts = (why.body as { traces: { drafts: { selectedAction: unknown }[] } }).traces
          .drafts;
        expect(drafts[citedDecision.draftIndex]!.selectedAction).toEqual({
          kind: "seek-food",
          targetObjectId: dish,
        });
        const corrected = await event(
          kit,
          `event_type='BeliefRevised' AND payload->'proposition'->>'subject'='${dish}'`,
        );
        expect(corrected.payload).toMatchObject({
          beliefId: heard.payload.beliefId,
          previousRevisionId: heard.id,
          evidence: "contradicts",
          provenance: { acquisition: "direct-perception" },
          status: "contradicted",
          confidence: 0,
        });
        const visit = await event(
          kit,
          `event_type='EpisodeRecorded' AND payload->>'episodeId'='${corrected.payload.episodeId}'`,
        );
        expect(visit.payload.sourceEventType).toBe("movement.completed");
        const successor = await write(
          kit,
          "The elder advised food here, but my visit found the dish empty.",
          [reading.id, visit.id],
        );
        expect(successor.document_id).not.toBe(original.document_id);
        expect(successor.version).toBe(1);
        expect(successor.content).toContain(`[event:${reading.id}]`);
        expect(successor.content).toContain(`[event:${visit.id}]`);
        expect(
          JSON.parse(
            await owner.sql(
              `SELECT row_to_json(v)::text FROM clockgrove.actor_document_versions v WHERE document_id='${original.document_id}' AND version=1`,
            ),
          ),
        ).toEqual(original);
        const grant = await event(elder, "event_type='FieldGuideShared'");
        expect(grant.id).toBe(shared.eventId);
        const cited = Array.from(
          String(successor.content).matchAll(/\[event:([^\]]+)\]/g),
          (m) => m[1],
        );
        const newEditionSourceEventId = cited.find((id) => id === visit.id);
        expect(newEditionSourceEventId).toBe(visit.id);
        await recordWave6Observation("guideEdition", {
          file,
          fullName: "revises testimony from an empty dish visit and preserves both guide histories",
          evidence: {
            author: original.actor_id,
            recipient: successor.actor_id,
            originalVersion: reading.payload.guide.version,
            editionDocumentId: reading.payload.guide.documentId,
            grantEventId: grant.id,
            citedGrantEventId: reading.payload.guide.grantEventId,
            recipientEditionDocumentId: successor.document_id,
            testimonyEventId: reading.id,
            firsthandEventId: visit.id,
            newEditionSourceEventId,
          },
        });
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
