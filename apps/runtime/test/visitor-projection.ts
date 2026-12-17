import { exportReplayBundle } from "@clockgrove/application";
import { decodeBrowserScope, decodeLivingScene, decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { expect } from "vitest";
import {
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
} from "../../../packages/client/src/index.js";
import type { NativeWorldOwner } from "./world-owner/native-harness.js";

export async function expectProtectedProjection(owner: NativeWorldOwner, lit = false) {
  const scope = decodeBrowserScope(owner.scope);
  if (!lit) {
    const authorization = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    const partitionId = decodeOpaqueId(
      await owner.sql("SELECT partition_id FROM clockgrove.partition_states"),
      "PartitionId",
    );
    await expect(
      owner.withSqlClient((client) =>
        exportReplayBundle(
          authorization,
          { ...scope, partitionId },
          {
            snapshots: new PostgreSqlSnapshotStore(client),
            events: new PostgreSqlJournalRangeSource(client, authorization),
            birth: new PostgreSqlWorldProvisioningStore(client),
          },
        ),
      ),
    ).rejects.toMatchObject({ reason: "privacy" });
  }
  const response = await owner.request("/v1/runtime/scene", { version: 1, ...scope });
  expect(response.status).toBe(200);
  const scene = decodeLivingScene(response.body);
  if (!lit) expect(scene).toMatchObject({ entities: [], frames: [] });
  else {
    const ids = scene.entities.map((entity) => entity.objectId);
    expect(ids).toContain("beacon.hammer");
    expect(
      ids.filter((id) =>
        ["beacon.axe-01", "beacon.chair", "beacon.chest", "beacon.desk"].includes(id),
      ),
    ).toEqual([]);
  }
  let projection: SceneProjection | undefined;
  const client = new SceneProjectionClient(
    scope,
    async () => sceneSocket(scope, () => owner.token(), await owner.origin()),
    (status, _living, value) => {
      if (status === "ready") projection = value;
    },
  );
  try {
    await client.connect();
    await expect.poll(() => projection?.entities).toEqual(scene.entities);
  } finally {
    client.disconnect();
  }
}
