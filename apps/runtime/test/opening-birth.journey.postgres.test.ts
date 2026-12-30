// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Private starts share the installed arrival projection, with independent live identities and replay.
import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeCanonicalNode,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  preparePackBirth,
  provisionWorld,
  replayBirth,
  replayPartition,
  startWorld,
  storedPackBirth,
} from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { dwellScheduleId } from "@clockgrove/kernel";
import {
  PostgreSqlJournalRangeSource,
  PostgreSqlKeptWorldStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  packBuild,
  REPO_ROOT,
  temporaryDirectory,
} from "../../../packages/simulator/test/cli/helpers.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { packWorld } from "../local/world-pack.js";
import { seedProvisioningBirth } from "../src/provisioning-birth.js";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

it("starts two private worlds after one strike and replays each from arrival", async () => {
  const scratch = await temporaryDirectory();
  try {
    const pack = scratch.path;
    const original = join(REPO_ROOT, "worlds/mirror-room");
    await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
    manifest.openingRun = { durationMs: { $bigint: "6000" } };
    await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
    const built = await packBuild(pack, join(pack, "artifact.json"));
    expect(built.run.exitCode, JSON.stringify(built.envelope)).toBe(0);
    const { source, artifact, birth } = await packWorld(pack);
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { tenantId, worldId, timelineId } = birth.world;
      const authorization = {
        tenantId: decodeOpaqueId(tenantId, "TenantId"),
        principalId: decodeOpaqueId("installer", "PrincipalId"),
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
      };
      const truth = truthOf(fixture);
      await truth(`INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenantId}', 'town');
 INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','installer');
 INSERT INTO clockgrove_birth.world_start_rules (tenant_id,worlds_per_person) VALUES ('${tenantId}',2)`);
      await withClient(fixture.environment, async (client) => {
        const store = new PostgreSqlWorldProvisioningStore(client);
        await provisionWorld(
          { authorization, caseId: "install", artifact, source },
          {
            store,
            genesis: { seed: ({ artifact, source }) => seedProvisioningBirth(artifact, source) },
            decodeResource,
          },
        );
        const kept = new PostgreSqlKeptWorldStore(client);
        const shared = storedPackBirth(
          await kept.readTown(authorization, { worldId, timelineId }),
          decodeResource,
        );
        const start = (caseId: string) =>
          startWorld(
            { authorization, caseId, pack: shared, keeper: { personId: "player", guest: false } },
            kept,
          );
        const first = await start("first");
        const second = await start("second");
        expect(await start("first")).toEqual(first);
        expect(new Set([worldId, first.worldId, second.worldId]).size).toBe(3);
        expect(await truth("SELECT count(*) FROM clockgrove_birth.pack_births")).toBe("1");
        expect(
          await truth(
            `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${worldId}'`,
          ),
        ).toBe("0");
        for (const born of [first, second]) {
          const [partitionId, head] = (
            await truth(
              `SELECT partition_id || ' ' || head_sequence FROM clockgrove.timeline_partitions WHERE world_id='${born.worldId}'`,
            )
          ).split(" ");
          const scope = {
            tenantId: authorization.tenantId,
            worldId: decodeOpaqueId(born.worldId, "WorldId"),
            timelineId: decodeOpaqueId(born.timelineId, "TimelineId"),
            partitionId: decodeOpaqueId(partitionId, "PartitionId"),
          };
          const ports = {
            events: new JournalRangeReader(
              new PostgreSqlJournalRangeSource(client, authorization),
              JOURNAL_EVENT_REGISTRY,
            ),
            birth: store,
            decodeResource,
          };
          const initial = await replayBirth(authorization, scope, ports);
          const { state, stateHash, eventsApplied } = await replayPartition(
            scope,
            initial,
            BigInt(head!),
            ports,
          );
          expect(eventsApplied).toBe(0);
          expect(state).toMatchObject({
            worldId: born.worldId,
            timelineId: born.timelineId,
            simulationTime: 6000n,
          });
          expect(state.scriptedCognition).toEqual(birth.state.scriptedCognition);
          const water = (id: string) =>
            state.entities.find((entity) => entity.objectId === id)?.resource?.quantity;
          expect(water("mirror-room.clock")).toBe(1);
          expect(water("mirror-room.weights")).toBe(19);
          expect(
            await truth(
              `SELECT simulation_time || ' ' || state_hash FROM clockgrove.partition_states WHERE world_id='${born.worldId}'`,
            ),
          ).toBe(`6000 ${stateHash}`);
          expect(
            await truth(
              `SELECT bool_and(simulation_time = 6000 AND event_type <> 'resource.transferred') FROM clockgrove.events WHERE world_id='${born.worldId}'`,
            ),
          ).toBe("t");
        }
      });
    });
  } finally {
    await scratch.dispose();
  }
});

it("keeps the cat's pending dwell keyed by object and region at arrival", async () => {
  const scratch = await temporaryDirectory();
  try {
    const pack = scratch.path;
    const original = join(REPO_ROOT, "worlds/tallowmere");
    await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
    manifest.openingRun = { durationMs: { $bigint: "6000" } };
    const path = join(pack, "resources/spaces/square.json");
    const square = JSON.parse(await readFile(path, "utf8"));
    square.regions.push({
      ...square.regions[0],
      regionId: "near-trough",
      shape: { ...square.regions[0].shape, min: [{ $bigint: "11" }, { $bigint: "0" }] },
      dwell: { durationMs: { $bigint: "60000" } },
    });
    await writeFile(path, JSON.stringify(square));
    manifest.spaces[0].sha256 = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
    manifest.expectedSeedProjectionHash =
      "ed7916021c95edf1fa6ce04942e861764ff9960cba162848a0a90d06c52a7bc9";
    await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
    const built = await packBuild(pack, join(pack, "artifact.json"));
    expect(built.run.exitCode, JSON.stringify(built.envelope)).toBe(0);
    const { birth } = await packWorld(pack);
    const { shared } = preparePackBirth(birth, decodeResource);
    const id = dwellScheduleId("tallowmere.cat", "near-trough");
    expect(shared.birth.schedules.map(({ node }) => decodeCanonicalNode(node))).toContainEqual(
      expect.objectContaining({ id, kind: "movement.region-dwell" }),
    );
    expect(shared.minted).not.toContain(id);
  } finally {
    await scratch.dispose();
  }
});
