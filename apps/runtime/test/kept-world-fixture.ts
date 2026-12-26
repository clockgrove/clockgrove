import {
  type PackBirth,
  type ProvisionedWorld,
  preparePackBirth,
  startWorld,
  type WorldTime,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { type PostgreSqlClient, PostgreSqlKeptWorldStore } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import {
  type DatabaseFixture,
  type ProvisionedPartition,
  type packWorld,
  provisioningRequest,
  type TestWorld,
  truthOf,
} from "./world-fixture.js";

/** A town whose operator lets each person keep `worlds` worlds, for tests of kept worlds (#2164). */
export const TOWN = "tenant-town";

export async function openTown(fixture: DatabaseFixture, worlds: number): Promise<void> {
  await truthOf(fixture)(
    `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${TOWN}', 'Town');
     INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('${TOWN}', 'host');
     INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person) VALUES ('${TOWN}', ${worlds})`,
  );
}

export const packBirth = (pack: Awaited<ReturnType<typeof packWorld>>): PackBirth =>
  preparePackBirth(pack.birth, decodeResource);

const host = (pack: PackBirth) => ({
  ...provisioningRequest({ birth: pack.genesis } as TestWorld, "host", "").authorization,
  tenantId: decodeOpaqueId(TOWN, "TenantId"),
});

/** Starts `person`'s world as the trusted host, under the case `caseId`. */
export const start = (
  client: PostgreSqlClient,
  pack: PackBirth,
  caseId: string,
  person = "person-1",
  guest = false,
  time?: WorldTime,
): Promise<ProvisionedWorld> =>
  startWorld(
    {
      authorization: host(pack),
      caseId,
      keeper: { personId: person, guest },
      pack,
      ...(time && { time }),
    },
    new PostgreSqlKeptWorldStore(client),
  );

/** A started world as the request scope the world command helpers take. */
export async function partitionOf(
  fixture: DatabaseFixture,
  world: TestWorld,
  born: ProvisionedWorld,
): Promise<ProvisionedPartition> {
  const [partitionId, spaceId, streamId] = (
    await truthOf(fixture)(
      `SELECT concat_ws(' ', partition_id, space_id, stream_id) FROM clockgrove.streams
        WHERE world_id = '${born.worldId}' ORDER BY partition_id LIMIT 1`,
    )
  ).split(" ");
  const birth = { ...world.birth, world: { ...born, partitionId: partitionId! } };
  const authorization = host({ genesis: world.birth } as PackBirth);
  return {
    world: { ...world, birth },
    authorization,
    partition: {
      authorization,
      target: {
        tenantId: authorization.tenantId,
        worldId: decodeOpaqueId(born.worldId, "WorldId"),
        timelineId: decodeOpaqueId(born.timelineId, "TimelineId"),
      },
      route: {
        partitionId: decodeOpaqueId(partitionId, "PartitionId"),
        spaceId: decodeOpaqueId(spaceId, "SpaceId"),
        streamId: decodeOpaqueId(streamId, "StreamId"),
      },
    },
    behavior: { behaviorFor: async () => world.behavior },
  };
}

/** The rows with every minted ID and digest named by its first appearance: what is left is no identity. */
export function fingerprint(rows: string, tenantId: string, caseId: string): string {
  const names = new Map<string, string>();
  return rows
    .replaceAll(caseId, "CASE")
    .replaceAll(tenantId, "TENANT")
    .replace(/([a-z]+id)_[0-9a-f]{16}|[0-9a-f]{64}/gu, (id, kind: string | undefined) => {
      if (!names.has(id)) names.set(id, `${kind ?? "digest"}#${names.size}`);
      return names.get(id)!;
    });
}
