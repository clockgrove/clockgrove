import { expect } from "vitest";
import type { NativeWorldOwner } from "./native-harness.js";
import { recordWave6Observation } from "./wave6-evidence.js";

export async function physicalHead(owner: NativeWorldOwner) {
  const { tenantId, worldId, timelineId, spaceId } = owner.scope;
  return owner.withSqlClient(async (client) => {
    const result = await client.query(
      `SELECT partition_id, revision::text, covered_head_sequence::text
         FROM clockgrove.partition_states
        WHERE (tenant_id, world_id, timeline_id, space_id) = ($1,$2,$3,$4)`,
      [tenantId, worldId, timelineId, spaceId],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0] as {
      partition_id: string;
      revision: string;
      covered_head_sequence: string;
    };
  });
}

/** The command must own a committed event inside the observed physical partition's new suffix. */
export async function recordPhysicalProgress(
  owner: NativeWorldOwner,
  before: Awaited<ReturnType<typeof physicalHead>>,
  failure: "model" | "index" | "consolidation",
  commandId: string,
  file: string,
  fullName: string,
) {
  const after = await physicalHead(owner);
  expect(after.partition_id).toBe(before.partition_id);
  expect(BigInt(after.revision)).toBeGreaterThan(BigInt(before.revision));
  const { tenantId, worldId, timelineId } = owner.scope;
  const result = await owner.withSqlClient((client) =>
    client.query(
      `SELECT DISTINCT receipt.command_id
         FROM clockgrove.command_receipts receipt
         JOIN clockgrove.events event ON event.tenant_id=receipt.tenant_id AND event.command_id=receipt.command_id
          AND event.event_id=ANY(receipt.canonical_event_ids)
        WHERE (event.tenant_id,event.world_id,event.timeline_id,event.partition_id)=($1,$2,$3,$4)
          AND receipt.status='committed' AND receipt.command_id=$5 AND event.payload ? 'kernelEvent'
          AND event.partition_sequence > $6::bigint AND event.partition_sequence <= $7::bigint`,
      [
        tenantId,
        worldId,
        timelineId,
        before.partition_id,
        commandId,
        before.covered_head_sequence,
        after.covered_head_sequence,
      ],
    ),
  );
  expect(result.rows).toEqual([{ command_id: commandId }]);
  await recordWave6Observation("failureProgress", {
    file,
    fullName,
    evidence: { samples: [{ failure, commandId, before: before.revision, after: after.revision }] },
  });
}
