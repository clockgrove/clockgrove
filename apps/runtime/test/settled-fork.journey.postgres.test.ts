// test-tier: 1
// test-seconds: 8
// test-claim: Every act in a settled chain opens at its own head, including the original trigger.
// test-reason: Rule cursor history and branch publication require the runtime and PostgreSQL.
import { encodeCanonicalNode, type ForkManifest } from "@clockgrove/application";
import { decodeBrowserScope } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
import { enablePreviewInspection, settleAuthoringRules } from "./world-owner/authoring.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("opens each rain change only after the rule pass settles", async () => {
  await runNativeWorldOwnerJourney(
    "fixture",
    async (owner) => {
      await enablePreviewInspection(owner);
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET roles=ARRAY['owner'] WHERE principal_id='principal-runtime'",
      );
      const rain = await owner.submit({
        ...advanceCommand(owner.world, "rain", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 3000 },
      });
      expect(rain.status, JSON.stringify(rain.body)).toBe(200);
      const changes = async (): Promise<{ position: string; head: string; time: string }[]> =>
        JSON.parse(
          await owner.sql(`SELECT jsonb_agg(jsonb_build_object('position', e.journal_position::text,'time',e.simulation_time::text,
          'head', (SELECT max(partition_sequence)::text FROM clockgrove.events a
            WHERE a.timeline_id=e.timeline_id AND a.partition_id=e.partition_id AND a.transaction_id=e.transaction_id))
          ORDER BY e.journal_position) FROM clockgrove.events e
          WHERE e.timeline_id='${owner.scope.timelineId}' AND e.event_type='weather.changed'`),
        );
      const open = (forkRequestId: string, journalPosition: string) =>
        owner.request("/v1/runtime/previews/fork", {
          version: 1,
          ...owner.scope,
          forkRequestId,
          journalPosition,
        });
      const first = await changes();
      expect(first).toHaveLength(1);
      expect(await open("pending", first[0]!.position)).toMatchObject({
        status: 409,
        body: { error: "fork_point_unavailable" },
      });
      await withClient(owner.fixture.environment, (client) => settleAuthoringRules(owner, client));
      const settled = await changes();
      expect(settled).toHaveLength(5);
      for (const [depth, { position, head, time }] of settled.entries()) {
        const response = await open("rain-" + position, position);
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        const copy = decodeBrowserScope(response.body);
        const manifest: ForkManifest = JSON.parse(
          await owner.sql(
            `SELECT manifest FROM clockgrove.fork_manifests WHERE branch_timeline_id='${copy.timelineId}'`,
          ),
        );
        const place = manifest.partitionHeads.find((h) => h.spaceId === owner.scope.spaceId)!;
        expect(place.headSequence).toBe(head);
        expect(manifest.ruleBaseline?.incomplete).toEqual([]);
        expect(manifest.ruleBaseline?.carry[place.partitionId]?.depth).toEqual(
          depth === 0 ? undefined : encodeCanonicalNode({ at: BigInt(time), depth }),
        );
      }
    },
    { ruleExecution: "skip", modelRoutes: false },
  );
});
