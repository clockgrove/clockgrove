import { decodeForkRequest, executeWorldCommand, openConsolidation } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { canonicalBytes, canonicalNode, sha256Hex } from "@clockgrove/kernel";
import {
  PostgreSqlActorDocuments,
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { testPlayerCaller } from "./trusted-context.js";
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
  for (const privateMemories of ["retain", "inaccessible"] as const) {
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
      const actorId = "fixture.keeper";
      if (privateMemories === "inaccessible") {
        expect(
          await sql(`SET enable_seqscan=off; EXPLAIN (COSTS OFF) SELECT 1 FROM clockgrove.events
          WHERE tenant_id='${tenantId}' AND world_id='${worldId}' AND timeline_id='${timelineId}'
            AND event_type='lifecycle.died' AND payload->>'lifecycleActorId'='${actorId}'`),
        ).toContain("events_lifecycle_death");
        const deadEntity = JSON.stringify(
          canonicalNode({
            state: { entities: [{ objectId: actorId, lifecycle: { status: "dead" } }] },
          }),
        );
        expect(
          await sql(`SET enable_seqscan=off; EXPLAIN (COSTS OFF) SELECT 1 FROM clockgrove.partition_states
          WHERE document @> '${deadEntity}'::jsonb`),
        ).toContain("partition_states_entity_lookup");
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
              operations: [
                {
                  op: "create",
                  path: "working-context.md",
                  content: "My private memory of the blue gate.",
                },
              ],
            }),
        );
        expect(created.status).toBe("committed");
      });
      const author = constructTrustedExecutionContext({
        ...testPlayerCaller,
        ...provisioned.partition.target,
        version: 1,
        principalId: participant.principalId,
        worldMembershipId: "memory-member",
        personaId: "memory-persona",
        spaceId,
        roles: [],
        grants: ["runtime:world-author", "runtime:world-inspect", "runtime:world-command"],
        privacyCeiling: system.privacyCeiling,
        correlationId: "memory-fork",
        requestId: "memory-fork",
        codeVersion: "test",
        protocolVersion: 1,
      });
      await sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${tenantId}','${worldId}','${timelineId}','${spaceId}','${participant.principalId}',
        'memory-member','memory-persona','{}',ARRAY['runtime:world-author','runtime:world-inspect','runtime:world-command'],
        '${JSON.stringify(system.privacyCeiling)}',statement_timestamp())`);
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
      const before = await sql(
        "SELECT jsonb_agg(to_jsonb(v) ORDER BY document_id,version) FROM clockgrove.actor_document_versions v",
      );
      const consolidationId = `consolidation:${"a".repeat(64)}`;
      const pendingJob = await withClient(fixture.environment, async (client) => {
        const { store, policy, beliefPolicy } = fixtureConsolidation(client);
        const opened = await store.open({
          scope,
          consolidationId,
          slot: 0,
          simulationTime: 0,
          policyVersion: policy.policyVersion,
          reserveMicrousd: 0,
          dailyBudgetMicrousd: 1,
        });
        if (opened.status !== "opened") throw new Error(opened.status);
        const manifest = {
          schemaVersion: 1 as const,
          consolidationId,
          worldId,
          timelineId,
          actorId,
          slot: 0,
          policyVersion: policy.policyVersion,
          beliefPolicyVersion: beliefPolicy.policyVersion,
          modelVersion: policy.modelAlias,
          items: [],
        };
        expect(
          await store.manifest(
            opened.job,
            manifest,
            `sha256:${await sha256Hex(canonicalBytes(manifest))}`,
          ),
        ).toBe(true);
        const manifested = (await store.read(scope, consolidationId))!;
        expect(
          await store.decide(manifested, 0, [], `sha256:${await sha256Hex(canonicalBytes([]))}`),
        ).toBe(true);
        return (await store.read(scope, consolidationId))!;
      });
      let releaseDeath!: () => void;
      const deathGate = new Promise<void>((resolve) => {
        releaseDeath = resolve;
      });
      let physicalLocked!: () => void;
      const physicalReady = new Promise<void>((resolve) => {
        physicalLocked = resolve;
      });
      let fenceStarted!: () => void;
      const fenceReady = new Promise<void>((resolve) => {
        fenceStarted = resolve;
      });
      const deathPromise = withClient(fixture.environment, (client) =>
        executeWorldCommand(
          commandRequest(
            provisioned,
            advanceCommand(world, "memory-death", 10800000000n, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          ),
          {
            journal: new PostgreSqlWorldCommandJournal({
              query: async (text, values) => {
                const result = await client.query(text, values);
                if (text.includes("SELECT clockgrove.begin_command")) {
                  physicalLocked();
                  await deathGate;
                }
                return result;
              },
            }),
            behavior: provisioned.behavior,
          },
        ),
      );
      await physicalReady;
      const commitPromise = withClient(fixture.environment, (client) =>
        fixtureConsolidation({
          query: (text, values) => {
            const result = client.query(text, values);
            if (text.includes("SELECT partition_id FROM clockgrove.partition_states"))
              fenceStarted();
            return result;
          },
        }).store.commit(pendingJob, [], []),
      );
      await fenceReady;
      releaseDeath();
      expect((await deathPromise).outcome).toBe("committed");
      expect(await commitPromise).toBe("moved");
      expect(
        await sql(
          `SELECT state FROM clockgrove.consolidation_jobs WHERE consolidation_id='${consolidationId}'`,
        ),
      ).toBe("decided");
      await withClient(fixture.environment, async (client) => {
        const visible = await withClientTransaction(
          client,
          { authorization: participant },
          async () => {
            const rows = await client.query(
              "SELECT count(*)::integer AS count FROM clockgrove.actor_document_versions WHERE actor_id=$1",
              [actorId],
            );
            const scopeRows = await client.query(
              "SELECT * FROM clockgrove.actor_memory_scope($1,$2)",
              [tenantId, "memory-session"],
            );
            expect(scopeRows.rows).toEqual([]);
            const retrieved = await new PostgreSqlActorDocuments(client, async () => {
              throw new Error("dead actor embedded a query");
            }).retrieve(tenantId, "memory-session", "blue gate", (candidates) => candidates);
            expect(retrieved).toEqual({ candidates: [], texts: new Map() });
            const page = await new PostgreSqlActorDocuments(client).retrievePage(
              tenantId,
              "memory-session",
              "blue gate",
              (candidates) => candidates,
              { limit: 1, signingKey: new Uint8Array(32), cursor: "a-pre-death-continuation" },
            );
            expect(page).toMatchObject({ candidates: [], texts: new Map() });
            const lexical = await client.query(
              "SELECT clockgrove.turn_retrieval_candidates($1,$2,'actor','blue gate') AS candidates",
              [tenantId, "memory-session"],
            );
            expect(lexical.rows).toEqual([{ candidates: [] }]);
            return rows.rows;
          },
        );
        expect(visible).toEqual([{ count: privateMemories === "retain" ? 1 : 0 }]);
        const documents = new PostgreSqlActorDocuments(client);
        const inherited = await documents.read(
          participant,
          { ...provisioned.partition.target, timelineId: fork.branchTimelineId, spaceId },
          actorId,
          "working-context.md",
        );
        expect(inherited?.content).toBe("My private memory of the blue gate.");
        await withClientTransaction(client, { authorization: participant }, async () => {
          const pinned = await documents.contents(
            tenantId,
            [{ documentId: inherited!.documentId, version: 1 }],
            "branch-memory-session",
          );
          expect([...pinned.values()]).toEqual(["My private memory of the blue gate."]);
          const live = await documents.contents(
            tenantId,
            [{ documentId: inherited!.documentId, version: 1 }],
            "memory-session",
          );
          expect([...live.values()]).toEqual(
            privateMemories === "retain" ? ["My private memory of the blue gate."] : [],
          );
        });
        await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','principal-other-actor');
          INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
          VALUES ('${tenantId}','other-actor-session','principal-other-actor','other-persona');
          INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
          VALUES ('${tenantId}','other-actor-session','${worldId}','${timelineId}','${partitionId}','${spaceId}','fixture.dependent','cognitive')`);
        await withClientTransaction(
          client,
          {
            authorization: {
              ...participant,
              principalId: decodeOpaqueId("principal-other-actor", "PrincipalId"),
            },
          },
          async () => {
            const foreign = await client.query(
              "SELECT content FROM clockgrove.actor_document_versions WHERE actor_id=$1",
              [actorId],
            );
            expect(foreign.rows).toEqual([]);
            const stolen = await client.query(
              "SELECT * FROM clockgrove.actor_memory_scope($1,$2)",
              [tenantId, "memory-session"],
            );
            expect(stolen.rows).toEqual([]);
          },
        );
        const ports = fixtureConsolidation(client);
        expect(await ports.store.due(scope, [actorId], 1000, 10800000000, 16)).toEqual([]);
        expect(
          (await openConsolidation(ports, { scope, simulationTime: 10800000000 })).status,
        ).toBe("not-due");
        await withClientTransaction(client, { authorization: system }, async () => {
          const provenance = await client.query(
            "SELECT content,change_set_id FROM clockgrove.actor_document_versions WHERE actor_id=$1",
            [actorId],
          );
          expect(provenance.rows).toEqual([
            { content: "My private memory of the blue gate.", change_set_id: "death-memory" },
          ]);
        });
      });
      expect(
        await sql(
          "SELECT jsonb_agg(to_jsonb(v) ORDER BY document_id,version) FROM clockgrove.actor_document_versions v",
        ),
      ).toBe(before);
      await sql(`CREATE OR REPLACE FUNCTION clockgrove.actor_is_dead(t text,w text,tl text,a text)
        RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS
        $$ BEGIN RAISE EXCEPTION 'retrieval death lookup unavailable' USING ERRCODE='57014'; END $$`);
      await withClient(fixture.environment, (client) =>
        withClientTransaction(client, { authorization: participant }, async () => {
          const documents = new PostgreSqlActorDocuments(client, async () => {
            throw new Error("failed death check embedded a query");
          });
          expect(
            await documents.retrieve(
              tenantId,
              "memory-session",
              "gate",
              (candidates) => candidates,
            ),
          ).toBe("unavailable");
          expect(
            await documents.retrievePage(
              tenantId,
              "memory-session",
              "gate",
              (candidates) => candidates,
              { limit: 1, signingKey: new Uint8Array(32) },
            ),
          ).toBe("unavailable");
          expect((await client.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
        }),
      );
    });
  }
});
