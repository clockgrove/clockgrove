import { executeWorldCommand } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { ScriptedEmbeddingAdapter } from "@clockgrove/model-gateway";
import {
  PostgreSqlCognitiveEmbeddings,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { feedSentence } from "../src/observation.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("embeds the food offer sentence with the visiting pilot and larder named by label", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld();
    const provisioned = await provisionTestWorld(fixture, world, "principal-offer");
    const sql = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const revision = BigInt(
        await sql("SELECT revision FROM clockgrove.partition_states WHERE space_id='beacon.hall'"),
      );
      const offer = await executeWorldCommand(
        commandRequest(provisioned, {
          ...advanceCommand(world, "offer", 0n, revision),
          attribution: {
            effectiveActorId: "beacon.pilot",
            causalRootActionId: decodeOpaqueId("action-offer", "ActionId"),
          },
          type: "resource.offer",
          payload: { schemaVersion: 1, objectId: "beacon.larder", kind: "food", quantity: 1 },
        }),
        { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
      );
      expect(offer.outcome).toBe("committed");
      await sql(`INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,
          actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,
          payload,payload_hash,principal_id,command_id,authority_decision_id)
        SELECT tenant_id,world_id,timeline_id,'beacon.master',1,'observed','EpisodeRecorded',2,
          simulation_time,'private_cognition',jsonb_build_object('episodeId','episode-offer',
          'sourceEventType',event_type,'sourceEventId',event_id,'place',jsonb_build_object('spaceId',space_id),
          'participants',jsonb_build_array('beacon.pilot','beacon.larder'),
          'provenance',jsonb_build_object('epistemic','direct','ownerActorId','beacon.master',
            'acquisition','direct-perception','policyVersion','fixture','modelVersion','none',
            'sources',jsonb_build_array(jsonb_build_object('kind','event','id',event_id,'revision',1)))),
          'test-only','system:world:'||world_id,command_id,attribution->>'authorityDecisionId'
        FROM clockgrove.events WHERE event_type='resource.offered';
        INSERT INTO clockgrove.cognitive_search (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,
          source_kind,source_id,revision,epistemic,content,byte_length,source_hash,principal_id)
        SELECT * FROM clockgrove.cognitive_search_journal WHERE event_id='observed'`);
      const inputs: string[] = [];
      const adapter = new ScriptedEmbeddingAdapter("scripted/offer", (text) => {
        inputs.push(text);
        return Array<number>(1536).fill(1);
      });
      const projection = new PostgreSqlCognitiveEmbeddings(client, feedSentence);
      const { tenantId, worldId } = provisioned.partition.target;
      const authorization = {
        tenantId,
        principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["private_cognition", "public_scene"] },
      } as const;
      const pending = await projection.pending(
        authorization,
        worldId,
        adapter.route.alias,
        adapter.route.version,
      );
      const item = pending.find((candidate) => candidate.sourceId === "episode-offer");
      expect(item).toBeDefined();
      expect(
        await projection.index(
          authorization,
          item!,
          { ...adapter.route, embed: adapter.embed.bind(adapter) },
          new AbortController().signal,
        ),
      ).toBe("written");
      expect(inputs).toEqual([
        "episode: Food was offered at Larder. Pilot and Larder in Lighthouse hall.",
      ]);
    });
  });
});
