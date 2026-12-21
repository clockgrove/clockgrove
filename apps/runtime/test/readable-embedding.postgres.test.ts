import { encodeCanonicalNode } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { ScriptedEmbeddingAdapter } from "@clockgrove/model-gateway";
import { PostgreSqlCognitiveEmbeddings } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { embeddingSentence } from "../src/observation.js";
import {
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("embeds the food offer sentence with the visiting pilot and larder named by label", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture+perceptions");
    const provisioned = await provisionTestWorld(fixture, world, "principal-offer");
    const sql = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      // The closed-world invariant refuses new resource.offer commands. Seed the
      // historical journal event and the episode that witnessed it together.
      for (const [sequence, type, actor, target, payload] of [
        [
          1,
          "resource.offered",
          "beacon.pilot",
          "beacon.larder",
          { objectId: "beacon.larder", kind: "food", quantity: 1 },
        ],
        [
          3,
          "containment.removed",
          "beacon.hammer",
          "beacon.pilot",
          { objectId: "beacon.hammer", containerId: "beacon.pilot" },
        ],
      ] as const) {
        const kernelEvent = encodeCanonicalNode({ type, payload });
        await sql(`INSERT INTO clockgrove.events
          (event_id,tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,stream_sequence,
           partition_sequence,event_type,schema_version,simulation_time,command_id,correlation_id,
           principal_id,privacy_class,payload_hash,attribution,policy_versions,payload,event_bytes)
        SELECT '${type}',tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,
          stream_sequence+1,partition_sequence+1,'${type}',2,simulation_time,command_id,
          correlation_id,principal_id,'public_scene','test-offer',attribution,policy_versions,
          jsonb_build_object('kernelEvent','${JSON.stringify(kernelEvent)}'::jsonb),
          convert_to('{"schemaVersion":2}', 'UTF8')
        FROM clockgrove.events WHERE space_id='beacon.hall'
        ORDER BY partition_sequence DESC LIMIT 1;
        INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,
          actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,
          payload,payload_hash,principal_id,command_id,authority_decision_id)
        SELECT tenant_id,world_id,timeline_id,'beacon.master',${sequence}+n,kind||event_id,kind,2,
          simulation_time,'private_cognition',jsonb_build_object('episodeId','episode-'||event_type,
          'sourceEventType',event_type,'sourceEventId',event_id,'place',jsonb_build_object('spaceId',space_id),
          'perceptionId','PerceptionRecorded'||event_id,'perceptionIds',jsonb_build_array('PerceptionRecorded'||event_id),
          'detailLevel','full','modality','sight','perceived',jsonb_build_object('spaceId',space_id,
            'actorId','${actor}','targetId','${target}'),
          'participants',jsonb_build_array('${actor}','${target}'),
          'provenance',jsonb_build_object('epistemic','direct','ownerActorId','beacon.master',
            'acquisition','direct-perception','policyVersion','fixture','modelVersion','none',
            'sources',jsonb_build_array(jsonb_build_object('kind','event','id',event_id,'revision',1)))),
          'test-only','system:world:'||world_id,command_id,attribution->>'authorityDecisionId'
        FROM clockgrove.events CROSS JOIN (VALUES (0,'PerceptionRecorded'),(1,'EpisodeRecorded')) AS rows(n,kind)
        WHERE event_id='${type}';
        INSERT INTO clockgrove.cognitive_search (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,
          source_kind,source_id,revision,epistemic,content,byte_length,source_hash,principal_id)
        SELECT * FROM clockgrove.cognitive_search_journal WHERE event_id='EpisodeRecorded${type}'`);
      }
      const inputs: string[] = [];
      const adapter = new ScriptedEmbeddingAdapter("scripted/offer", (text) => {
        inputs.push(text);
        return Array<number>(1536).fill(1);
      });
      const projection = new PostgreSqlCognitiveEmbeddings(client, embeddingSentence);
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
      for (const type of ["resource.offered", "containment.removed"]) {
        const item = pending.find((candidate) => candidate.sourceId === `episode-${type}`);
        expect(item).toBeDefined();
        expect(
          await projection.index(
            authorization,
            item!,
            { ...adapter.route, embed: adapter.embed.bind(adapter) },
            new AbortController().signal,
          ),
        ).toBe("written");
      }
      expect(inputs).toEqual([
        "episode: Food was offered at Larder. Pilot and Larder in Lighthouse hall.",
        "episode: Pilot drops Hammer. A claw hammer with a worn ash handle. Hammer and Pilot in Lighthouse hall.",
      ]);
    });
  });
});
