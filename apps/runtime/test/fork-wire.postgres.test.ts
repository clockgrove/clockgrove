// test-tier: 1
// test-seconds: 10
// test-claim: Opening a live copy takes the same PostgreSQL trips for one and thirty places.
// test-reason: Counts real Sync and simple query messages through a delayed PostgreSQL connection.
import { decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlTimelineForks } from "@clockgrove/persistence";
import { previewSeedProjection } from "@clockgrove/simulator";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { withClient } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { wire } from "./world-owner/round-trips.js";

async function measure(count: number) {
  let trips = 0;
  const counts: number[] = [];
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { target, route, identity, sql } = await visitorFixture(
      fixture,
      undefined,
      undefined,
      false,
      async (source) => {
        if (count === 1) return;
        const read = (path: string) => decodeResource(source.resources[path]!, path) as Json;
        const behavior = read("policies/behavior.json");
        const room = read("spaces/beacon.store.json");
        const places = [
          {
            placeId: "beacon.home",
            spaces: source.manifest.spaces.map(({ id }: { id: string }) => id).sort(),
          },
        ];
        for (let i = 1; i < count; i++) {
          const id = "extra.room" + i;
          const path = "spaces/" + id + ".json";
          const bytes = encodeResource({
            ...room,
            id,
            frame: { ...room.frame, frameId: id },
            regions: [{ ...room.regions[0], regionId: id, frameId: id }],
          });
          source.resources[path] = bytes;
          source.manifest.spaces.push({ id, path, version: 1, sha256: await sha256Hex(bytes) });
          places.push({ placeId: id, spaces: [id] });
        }
        await putResource(source, "policies", "policies/behavior.json", {
          ...behavior,
          policy: { ...behavior.policy, places },
        });
        const seed = await previewSeedProjection(source, { sha256: sha256Hex });
        if (!seed.ok) throw new Error(JSON.stringify(seed.error));
        source.manifest.expectedSeedProjectionHash = seed.value.actual;
      },
    );
    const { tenantId, worldId, timelineId } = target;
    const context = constructTrustedExecutionContext({
      ...testPlayerCaller,
      ...identity,
      tenantId,
      worldId,
      timelineId,
      spaceId: route.spaceId,
      version: 1,
      roles: ["member"],
      grants: ["runtime:world-author"],
      privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
      correlationId: "copy",
      requestId: "copy",
      codeVersion: "test",
      protocolVersion: 1,
    });
    await sql(
      `UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-author'], privacy_ceiling='${JSON.stringify(context.privacyCeiling)}'`,
    );
    await fixture.withLoopbackTransport(async (port) => {
      const proxy = await distantDatabase(port, { delayMs: 20, sent: wire([], () => trips++) });
      try {
        await withClient(
          {
            ...fixture.environment,
            PGPORT: String(proxy.port),
            PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
          },
          async (client) => {
            const forks = new PostgreSqlTimelineForks(client, {
              artifacts: new PostgreSqlArtifactStore(client),
            });
            for (const forkRequestId of ["fresh", "reuse"]) {
              trips = 0;
              const start = performance.now();
              const result = await forks.fork(
                context,
                decodeForkRequest({
                  version: 1,
                  tenantId,
                  worldId,
                  parentTimelineId: timelineId,
                  forkRequestId,
                }),
              );
              console.log({ count, forkRequestId, trips, ms: performance.now() - start });
              counts.push(trips);
              expect(result.manifest.partitionHeads).toHaveLength(count);
              expect(result.manifest.baseSnapshots).toHaveLength(count);
              expect(
                result.manifest.baseSnapshots.map((base) => [base.partitionId, base.stateHash]),
              ).toEqual(
                JSON.parse(
                  await sql(
                    `SELECT jsonb_agg(jsonb_build_array(partition_id,state_hash) ORDER BY partition_id COLLATE "C") FROM clockgrove.partition_states WHERE timeline_id='${timelineId}'`,
                  ),
                ),
              );
            }
          },
        );
      } finally {
        await proxy.close();
      }
    });
  });
  return counts;
}
it("opens a copy in the same trips across place counts", async () => {
  const one = await measure(1);
  expect(one).toHaveLength(2);
  expect(Math.min(...one)).toBeGreaterThan(0);
  expect(await measure(2)).toEqual(one);
  expect(await measure(30)).toEqual(one);
});
