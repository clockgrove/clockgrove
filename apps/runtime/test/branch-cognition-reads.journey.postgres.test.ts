import { createHash } from "node:crypto";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import {
  type ContextInspection,
  type DecisionCognitionRevision,
  decodeBeliefRevised,
  decodeConversationSession,
  decodeEpisodeRecorded,
} from "@clockgrove/contracts";
import { beliefRevisionId, canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-cognition-reads.journey.postgres.test.ts";
const KEEPER = "fixture.keeper";
const FOOD = "Is the snack dish still full?";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const literal = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
const json = async <T>(owner: NativeWorldOwner, sql: string) =>
  JSON.parse(await owner.sql(`SELECT coalesce((${sql})::text, 'null')`)) as T;
type CognitiveRow = { eventId: string; payload: Record<string, unknown> };
type BeliefRow = CognitiveRow & { beliefId: string; revision: number };

it.skipIf(isNativeWorldOwnerChild())(
  "isolates live cognition across the public read paths",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference"),
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "reads each timeline's own revision and never brings branch memories into live",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const live = owner.scope.timelineId;
        const post = (timelineId: string, path: string, fields: object) =>
          owner.request(path, { version: 1, ...owner.scope, timelineId, ...fields });
        await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author',
          'runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","operator_evidence"]}'`);
        // The native memory-answers journey uses this same scenario boundary and explicit meal.
        const mealTime = 8_700_000_000n;
        const advanced = await owner.submit(
          advanceCommand(owner.world, "before-meal", mealTime, null, {
            maxInputs: 1024,
            maxEvents: 4096,
          }),
        );
        expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
        const eaten = await owner.submit({
          ...advanceCommand(
            owner.world,
            "meal",
            mealTime,
            BigInt(await owner.sql("SELECT revision::text FROM clockgrove.partition_states")),
          ),
          type: "resource.consume",
          payload: {
            schemaVersion: 1,
            objectId: "fixture.snack-dish",
            consumerId: KEEPER,
            kind: "food",
            quantity: 1,
          },
        });
        expect(eaten.status, JSON.stringify(eaten.body)).toBe(200);
        expect(
          (await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null))
            .body,
        ).toEqual({ settled: true });
        await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
        const base = await json<BeliefRow>(
          owner,
          `SELECT json_build_object('eventId',event_id,'beliefId',payload->>'beliefId',
          'revision',(payload->>'revision')::int,'payload',payload)
        FROM clockgrove.cognitive_events WHERE actor_id='${KEEPER}' AND event_type='BeliefRevised'
          AND payload->'proposition'->>'subject'='fixture.snack-dish'
        ORDER BY actor_sequence DESC LIMIT 1`,
        );
        const { branchTimelineId: branch } = await forkFixtureWorld(owner, "read-isolation");
        await owner.sql(`INSERT INTO clockgrove.world_memberships
        SELECT (jsonb_populate_record(m, jsonb_build_object('timeline_id','${branch}',
          'membership_id',membership_id || ':branch'))).*
        FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`);
        const branchSession = await post(branch, "/v1/runtime/conversations/create", {
          actorId: KEEPER,
        });
        expect(branchSession.status, JSON.stringify(branchSession.body)).toBe(200);
        const branchSessionId = decodeConversationSession(branchSession.body).sessionId;
        const revision = base.revision + 1;
        const revisionIds = new Map<string, string>();
        const episodeIds = new Map<string, string>();
        const perceptionIds = new Map<string, string>();
        const hashes = new Map<string, string>();
        const seed = async (timeline: string, from: string, id: string, payload: object) => {
          await owner.sql(`CREATE TEMP TABLE seeded AS SELECT * FROM clockgrove.cognitive_events
          WHERE event_id='${from}';
          UPDATE seeded SET timeline_id='${timeline}',event_id='${id}',payload=${literal(payload)},
          payload_hash='sha256:${sha256Hex(canonicalBytes(payload))}',
          actor_sequence=1+coalesce((SELECT max(actor_sequence) FROM clockgrove.cognitive_events
            WHERE timeline_id='${timeline}' AND actor_id='${KEEPER}'),0);
          INSERT INTO clockgrove.cognitive_events SELECT * FROM seeded; DROP TABLE seeded`);
        };
        const episode = await json<CognitiveRow>(
          owner,
          `SELECT json_build_object('eventId',event_id,'payload',payload) FROM clockgrove.cognitive_events
         WHERE event_id='${base.payload.episodeId}'`,
        );
        const originalPerception = (episode.payload.perceptionIds as string[])[0]!;
        const perception = await json<Record<string, unknown>>(
          owner,
          `SELECT payload FROM clockgrove.cognitive_events WHERE event_id='${originalPerception}'`,
        );
        // These are deliberately recorded read witnesses, not a branch-learning writer proof.
        const seedTimeline = async (timeline: string) => {
          const id = beliefRevisionId(base.beliefId, timeline, revision);
          const ep = `episode:${sha(timeline)}`;
          const seen = `perception:${sha(timeline)}`;
          revisionIds.set(timeline, id);
          episodeIds.set(timeline, ep);
          perceptionIds.set(timeline, seen);
          await seed(timeline, originalPerception, seen, { ...perception, perceptionId: seen });
          await seed(
            timeline,
            episode.eventId,
            ep,
            decodeEpisodeRecorded({
              ...episode.payload,
              episodeId: ep,
              perceptionIds: [seen],
              provenance: {
                ...(episode.payload.provenance as object),
                sources: [
                  { kind: "perception", id: seen, revision: perception.sourceRevision },
                  {
                    kind: "event",
                    id: episode.payload.sourceEventId,
                    revision: perception.sourceRevision,
                  },
                ],
              },
            }),
          );
          const payload = decodeBeliefRevised({
            ...base.payload,
            revision,
            previousRevisionId: base.eventId,
            episodeId: ep,
            confidence: timeline === live ? 7500 : 2500,
          });
          await seed(timeline, base.eventId, id, payload);
          await owner.sql(`INSERT INTO clockgrove.actor_beliefs
          SELECT (jsonb_populate_record(b,jsonb_build_object('timeline_id','${timeline}',
            'revision',${revision},'revision_event_id','${id}', 'confidence',${payload.confidence},
            'payload',${literal(payload)}))).* FROM clockgrove.actor_beliefs b
          WHERE timeline_id='${live}' AND belief_id='${base.beliefId}'
          ON CONFLICT (tenant_id,timeline_id,actor_id,belief_id)
          DO UPDATE SET revision=excluded.revision,revision_event_id=excluded.revision_event_id,
            confidence=excluded.confidence,payload=excluded.payload;
          INSERT INTO clockgrove.cognitive_search
            (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
             revision,epistemic,content,byte_length,source_hash,principal_id)
          SELECT tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
            revision,epistemic,content,byte_length,source_hash,principal_id
          FROM clockgrove.cognitive_search_journal WHERE event_id IN ('${id}','${ep}')
          ON CONFLICT DO NOTHING`);
          const hash = await owner.sql(
            `SELECT source_hash FROM clockgrove.cognitive_search WHERE event_id='${id}'`,
          );
          hashes.set(timeline, hash);
        };
        await seedTimeline(live);
        const why = await post(live, "/v1/runtime/why", { commandId: "meal" });
        expect(why.status).toBe(200);
        await seedTimeline(branch);
        for (const timeline of [branch, live]) {
          const created =
            timeline === branch
              ? branchSession
              : await post(timeline, "/v1/runtime/conversations/create", { actorId: KEEPER });
          expect(created.status, JSON.stringify(created.body)).toBe(200);
          const sessionId = decodeConversationSession(created.body).sessionId;
          expect(
            (await post(timeline, "/v1/runtime/talk", { sessionId, messageId: "food", text: FOOD }))
              .status,
          ).toBe(200);
          const result = await post(timeline, "/v1/runtime/context/inspect", {
            sessionId,
            turn: 1,
          });
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          if (timeline === branch)
            expect(
              (await post(live, "/v1/runtime/context/inspect", { sessionId, turn: 1 })).status,
            ).toBe(404);
          const { manifest, reassembledHash } = result.body as ContextInspection;
          expect(reassembledHash).toBe(manifest.manifestHash);
          const belief = manifest.entries.filter(
            (entry) => entry.source === "belief" && entry.sourceId === base.beliefId,
          );
          expect(
            belief.map((entry) => [entry.version, entry.sourceHash, entry.rule, entry.policyRule]),
          ).toEqual([[revision, hashes.get(timeline), "disclosure_withheld", "meal-beliefs"]]);
          const other = timeline === live ? branch : live;
          expect(JSON.stringify(result.body)).not.toContain(hashes.get(other));
          expect(JSON.stringify(result.body)).not.toContain(episodeIds.get(other));
          expect(JSON.stringify(result.body)).not.toContain(perceptionIds.get(other));
        }
        let decision: { commandId: string; draftIndex: number; document: unknown } | null = null;
        for (let step = 1; step <= 20 && decision === null; step++) {
          const commandId = `hungry-${step}`;
          expect(
            (
              await owner.submit(
                advanceCommand(owner.world, commandId, mealTime + BigInt(step) * 21_600_000n, null),
              )
            ).status,
          ).toBe(200);
          decision = await json(
            owner,
            `SELECT json_build_object('commandId',command_id,'draftIndex',draft_index,
          'document',document) FROM clockgrove.decision_cognition_reads
          WHERE command_id='${commandId}' AND object_id='${KEEPER}'
          AND document::text LIKE '%learned:${base.beliefId}@${revision}%' LIMIT 1`,
          );
        }
        if (decision === null) throw new Error("keeper did not read the seeded live belief");
        expect(revisionIds.get(live)).not.toBe(revisionIds.get(branch));
        expect(hashes.get(live)).not.toBe(hashes.get(branch));
        const decoded = decodeCanonicalNode(decision.document) as {
          reads: { ref: string; value: number }[];
        };
        const own = decoded.reads.filter(
          ({ ref }) => ref === `learned:${base.beliefId}@${revision}`,
        );
        expect(own).toHaveLength(1);
        expect(own[0]?.value).toBe(7500);
        expect(JSON.stringify(decision.document)).not.toContain(episodeIds.get(branch));
        const document = encodeCanonicalNode({ ...decoded, reads: own });
        await owner.sql(`CREATE TEMP TABLE recorded AS SELECT * FROM clockgrove.decision_cognition_reads
        WHERE command_id='${decision.commandId}' AND draft_index=${decision.draftIndex};
        UPDATE recorded SET document=${literal(document)},draft_index=1000;
        INSERT INTO clockgrove.decision_cognition_reads SELECT * FROM recorded;
        UPDATE recorded SET timeline_id='${branch}',draft_index=1001;
        INSERT INTO clockgrove.decision_cognition_reads SELECT * FROM recorded; DROP TABLE recorded`);
        for (const timeline of [live, branch]) {
          const result = await post(timeline, "/v1/runtime/decision-cognition", {
            commandId: decision.commandId,
            draftIndex: timeline === live ? 1000 : 1001,
          });
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          const revisions = (result.body as { revisions: DecisionCognitionRevision[] }).revisions;
          expect(revisions.map((r) => r.eventId)).toEqual([
            revisionIds.get(timeline),
            base.eventId,
          ]);
          expect(revisions[0]?.episode.episodeId).toBe(episodeIds.get(timeline));
          expect(revisions[0]?.episode.perceptions.map((p) => p.perceptionId)).toEqual([
            perceptionIds.get(timeline),
          ]);
        }
        expect(await post(live, "/v1/runtime/why", { commandId: "meal" })).toEqual(why);
        expect(
          (
            await post(live, "/v1/runtime/decision-cognition", {
              commandId: decision.commandId,
              draftIndex: 1001,
            })
          ).status,
        ).toBe(404);

        for (const deny of [
          "grants=array_remove(grants,'runtime:world-inspect')",
          'privacy_ceiling=jsonb_set(privacy_ceiling,\'{allowedCategories}\',\'["public_scene","private_cognition","conversation"]\')',
          "revoked_at=statement_timestamp()",
        ]) {
          await owner.sql(`UPDATE clockgrove.world_memberships b SET grants=l.grants,privacy_ceiling=l.privacy_ceiling
            FROM clockgrove.world_memberships l WHERE b.timeline_id='${branch}' AND l.timeline_id='${live}'
              AND b.principal_id='principal-runtime' AND l.principal_id=b.principal_id;
            UPDATE clockgrove.world_memberships SET ${deny}
              WHERE timeline_id='${branch}' AND principal_id='principal-runtime'`);
          const denied = await post(branch, "/v1/runtime/context/inspect", {
            sessionId: branchSessionId,
            turn: 1,
          });
          expect(denied.status).toBe(403);
        }
      },
      { ruleExecution: "on" },
    );
  },
  240_000,
);
