// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Death policy preserves provenance, excludes unauthorized cited-episode reads and
//   reassembly, controls private memory access and stops actor retrieval and consolidation
import {
  assembleContext,
  CONTEXT_TOKEN_BUDGET,
  decodeForkRequest,
  estimateTokens,
  executeWorldCommand,
  failConsolidation,
  openConsolidation,
  replayConsolidation,
  runConsolidation,
  runConsolidationStep,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import {
  PostgreSqlActorDocuments,
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlContextManifests,
  PostgreSqlConversationStore,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { catchUpDeath } from "../src/perceptions.js";
import { trustedTestContext } from "./trusted-context.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  fixtureConsolidation,
  packWorld,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("death retains private provenance while policy controls historical participant access and stops retrieval and consolidation", async () => {
  const verifyPolicy = async (privateMemories: "retain" | "inaccessible") => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const original = await testWorld("fixture/reference");
      const policy = encodeResource({
        type: "clockgrove.death-policy",
        schemaVersion: 1,
        privateMemories,
      });
      const manifest = original.source.manifest as { policies: readonly unknown[] };
      const built = await packWorld({
        ...original.source,
        manifest: {
          ...manifest,
          policies: [
            ...manifest.policies,
            {
              id: "fixture.death",
              version: 1,
              path: "policies/death.json",
              sha256: await sha256Hex(policy),
            },
          ],
        },
        resources: { ...original.source.resources, "policies/death.json": policy },
      });
      if (built.behavior === null) throw new Error("missing behavior");
      const world = { ...built, behavior: built.behavior };
      const provisioned = await provisionTestWorld(fixture, world, "principal-death-memory");
      const sql = truthOf(fixture);
      const { tenantId, worldId, timelineId } = world.birth.world;
      const { partitionId, spaceId } = provisioned.partition.route;
      const content = "My private memory of the blue gate.";
      const actorId = "fixture.keeper";
      const lookup = [tenantId, "memory-session", "blue gate", <T>(rows: T) => rows] as const;
      const pageOptions = { limit: 1, signingKey: new Uint8Array(32) };
      if (privateMemories === "inaccessible") {
        expect(
          await sql(`SET enable_seqscan=off; EXPLAIN (COSTS OFF) SELECT 1 FROM clockgrove.events
          WHERE tenant_id='${tenantId}' AND world_id='${worldId}' AND timeline_id='${timelineId}'
            AND event_type='lifecycle.died' AND payload->>'lifecycleActorId'='${actorId}'`),
        ).toContain("events_lifecycle_death");
        expect(
          await sql(`SET enable_seqscan=off; EXPLAIN (COSTS OFF) SELECT 1 FROM clockgrove.partition_state_rows
          WHERE tenant_id='${tenantId}' AND timeline_id='${timelineId}' AND partition_id='${partitionId}'
            AND collection='thing' AND row_key='${actorId}'`),
        ).toMatch(/partition_state_rows_pkey[\s\S]*row_key = /u);
      }
      const system = {
        tenantId: decodeOpaqueId(tenantId, "TenantId"),
        principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
        privacyCeiling: decodePrivacyCeiling({
          version: 1,
          allowedCategories: ["public_scene", "conversation", "private_cognition"],
        }),
      };
      const participant = {
        ...provisioned.authorization,
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["conversation"] }),
      };
      // The participant reads the actor only while it is a member of the session's space (issue 1236).
      await sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${tenantId}','${worldId}','${timelineId}','${spaceId}','${participant.principalId}',
        'memory-member','memory-persona','{}',ARRAY['runtime:world-author','runtime:world-inspect','runtime:world-command'],
        '${JSON.stringify(system.privacyCeiling)}',statement_timestamp())`);
      await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
        VALUES ('${tenantId}','memory-session','principal-death-memory','memory-persona');
        INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
        VALUES ('${tenantId}','memory-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','${actorId}','cognitive')`);
      const scope = { tenantId, worldId, timelineId, spaceId, actorId };
      await withClient(fixture.environment, async (client) => {
        const documents = new PostgreSqlActorDocuments(client);
        const created = await withClientTransaction(
          client,
          { authorization: { ...participant, privacyCeiling: system.privacyCeiling } },
          () =>
            documents.apply({
              ...scope,
              changeSetId: "death-memory",
              principalId: participant.principalId,
              personaId: null,
              proposer: { kind: "operator" },
              operations: [{ op: "create", path: "working-context.md", content }],
            }),
        );
        expect(created.status).toBe("committed");
      });
      const author = constructTrustedExecutionContext({
        ...trustedTestContext(),
        ...provisioned.partition.target,
        principalId: participant.principalId,
        worldMembershipId: "memory-member",
        personaId: "memory-persona",
        spaceId,
        grants: ["runtime:world-author", "runtime:world-inspect", "runtime:world-command"],
        privacyCeiling: system.privacyCeiling,
        correlationId: "memory-fork",
        requestId: "memory-fork",
      });
      const fork = await withClient(fixture.environment, (client) =>
        new PostgreSqlTimelineForks(client, {
          artifacts: new PostgreSqlArtifactStore(client),
        }).fork(
          author,
          decodeForkRequest({
            version: 1,
            forkRequestId: "memory-fork",
            tenantId,
            worldId,
            parentTimelineId: timelineId,
          }),
        ),
      );
      const branchRoute = await withClient(fixture.environment, (client) =>
        new PostgreSqlBranchTimelines(client, {
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
        }).materialize(
          constructTrustedExecutionContext({ ...author, timelineId: fork.branchTimelineId }),
          {
            ...provisioned.partition.target,
            timelineId: fork.branchTimelineId,
            partitionId,
          },
        ),
      );
      await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
        VALUES ('${tenantId}','branch-memory-session','principal-death-memory','memory-persona');
        INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
        VALUES ('${tenantId}','branch-memory-session','${worldId}','${fork.branchTimelineId}','${branchRoute.partitionId}','${spaceId}','${actorId}','cognitive')`);
      const advance = (id: string, to: bigint, journal: PostgreSqlWorldCommandJournal) =>
        executeWorldCommand(
          commandRequest(
            provisioned,
            advanceCommand(world, id, to, null, { maxInputs: 1024, maxEvents: 4096 }),
          ),
          { journal, behavior: provisioned.behavior },
        );
      // Record a short parent-only history after the fork, before the death under test.
      await withClient(fixture.environment, async (client) => {
        const result = await advance(
          "parent-memory",
          9_072_000_000n,
          new PostgreSqlWorldCommandJournal(client),
        );
        await catchUpDeath(client, new PostgreSqlArtifactStore(client))(
          system,
          { ...provisioned.partition.target, spaceId, partitionId },
          result.events.at(-1)!.partitionSequence,
        );
      });
      const versions =
        "SELECT jsonb_agg(to_jsonb(v) ORDER BY document_id,version) FROM clockgrove.actor_document_versions v";
      const historicalJob = await withClient(fixture.environment, async (client) => {
        const ports = fixtureConsolidation(client);
        const opened = await openConsolidation(ports, { scope, simulationTime: 9_072_000_000 });
        if (opened.status !== "opened") throw new Error(opened.status);
        const id = opened.job.consolidationId;
        expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
        return (await ports.store.read(scope, id))!;
      });
      const before = await sql(versions);
      const digest = async (value: Parameters<typeof canonicalBytes>[0]) =>
        `sha256:${await sha256Hex(canonicalBytes(value))}`;
      const privateEvent = await sql(
        `SELECT event_id FROM clockgrove.cognitive_events WHERE actor_id='${actorId}' AND event_type='EpisodeRecorded' ORDER BY actor_sequence LIMIT 1`,
      );
      const citedEpisode = JSON.parse(
        await sql(
          `SELECT json_build_object('kind',source_kind,'sourceId',source_id,'revision',revision,'sourceHash',source_hash,'content',content) FROM clockgrove.cognitive_search WHERE actor_id='${actorId}' AND source_kind='episode' ORDER BY actor_sequence LIMIT 1`,
        ),
      );
      // The prompt held what the character recalls. The index keeps the search words.
      expect(citedEpisode.content).toBe(
        "episode resource.consumed fixture.keeper fixture.trash-can in fixture.neighborhood",
      );
      const recalled = "fixture.keeper used some of fixture.trash-can in fixture.neighborhood";
      const inspectionScope = decodeBrowserScope({ tenantId, worldId, timelineId, spaceId });
      const inspector = {
        ...participant,
        privacyCeiling: decodePrivacyCeiling({
          version: 1,
          allowedCategories: ["conversation", "operator_evidence"],
        }),
      };
      const input = "Remember the blue gate.";
      const inputs = {
        sessionId: "memory-session",
        inputMessageId: "memory-input",
        inputRevision: 0,
        tokenBudget: CONTEXT_TOKEN_BUDGET,
        documents: [],
        messages: [],
        retrieved: [
          {
            ...citedEpisode,
            tokens: estimateTokens(recalled),
            score: 1,
            relationship: 0,
          },
        ],
      };
      const assembled = await assembleContext(
        inputs,
        async () => input,
        async () => recalled,
      );
      const contextManifest = {
        ...inputs,
        ...assembled,
        runId: "memory-context",
        actorId,
      };
      const keyring = await WebCryptoKeyring.fromJson(
        JSON.stringify({
          version: 1,
          current: "fixture",
          keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
        }),
      );
      await sql(`INSERT INTO clockgrove.agent_runs
        (tenant_id,run_id,world_id,timeline_id,partition_id,space_id,session_id,actor_id,principal_id,
         persona_id,activation,input_message_id,root_run_id,model,prompt_version,input_revision,summary)
        VALUES ('${tenantId}','memory-context','${worldId}','${timelineId}','${partitionId}','${spaceId}',
          'memory-session','${actorId}','${participant.principalId}','memory-persona','conversation_message',
          'memory-input','memory-context','deterministic-memory','memory-test',0,'Cited episode before death')`);
      await withClient(fixture.environment, async (client) => {
        const artifacts = new PostgreSqlArtifactStore(client, { keyring });
        await artifacts.put(participant, {
          ...inspectionScope,
          partitionId: provisioned.partition.route.partitionId,
          artifactId: decodeOpaqueId("memory-session:message:memory-input", "ArtifactId"),
          privacyClass: "conversation",
          retentionClass: "durable",
          mediaType: "text/plain",
          bytes: new TextEncoder().encode(input),
        });
        await withClientTransaction(client, { authorization: participant }, () =>
          new PostgreSqlContextManifests(client).record(inspectionScope, contextManifest),
        );
        expect(
          contextManifest.entries.find((entry) => entry.sourceId === citedEpisode.sourceId),
        ).toMatchObject({
          source: "episode",
          decision: "included",
          version: citedEpisode.revision,
          sourceHash: citedEpisode.sourceHash,
        });
        expect(
          await new PostgreSqlConversationStore(client, artifacts).reassemble(
            inspector,
            inspectionScope,
            contextManifest,
          ),
        ).toBe(contextManifest.manifestHash);
      });
      const pendingJob = await withClient(fixture.environment, async (client) => {
        const ports = fixtureConsolidation(client);
        const { store } = ports;
        const opened = await openConsolidation(ports, { scope, simulationTime: 0 });
        if (opened.status !== "opened") throw new Error(opened.status);
        const consolidationId = opened.job.consolidationId;
        expect(await runConsolidationStep(ports, scope, consolidationId)).toEqual({
          state: "manifested",
          step: "manifest",
        });
        const manifested = (await store.read(scope, consolidationId))!;
        expect(await store.decide(manifested, 0, [], await digest([]))).toBe(true);
        const job = (await store.read(scope, consolidationId))!;
        expect((await store.payloads(job, [privateEvent])).size).toBe(1);
        return job;
      });
      const consolidationId = pendingJob.consolidationId;
      const deathGate = Promise.withResolvers<void>();
      const physicalReady = Promise.withResolvers<void>();
      const deathPromise = withClient(fixture.environment, (client) =>
        advance(
          "memory-death",
          10800000000n,
          new PostgreSqlWorldCommandJournal({
            query: async (text, values) => {
              const result = await client.query(text, values);
              if (text.includes("SELECT clockgrove.begin_command")) {
                physicalReady.resolve();
                await deathGate.promise;
              }
              return result;
            },
          }),
        ),
      );
      await physicalReady.promise;
      await withClient(fixture.environment, async (transitionClient) => {
        const probePorts = fixtureConsolidation(transitionClient);
        for (let index = 0; index < 4; index += 1) {
          const state = index === 0 ? "decided" : index === 1 ? "requested" : "manifested";
          const id = index
            ? (await digest(index)).replace("sha256:", "consolidation:")
            : consolidationId;
          if (index > 0)
            await sql(`INSERT INTO clockgrove.consolidation_jobs SELECT
          (jsonb_populate_record(NULL::clockgrove.consolidation_jobs,to_jsonb(job) || jsonb_build_object(
          'consolidation_id','${id}','slot',${index},'state','${state}','manifest',CASE WHEN ${index}=1 THEN NULL ELSE job.manifest END,
          'manifest_hash',CASE WHEN ${index}=1 THEN NULL ELSE job.manifest_hash END,'decisions',CASE WHEN ${index}=1 THEN NULL ELSE '[]'::jsonb END,
          'proposals',NULL,'proposals_hash',NULL,'failed_step',NULL,'reason',NULL))).*
          FROM clockgrove.consolidation_jobs job WHERE consolidation_id='${consolidationId}'`);
          const job = { ...pendingJob, consolidationId: id };
          expect(
            await sql(`SELECT state||'|'||coalesce(jsonb_array_length(decisions)::text,'null')
          FROM clockgrove.consolidation_jobs WHERE consolidation_id='${id}'`),
          ).toBe(`${state}|${index === 1 ? "null" : "0"}`);
          const gate = index === 0 ? deathGate : Promise.withResolvers<void>();
          const held = Promise.withResolvers<void>();
          const physical =
            index === 0
              ? deathPromise
              : withClient(fixture.environment, (client) =>
                  withClientTransaction(client, { authorization: system }, async () => {
                    await client.query(
                      `SELECT partition_id FROM clockgrove.partition_states WHERE (tenant_id,timeline_id,partition_id)=($1,$2,$3) FOR UPDATE`,
                      [tenantId, timelineId, partitionId],
                    );
                    held.resolve();
                    await gate.promise;
                  }),
                );
          if (index > 0) await held.promise;
          const fence = Promise.withResolvers<void>();
          const transition = (async () => {
            const { store } = fixtureConsolidation({
              query: (text, values) => {
                const result = transitionClient.query(text, values);
                if (text.includes("FROM clockgrove.lock_partition_states")) fence.resolve();
                return result;
              },
            });
            if (index === 0) return store.commit(job, [], []);
            if (index === 1)
              return store.manifest(job, pendingJob.manifest!, pendingJob.manifestHash!);
            if (index === 2)
              return store.checkpointDecision(job, 0, {
                pointId: "consolidation-evidence",
                callId: "death-race",
                beliefId: "none",
                episodeId: "none",
                modelAlias: "none",
                model: "none",
                status: "cant-tell",
                answer: null,
                label: "unrelated",
                confidenceBp: null,
                confidenceThreshold: probePorts.policy.confidenceThreshold,
                cause: "no-model",
                latencyMs: null,
                costMicrousd: null,
              });
            return store.decide(job, 0, [], pendingJob.proposalsHash!);
          })();
          await fence.promise;
          gate.resolve();
          await physical;
          expect(await transition).toBe(index === 0 ? "moved" : false);
          if (index > 0)
            await sql(`UPDATE clockgrove.consolidation_jobs SET state='failed',
              failed_step='${index === 1 ? "manifest" : "decide"}',reason='actor_dead' WHERE consolidation_id='${id}'`);
          if (index === 0)
            expect(
              await sql(
                `SELECT state||'|'||failed_step||'|'||reason FROM clockgrove.consolidation_jobs WHERE consolidation_id='${consolidationId}'`,
              ),
            ).toBe("failed|commit|actor_dead");
        }
      });
      expect((await deathPromise).outcome).toBe("committed");
      await withClient(fixture.environment, async (client) => {
        const ports = fixtureConsolidation(client);
        const rows = async (text: string, values: readonly unknown[] = []) =>
          (await client.query(text, values)).rows;
        const documents = new PostgreSqlActorDocuments(client, async () => {
          throw new Error("dead actor embedded a query");
        });
        const citation = JSON.parse(
          await sql(
            `SELECT json_build_object('kind',source_kind,'sourceId',source_id,'revision',revision,'sourceHash',source_hash,'content',content) FROM clockgrove.cognitive_search WHERE actor_id='${actorId}' AND source_kind='episode' ORDER BY actor_sequence LIMIT 1`,
          ),
        );
        await withClientTransaction(client, { authorization: author }, async () => {
          expect([
            ...(await documents.memories(tenantId, "memory-session", [citation], true)).values(),
          ]).toEqual([recalled]);
          expect((await documents.memories(tenantId, "memory-session", [citation])).size).toBe(0);
        });
        const artifacts = new PostgreSqlArtifactStore(client, { keyring });
        const conversations = new PostgreSqlConversationStore(client, artifacts);
        for (const inspectGrant of [false, true]) {
          await sql(`UPDATE clockgrove.world_memberships SET grants = ${
            inspectGrant
              ? "array_append(grants,'runtime:world-inspect')"
              : "array_remove(grants,'runtime:world-inspect')"
          }
            WHERE tenant_id='${tenantId}' AND membership_id='memory-member'`);
          expect(
            await sql(`SELECT ('runtime:world-inspect'=ANY(grants))::text
              FROM clockgrove.world_memberships
              WHERE tenant_id='${tenantId}' AND membership_id='memory-member'`),
          ).toBe(String(inspectGrant));
          const readable = await withClientTransaction(
            client,
            { authorization: inspector },
            async () => {
              const found = await new PostgreSqlContextManifests(client).find(inspectionScope, {
                runId: contextManifest.runId,
              });
              expect(found?.participant).toBe(true);
              expect(
                found?.manifest.entries.find((entry) => entry.sourceId === citedEpisode.sourceId),
              ).toMatchObject({
                source: "episode",
                decision: "included",
                version: citedEpisode.revision,
                sourceHash: citedEpisode.sourceHash,
              });
              const selected = await rows(
                "SELECT content FROM clockgrove.cognitive_search WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND source_kind='episode' AND source_id=$5 AND revision=$6",
                [
                  tenantId,
                  worldId,
                  timelineId,
                  actorId,
                  citedEpisode.sourceId,
                  citedEpisode.revision,
                ],
              );
              expect(selected).toEqual(
                inspectGrant && privateMemories === "retain"
                  ? [{ content: citedEpisode.content }]
                  : [],
              );
              return found!.manifest;
            },
          );
          await expect(
            conversations.reassemble(inspector, inspectionScope, readable),
          ).resolves.toBe(
            inspectGrant && privateMemories === "retain" ? readable.manifestHash : null,
          );
        }
        const memoryScope = () =>
          rows("SELECT * FROM clockgrove.actor_memory_scope($1,$2)", [tenantId, "memory-session"]);
        await withClientTransaction(client, { authorization: participant }, async () => {
          const visible = await rows(
            "SELECT count(*)::integer AS count FROM clockgrove.actor_document_versions WHERE actor_id=$1",
            [actorId],
          );
          const searched = await rows(
            "SELECT content FROM clockgrove.cognitive_search WHERE actor_id=$1 AND source_id=$2",
            [actorId, citation.sourceId],
          );
          expect(searched).toEqual([]);
          expect(await memoryScope()).toEqual([]);
          const retrieved = await documents.retrieve(...lookup);
          expect(retrieved).toEqual({ candidates: [], texts: new Map() });
          const page = await documents.retrievePage(...lookup, {
            ...pageOptions,
            cursor: "a-pre-death-continuation",
          });
          expect(page).toMatchObject({ candidates: [], texts: new Map() });
          const lexical = await rows(
            "SELECT clockgrove.turn_retrieval_candidates($1,$2,'actor','blue gate') AS candidates",
            [tenantId, "memory-session"],
          );
          expect(lexical).toEqual([{ candidates: [] }]);
          expect(visible).toEqual([{ count: privateMemories === "retain" ? 1 : 0 }]);
        });
        const inherited = await documents.read(
          participant,
          { ...provisioned.partition.target, timelineId: fork.branchTimelineId, spaceId },
          actorId,
          "working-context.md",
        );
        expect(inherited?.content).toBe(content);
        await withClientTransaction(client, { authorization: participant }, async () => {
          const refs = [{ documentId: inherited!.documentId, version: 1 }];
          const pinned = await documents.contents(tenantId, refs, "branch-memory-session");
          expect([...pinned.values()]).toEqual([content]);
          const live = await documents.contents(tenantId, refs, "memory-session");
          expect([...live.values()]).toEqual(privateMemories === "retain" ? [content] : []);
        });
        await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','principal-other-actor');
          INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
          VALUES ('${tenantId}','other-actor-session','principal-other-actor','other-persona');
          INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
          VALUES ('${tenantId}','other-actor-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','fixture.dependent','cognitive')`);
        const other = {
          ...participant,
          principalId: decodeOpaqueId("principal-other-actor", "PrincipalId"),
        };
        await withClientTransaction(client, { authorization: other }, async () => {
          const stolen = await rows(
            "SELECT content FROM clockgrove.actor_document_versions WHERE actor_id=$1",
            [actorId],
          );
          expect(stolen).toEqual([]);
          expect(await memoryScope()).toEqual([]);
        });
        const frozenIds = [
          ...historicalJob.manifest!.items,
          ...(historicalJob.manifest!.maintenance?.sources ?? []),
        ].map((item) => item.eventId);
        const events = await ports.store.committedEvents(historicalJob);
        const unlisted = events.find((event) => event.type === "ConsolidationRecorded")!.eventId;
        expect(frozenIds).not.toContain(unlisted);
        expect(
          await withClientTransaction(client, { authorization: system }, () =>
            rows(
              `SELECT clockgrove.consolidation_source_available(tenant_id,world_id,timeline_id,event_id,payload_hash) AS available FROM clockgrove.cognitive_events WHERE actor_id=$1 AND event_id=$2`,
              [actorId, unlisted],
            ),
          ),
        ).toEqual([{ available: true }]);
        const historical = await ports.store.payloads(historicalJob, [...frozenIds, unlisted]);
        expect(historical.has(unlisted)).toBe(false);
        expect(historical.size).toBe(new Set(frozenIds).size);
        const replay = replayConsolidation(historicalJob, historical, ports.beliefPolicy, events);
        expect(replay.matches).toBe(true);
        await expect(ports.store.payloads(pendingJob, [privateEvent])).rejects.toThrow(
          "no longer eligible",
        );
        expect(await runConsolidationStep(ports, scope, consolidationId)).toEqual({
          state: "failed",
        });
        expect(await failConsolidation(ports, scope, consolidationId, "commit", "retry")).toBe(
          "failed",
        );
        expect(
          await ports.store.openDue(
            scope,
            [actorId],
            1000,
            10800000000,
            16,
            ports.policy,
            new AbortController().signal,
          ),
        ).toEqual([]);
        const opening = await openConsolidation(ports, { scope, simulationTime: 10800000000 });
        expect(opening.status).toBe("not-due");
        await withClientTransaction(client, { authorization: system }, async () => {
          const provenance = await rows(
            "SELECT content,change_set_id FROM clockgrove.actor_document_versions WHERE actor_id=$1",
            [actorId],
          );
          expect(provenance).toEqual([{ content, change_set_id: "death-memory" }]);
        });
      });
      expect(await sql(versions)).toBe(before);
      await sql(`CREATE OR REPLACE FUNCTION clockgrove.actor_is_dead(t text,w text,tl text,a text)
        RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS
        $$ BEGIN RAISE EXCEPTION 'retrieval death lookup unavailable' USING ERRCODE='57014'; END $$`);
      await withClient(fixture.environment, (client) =>
        withClientTransaction(client, { authorization: participant }, async () => {
          const documents = new PostgreSqlActorDocuments(client, async () => {
            throw new Error("failed death check embedded a query");
          });
          expect(await documents.retrieve(...lookup)).toBe("unavailable");
          expect(await documents.retrievePage(...lookup, pageOptions)).toBe("unavailable");
          expect((await client.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
        }),
      );
    });
  };
  await Promise.all((["retain", "inaccessible"] as const).map(verifyPolicy));
});
