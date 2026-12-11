import { executeWorldCommand, openConsolidation } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import {
  PostgreSqlActorDocuments,
  PostgreSqlWorldCommandJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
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
        const created = await withClientTransaction(client, { authorization: system }, () =>
          documents.apply({
            ...scope,
            changeSetId: "death-memory",
            principalId: system.principalId,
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
      const before = await sql(
        "SELECT jsonb_agg(to_jsonb(v) ORDER BY document_id,version) FROM clockgrove.actor_document_versions v",
      );
      const death = await withClient(fixture.environment, (client) =>
        executeWorldCommand(
          commandRequest(
            provisioned,
            advanceCommand(world, "memory-death", 10800000000n, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          ),
          { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
        ),
      );
      expect(death.outcome).toBe("committed");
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
    });
  }
});
