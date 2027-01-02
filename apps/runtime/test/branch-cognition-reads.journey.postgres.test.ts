// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 18
// test-claim: Public cognitive readers and live decisions isolate branch-private cognition
import * as app from "@clockgrove/application";
import * as contracts from "@clockgrove/contracts";
import * as kernel from "@clockgrove/kernel";
import * as db from "@clockgrove/persistence";
import { decodeResource, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { advanceCommand, connect, pureStep } from "./world-fixture.js";
import {
  consumeFixtureMeal,
  forkAsFixtureMember,
  forkFixtureWorld,
  prepareFixtureCognition,
} from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-cognition-reads.journey.postgres.test.ts";
const KEEPER = "fixture.keeper";
const FOOD = "Is the snack dish still full?";
const literal = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
const json = async <T>(owner: NativeWorldOwner, sql: string) =>
  JSON.parse(await owner.sql(`SELECT coalesce((${sql})::text, 'null')`)) as T;
type CognitiveRow = { eventId: string; payload: Record<string, unknown> };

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
        const mealTime = 8_700_000_000n;
        const base = await prepareFixtureCognition(owner);
        const relationshipId = `relationship:${"d".repeat(64)}`;
        const relationship = contracts.decodeRelationshipRevised({
          relationshipId,
          fromActorId: KEEPER,
          toActorId: "fixture.child",
          type: "trust",
          magnitude: 3000,
          revision: 1,
          previousRevisionId: null,
          cause: "evidence",
          evidence: { kind: "presence", perceptionId: "seen", sourceEventId: "source" },
          reinforcedAt: 1000,
          simulationTime: 1000,
          provenance: {
            ...contracts.decodeBeliefRevised(base.payload).provenance,
            sources: [
              { kind: "perception", id: "seen", revision: 1 },
              { kind: "event", id: "source", revision: 1 },
            ],
          },
        });
        const relationshipRevision = (timeline: string, revision: number) =>
          kernel.relationshipRevisionId(relationshipId, timeline, revision);
        const seedRelationship = async (timeline: string, revision: number, magnitude: number) => {
          const payload = {
            ...relationship,
            revision,
            magnitude,
            previousRevisionId: revision === 1 ? null : relationshipRevision(live, 1),
          };
          await owner.sql(`CREATE TEMP TABLE relationship_seed AS SELECT * FROM clockgrove.cognitive_events WHERE event_id='${base.eventId}';
            UPDATE relationship_seed SET timeline_id='${timeline}',event_id='${relationshipRevision(timeline, revision)}',
              event_type='RelationshipRevised',schema_version=1,payload=${literal(payload)},
              payload_hash='sha256:${kernel.sha256Hex(kernel.canonicalBytes(payload))}',
              actor_sequence=1+coalesce((SELECT max(actor_sequence) FROM clockgrove.cognitive_events WHERE timeline_id='${timeline}' AND actor_id='${KEEPER}'),0);
            INSERT INTO clockgrove.cognitive_events SELECT * FROM relationship_seed;
            INSERT INTO clockgrove.actor_relationships (tenant_id,world_id,timeline_id,actor_id,relationship_id,to_actor_id,relationship_type,revision,revision_event_id,magnitude,payload,principal_id)
              SELECT tenant_id,world_id,timeline_id,actor_id,'${relationshipId}','fixture.child','trust',${revision},event_id,${magnitude},payload,principal_id FROM relationship_seed
              ON CONFLICT (tenant_id,timeline_id,actor_id,relationship_id) DO UPDATE SET revision=excluded.revision,revision_event_id=excluded.revision_event_id,magnitude=excluded.magnitude,payload=excluded.payload;
            DROP TABLE relationship_seed`);
        };
        const seed = async (timeline: string, from: string, id: string, payload: object) => {
          await owner.sql(`CREATE TEMP TABLE seeded AS SELECT * FROM clockgrove.cognitive_events
          WHERE event_id='${from}';
          UPDATE seeded SET timeline_id='${timeline}',event_id='${id}',payload=${literal(payload)},
          payload_hash='sha256:${kernel.sha256Hex(kernel.canonicalBytes(payload))}',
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
        const originalEpisode = contracts.decodeEpisodeRecorded(episode.payload);
        const perception = await json<Record<string, unknown>>(
          owner,
          `SELECT payload FROM clockgrove.cognitive_events WHERE event_id='${originalPerception}'`,
        );
        await seedRelationship(live, 1, 3000);
        await seed(live, originalPerception, "perception:cut", {
          ...perception,
          perceptionId: "perception:cut",
        });
        await owner.sql(`INSERT INTO clockgrove.undo_lines(tenant_id,world_id,timeline_id)
          SELECT tenant_id,world_id,timeline_id FROM clockgrove.cognitive_events
          WHERE event_id='perception:cut' ON CONFLICT DO NOTHING`);
        // This turn needs one funded model call to retain a context manifest for inspection.
        const { branchTimelineId: branch } = await forkAsFixtureMember(owner, "read-isolation", {
          modelCallLimit: 1,
        });
        await owner.sql(`INSERT INTO clockgrove.world_memberships
        SELECT (jsonb_populate_record(m, jsonb_build_object('timeline_id','${branch}',
          'membership_id',membership_id || ':branch'))).*
        FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`);
        const branchSession = await post(branch, "/v1/runtime/conversations/create", {
          actorId: KEEPER,
        });
        expect(branchSession.status, JSON.stringify(branchSession.body)).toBe(200);
        const branchSessionId = contracts.decodeConversationSession(branchSession.body).sessionId;
        const revision = base.revision + 1;
        const revisionId = (timeline: string) =>
          kernel.beliefRevisionId(base.beliefId, timeline, revision);
        const episodeId = (timeline: string) => `episode:${timeline}`;
        const perceptionId = (timeline: string) => `perception:${timeline}`;
        const hashes = new Map<string, string>();
        // These are deliberately recorded read witnesses, not a branch-learning writer proof.
        const seedTimeline = async (timeline: string) => {
          const id = revisionId(timeline);
          const ep = episodeId(timeline);
          const seen = perceptionId(timeline);
          await seed(timeline, originalPerception, seen, { ...perception, perceptionId: seen });
          await seed(timeline, episode.eventId, ep, {
            ...originalEpisode,
            episodeId: ep,
            perceptionIds: [seen],
            provenance: {
              ...originalEpisode.provenance,
              sources: originalEpisode.provenance.sources.map((source) =>
                source.kind === "perception" ? { ...source, id: seen } : source,
              ),
            },
          });
          const payload = contracts.decodeBeliefRevised({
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
          hashes.set(
            timeline,
            await owner.sql(
              `SELECT source_hash FROM clockgrove.cognitive_search WHERE event_id='${id}'`,
            ),
          );
        };
        // Model take_back moving the last perception aside. The next live revision
        // reuses its sequence, but the branch fold must still start at revision 1.
        await owner.sql(`SET session_replication_role = replica;
          WITH gone AS (DELETE FROM clockgrove.cognitive_events WHERE event_id='perception:cut' RETURNING *)
          INSERT INTO clockgrove.taken_back_rows(tenant_id,world_id,timeline_id,store,held,line)
            SELECT tenant_id,world_id,timeline_id,'cognitive_events',to_jsonb(gone),0 FROM gone`);
        await seedRelationship(live, 2, 9000);
        await seedTimeline(live);
        const household = async (timelineId: string) => {
          const result = await owner.request("/v1/runtime/actors/household", {
            version: 1,
            ...owner.scope,
            timelineId,
            actorId: KEEPER,
          });
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          return (result.body as contracts.ActorHouseholdView).edges.filter(
            (edge) => edge.kind === "subjective" && edge.edgeId === relationshipId,
          );
        };
        expect(await household(branch)).toEqual([
          {
            kind: "subjective",
            edgeId: relationshipId,
            revisionEventId: relationshipRevision(live, 1),
            relationship,
          },
        ]);
        const liveHousehold = await household(live);
        expect(liveHousehold).toEqual([
          {
            kind: "subjective",
            edgeId: relationshipId,
            revisionEventId: relationshipRevision(live, 2),
            relationship: {
              ...relationship,
              revision: 2,
              magnitude: 9000,
              previousRevisionId: relationshipRevision(live, 1),
            },
          },
        ]);
        const client = connect(owner.fixture.environment);
        const scope = {
          ...contracts.decodeBrowserScope({ ...owner.scope, timelineId: branch }),
          partitionId: contracts.decodeOpaqueId(
            await owner.sql(
              `SELECT partition_id FROM clockgrove.partition_states WHERE timeline_id='${branch}' LIMIT 1`,
            ),
            "PartitionId",
          ),
        };
        const writer = {
          tenantId: scope.tenantId,
          principalId: contracts.decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
          privacyCeiling: {
            version: 1 as const,
            allowedCategories: ["private_cognition" as const, "public_scene" as const],
          },
        };
        try {
          const consolidation = new db.PostgreSqlConsolidationStore(client);
          const jobScope = { ...scope, actorId: KEEPER };
          const inherited = await consolidation.manifestSources(
            jobScope,
            512,
            Number.MAX_SAFE_INTEGER,
          );
          expect(inherited.items.find((item) => item.eventId === base.eventId)?.payloadHash).toBe(
            `sha256:${kernel.sha256Hex(kernel.canonicalBytes(base.payload))}`,
          );
          expect(inherited.items.some((item) => item.eventId === revisionId(live))).toBe(false);
          const payloads = await consolidation.payloads(jobScope, [base.eventId, revisionId(live)]);
          expect([...payloads.keys()]).toEqual([base.eventId]);
          const episodeDraft = {
            eventId: contracts.decodeOpaqueId(episode.eventId, "EventId"),
            actorId: KEEPER,
            type: "EpisodeRecorded" as const,
            schemaVersion: 2,
            simulationTime: BigInt(originalEpisode.simulationTime),
            privacyClass: "private_cognition" as const,
            payload: { ...originalEpisode },
            payloadHash:
              `sha256:${kernel.sha256Hex(kernel.canonicalBytes(originalEpisode))}` as const,
          };
          // Live has revised the edge since the fork: the branch still reads the revision at its cut.
          const history = await new db.PostgreSqlPerceptionStore(client).relationshipHistory(
            writer,
            scope,
            {
              actorIds: [],
              touched: [{ actorId: KEEPER, relationshipId }],
              from: Number(mealTime),
            },
          );
          expect(history).toEqual([{ timelineId: live, payload: relationship }]);
          expect(
            await new db.PostgreSqlPerceptionStore(client).proposeEpisode(writer, scope, {
              commandId: "meal",
              draft: episodeDraft,
            }),
          ).toEqual({ status: "linked", episodeId: episode.eventId });
        } finally {
          await client.close();
        }
        await seedRelationship(branch, 2, 5000);
        expect((await household(branch))[0]).toEqual({
          kind: "subjective",
          edgeId: relationshipId,
          revisionEventId: relationshipRevision(branch, 2),
          relationship: {
            ...relationship,
            revision: 2,
            magnitude: 5000,
            previousRevisionId: relationshipRevision(live, 1),
          },
        });
        expect(await household(live)).toEqual(liveHousehold);
        const why = await post(live, "/v1/runtime/why", { commandId: "meal" });
        expect(why.status).toBe(200);
        const consolidationClient = connect(owner.fixture.environment);
        try {
          const consolidation = new db.PostgreSqlConsolidationStore(consolidationClient);
          const liveScope = { ...scope, timelineId: live, actorId: KEEPER };
          const ids = [
            base.eventId,
            revisionId(live),
            episodeId(live),
            revisionId(branch),
            episodeId(branch),
          ];
          const before = await consolidation.manifestSources(
            liveScope,
            512,
            Number.MAX_SAFE_INTEGER,
          );
          const payloads = await consolidation.payloads(liveScope, ids);
          expect([...payloads.keys()].sort()).toEqual(
            [base.eventId, revisionId(live), episodeId(live)].sort(),
          );
          expect(payloads.get(revisionId(live))?.payload).toEqual({
            ...base.payload,
            revision,
            previousRevisionId: base.eventId,
            episodeId: episodeId(live),
            confidence: 7500,
          });
          expect(payloads.get(episodeId(live))?.payload).toEqual({
            ...originalEpisode,
            episodeId: episodeId(live),
            perceptionIds: [perceptionId(live)],
            provenance: {
              ...originalEpisode.provenance,
              sources: originalEpisode.provenance.sources.map((source) =>
                source.kind === "perception" ? { ...source, id: perceptionId(live) } : source,
              ),
            },
          });
          await seedTimeline(branch);
          expect(
            await consolidation.manifestSources(liveScope, 512, Number.MAX_SAFE_INTEGER),
          ).toEqual(before);
          expect(await consolidation.payloads(liveScope, ids)).toEqual(payloads);
        } finally {
          await consolidationClient.close();
        }
        for (const timeline of [branch, live]) {
          const created =
            timeline === branch
              ? branchSession
              : await post(timeline, "/v1/runtime/conversations/create", { actorId: KEEPER });
          expect(created.status, JSON.stringify(created.body)).toBe(200);
          const sessionId = contracts.decodeConversationSession(created.body).sessionId;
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
          const { manifest, reassembledHash } = result.body as contracts.ContextInspection;
          expect(reassembledHash).toBe(manifest.manifestHash);
          const belief = manifest.entries.filter(
            (entry) => entry.source === "belief" && entry.sourceId === base.beliefId,
          );
          expect(
            belief.map((entry) => [entry.version, entry.sourceHash, entry.rule, entry.policyRule]),
          ).toEqual([[revision, hashes.get(timeline), "disclosure_withheld", "meal-beliefs"]]);
          const other = timeline === live ? branch : live;
          expect(JSON.stringify(result.body)).not.toContain(hashes.get(other));
          expect(JSON.stringify(result.body)).not.toContain(episodeId(other));
          expect(JSON.stringify(result.body)).not.toContain(perceptionId(other));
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
        expect(revisionId(live)).not.toBe(revisionId(branch));
        expect(hashes.get(live)).not.toBe(hashes.get(branch));
        const decoded = app.decodeCanonicalNode(decision.document) as {
          reads: { ref: string; value: number }[];
        };
        const own = decoded.reads.filter(
          ({ ref }) => ref === `learned:${base.beliefId}@${revision}`,
        );
        expect(own).toHaveLength(1);
        expect(own[0]?.value).toBe(7500);
        expect(JSON.stringify(decision.document)).not.toContain(episodeId(branch));
        const document = app.encodeCanonicalNode({ ...decoded, reads: own });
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
          const revisions = (result.body as { revisions: contracts.DecisionCognitionRevision[] })
            .revisions;
          expect(revisions.map((r) => r.eventId)).toEqual([revisionId(timeline), base.eventId]);
          expect(revisions[0]?.episode.episodeId).toBe(episodeId(timeline));
          expect(revisions[0]?.episode.perceptions.map((p) => p.perceptionId)).toEqual([
            perceptionId(timeline),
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
          expect(
            (await post(branch, "/v1/runtime/actors/household", { actorId: KEEPER })).status,
          ).toBe(deny.startsWith("privacy_ceiling") ? 200 : 403);
        }
      },
      { ruleExecution: "on" },
    );
  },
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "learns only on the preview branch and replays its decisions",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const liveScope = contracts.decodeBrowserScope(owner.scope);
        const live = liveScope.timelineId;
        const json = async (sql: string) => JSON.parse((await owner.sql(sql)) || "null");
        const settle = async (timelineId: string) => {
          const query = new URLSearchParams({ ...liveScope, timelineId });
          expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
            settled: true,
          });
          await owner.request(`/scene/perception-passes?${query}`, null);
        };
        const at = 8_700_000_000n;
        const before = await prepareFixtureCognition(owner, "learning-fork-meal", at);
        const belief = async (timelineId: string) =>
          json(
            `SELECT json_build_object('eventId',revision_event_id,'beliefId',belief_id,'revision',revision,'payload',payload) FROM clockgrove.actor_beliefs WHERE timeline_id='${timelineId}' AND actor_id='${KEEPER}' AND payload->'proposition'->>'subject'='fixture.snack-dish'`,
          );
        const { branchTimelineId: branch, manifest } = await forkFixtureWorld(
          owner,
          "ordinary-learning",
        );
        await owner.sql(
          `INSERT INTO clockgrove.world_memberships SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${branch}','membership_id',membership_id || ':learning'))).* FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`,
        );
        const opened = await owner.request("/v1/runtime/conversations/create", {
          version: 1,
          ...liveScope,
          timelineId: branch,
          actorId: KEEPER,
        });
        expect(opened.status, JSON.stringify(opened.body)).toBe(200);
        await consumeFixtureMeal(owner, branch, "learning-branch-meal", at);
        await settle(branch);
        const learned = await belief(branch);
        expect(learned.beliefId).toBe(before.beliefId);
        expect(learned.revision).toBe(before.revision + 1);
        expect(learned.eventId).toBe(
          kernel.beliefRevisionId(before.beliefId, branch, learned.revision),
        );
        expect(learned.payload.previousRevisionId).toBe(before.eventId);
        expect(before.payload.confidence).toBe(7500);
        expect(learned.payload.confidence).toBe(8500);
        expect(await belief(live)).toEqual(before);
        const pack = owner.world.source.manifest as ValidatedWorldPack;
        const resources = pack.policies.map(({ id, version, path }) => ({
          id,
          version,
          value: decodeResource(owner.world.source.resources[path]!, path),
        }));
        const policy = app.beliefPolicyOf(resources)!;
        const client = connect(owner.fixture.environment);
        const writer = {
          tenantId: liveScope.tenantId,
          principalId: contracts.decodeOpaqueId(
            `system:world:${owner.scope.worldId}`,
            "PrincipalId",
          ),
          privacyCeiling: {
            version: 1 as const,
            allowedCategories: ["public_scene" as const, "private_cognition" as const],
          },
        };
        for (const [timelineId, held] of [
          [live, before],
          [branch, learned],
        ] as const) {
          let found = null;
          for (let step = 1; step <= 20 && found === null; step++) {
            const prior = await new db.PostgreSqlWorldOwnerReader(client).hydrate(writer, {
              ...liveScope,
              timelineId,
            });
            const learnedInput = await db.readTimelineLearnedCognition(
              client,
              writer,
              { ...liveScope, timelineId },
              app.perceptionPolicyOf(resources)!.actors,
            );
            if (learnedInput === "malformed-row") throw new Error("malformed learned input");
            const due = BigInt(
              await owner.sql(
                `SELECT min(due_at) FROM clockgrove.partition_schedules WHERE timeline_id='${timelineId}' AND kind='world.decision' AND status='pending' AND item::text LIKE '%${KEEPER}%'`,
              ),
            );
            const input = advanceCommand(owner.world, `hungry-${timelineId}-${step}`, due, null);
            const command = { ...input, target: { ...input.target, timelineId } };
            const committed = await owner.submit(command, { timelineId });
            expect(committed.status, JSON.stringify(committed.body)).toBe(200);
            await settle(timelineId);
            const result = pureStep(
              owner.world,
              {
                state: prior.document.state,
                schedules: kernel.createScheduleQueue(prior.document.schedules),
                random: prior.document.randomState,
              },
              command,
              command,
              undefined,
              kernel.worldLearnedCognition(
                app.perceptionPolicyOf(resources)!.actors,
                learnedInput.beliefs,
                learnedInput.episodes,
                policy,
              ),
            );
            expect(
              app.encodeCanonicalNode(
                result.decisionDrafts.filter((draft) => draft.kind === "routine"),
              ),
            ).toEqual(
              await json(
                `SELECT result->'projectionDelta'->'decisionTraces'->'drafts' FROM clockgrove.command_receipts WHERE command_id='${command.commandId}'`,
              ),
            );
            found = await json(
              `SELECT json_build_object('document',document,'commandId',command_id,'draftIndex',draft_index) FROM clockgrove.decision_cognition_reads WHERE timeline_id='${timelineId}' AND object_id='${KEEPER}' AND document::text LIKE '%learned:${held.beliefId}@${held.revision}%' LIMIT 1`,
            );
          }
          expect(found).not.toBeNull();
          const trace = app.decodeCanonicalNode(
            await json(
              `SELECT result->'projectionDelta'->'decisionTraces'->'drafts' FROM clockgrove.command_receipts WHERE command_id='${found.commandId}'`,
            ),
          ) as {
            decision: { selectedAction: unknown; candidates: unknown; beliefRefs: string[] };
          }[];
          expect(trace[found.draftIndex]!.decision.selectedAction).toEqual({
            kind: "seek-food",
            targetObjectId: "fixture.snack-dish",
          });
          expect(trace[found.draftIndex]!.decision.candidates).toContainEqual(
            expect.objectContaining({
              action: { kind: "seek-food", targetObjectId: "fixture.snack-dish" },
              features: expect.objectContaining({
                expectation: BigInt(Number(held.payload.confidence)),
              }),
            }),
          );
          const inspected = await owner.request("/v1/runtime/decision-cognition", {
            version: 1,
            ...liveScope,
            timelineId,
            commandId: found.commandId,
            draftIndex: found.draftIndex,
          });
          expect(inspected.status, JSON.stringify(inspected.body)).toBe(200);
          expect(
            (inspected.body as { revisions: { eventId: string }[] }).revisions.map(
              (revision) => revision.eventId,
            ),
          ).toContain(held.eventId);
          expect(JSON.stringify(found.document)).toContain(
            `learned:${held.beliefId}@${held.revision}`,
          );
        }
        expect(await belief(live)).toEqual(before);
        expect(
          await owner.sql(`SELECT count(*) FROM clockgrove.events WHERE timeline_id='${live}'
          AND partition_sequence > ${manifest.partitionHeads[0]!.headSequence} AND event_type='resource.consumed'
          AND payload::text LIKE '%${KEEPER}%' AND payload::text LIKE '%fixture.snack-dish%'`),
        ).toBe("0");
        try {
          const scope = {
            ...liveScope,
            timelineId: branch,
            partitionId: contracts.decodeOpaqueId(
              await owner.sql(
                `SELECT partition_id FROM clockgrove.partition_states WHERE timeline_id='${branch}'`,
              ),
              "PartitionId",
            ),
          };
          const artifacts = new db.PostgreSqlArtifactStore(client);
          const rebuilt = await app.rebuildActorCognition(
            writer,
            scope,
            app.perceptionPolicyOf(resources)!,
            KEEPER,
            BigInt(
              await owner.sql(
                `SELECT covered_sequence FROM clockgrove.perception_cursors WHERE timeline_id='${branch}'`,
              ),
            ),
            perceptionReplayPorts(client, artifacts, writer),
            app.beliefPolicyOf(resources),
          );
          const actual = await json(
            `SELECT json_agg(json_build_array(event_id,event_type,payload_hash,payload) ORDER BY actor_sequence) FROM clockgrove.cognitive_events WHERE timeline_id='${branch}' AND actor_id='${KEEPER}' AND event_type <> 'RelationshipRevised'`,
          );
          const inheritedIds = new Set(
            (await new db.PostgreSqlBranchTimelines(client, {
              artifacts,
              decodeResource,
            }).cognitionBaseline(writer, scope, KEEPER))!.drafts.map((draft) => draft.eventId),
          );
          expect(
            rebuilt.drafts
              .filter(
                (draft) => !inheritedIds.has(draft.eventId) && draft.type !== "RelationshipRevised",
              )
              .map((draft) => [draft.eventId, draft.type, draft.payloadHash, draft.payload]),
          ).toEqual(actual);
        } finally {
          await client.close();
        }
      },
      { ruleExecution: "on" },
    );
  },
  240_000,
);
