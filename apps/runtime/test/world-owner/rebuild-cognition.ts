import {
  beliefPolicyOf,
  perceptionPolicyOf,
  rebuildActorCognition,
  relationshipPolicyOf,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlArtifactStore } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { perceptionReplayPorts } from "../../src/perceptions.js";
import type { NativeWorldOwner } from "./native-harness.js";

export function cognitionPolicies(owner: NativeWorldOwner) {
  const resources = owner.world.birth.resources
    .filter((resource) => resource.kind === "policies")
    .map(({ id, version, bytes, path }) => ({ id, version, value: decodeResource(bytes, path) }));
  return {
    perception: perceptionPolicyOf(resources)!,
    belief: beliefPolicyOf(resources),
    relationships: relationshipPolicyOf(resources),
  };
}

export async function rebuildNativeActor(
  owner: NativeWorldOwner,
  timelineId: string,
  actor: string,
  policies = cognitionPolicies(owner),
) {
  const scope = decodeBrowserScope({ ...owner.scope, timelineId });
  const writer = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
  } as const;
  return owner.withSqlClient(async (client) => {
    const cursors = await client.query(
      `SELECT partition_id, covered_sequence FROM clockgrove.perception_cursors
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3`,
      [scope.tenantId, scope.worldId, scope.timelineId],
    );
    if (cursors.rows.length !== 1) throw new Error("expected one fixture perception cursor");
    const cursor = cursors.rows[0] as { partition_id: string; covered_sequence: string };
    return rebuildActorCognition(
      writer,
      { ...scope, partitionId: decodeOpaqueId(cursor.partition_id, "PartitionId") },
      policies.perception,
      actor,
      BigInt(cursor.covered_sequence),
      perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), writer),
      policies.belief,
      policies.relationships,
    );
  });
}
