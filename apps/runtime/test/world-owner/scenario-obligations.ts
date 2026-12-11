import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlBranchTimelines } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect } from "vitest";
import {
  decodeBrowserScope,
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
} from "../../../../packages/client/src/index.js";
import { testPlayerCaller } from "../trusted-context.js";
import { advanceCommand } from "../world-fixture.js";
import { forkAsFixtureMember } from "./fork.js";
import { inspectNativeWorldOwner, type NativeWorldOwner } from "./native-harness.js";

/** The declared cut is the final authored step, before this independent branch advance. */
export async function scenarioClientAndBranch(owner: NativeWorldOwner, key: string) {
  const query = new URLSearchParams(owner.scope);
  expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
    settled: true,
  });
  const inspected = await inspectNativeWorldOwner(owner);
  const canonical = inspected.partition.document.state;
  const scope = decodeBrowserScope(owner.scope);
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
    await expect.poll(() => projection?.revision).toBe(inspected.partition.revision);
    expect(projection?.simulationTime).toBe(canonical.simulationTime);
    expect(projection?.entities.map((entity) => entity.objectId).sort()).toEqual(
      canonical.entities
        .filter((entity) => entity.spaceId === owner.scope.spaceId)
        .map((entity) => entity.objectId)
        .sort(),
    );
  } finally {
    client.disconnect();
  }
  const live = () =>
    owner.sql(
      `SELECT state_hash FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}' ORDER BY partition_id`,
    );
  const before = await live();
  const fork = await forkAsFixtureMember(owner, `scenario-${key}`);
  expect(fork.manifest.ruleBaseline?.incomplete).toEqual([]);
  const head = fork.manifest.partitionHeads.find(
    (entry) => entry.partitionId === inspected.partition.partitionId,
  );
  if (!head) throw new Error("scenario fork lacks its space partition");
  const command = advanceCommand(
    owner.world,
    `scenario-branch-${key}`,
    canonical.simulationTime + 1n,
    BigInt(head.stateRevision),
  );
  const advanced = await owner.submit(
    { ...command, target: { ...command.target, timelineId: fork.branchTimelineId } },
    { timelineId: fork.branchTimelineId },
  );
  expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
  expect(await live()).toBe(before);
  const branchHash = await owner.sql(
    `SELECT state_hash FROM clockgrove.partition_states WHERE timeline_id='${fork.branchTimelineId}' AND partition_id='${head.partitionId}'`,
  );
  expect(branchHash).not.toBe(head.stateHash);
  // A branch has no stored birth: it replays from its pinned fork cut through its own suffix.
  const replay = await verifyBranchAsMember(owner, fork.branchTimelineId, head.partitionId);
  expect(replay).toMatchObject({ verified: true, expectedHeadHash: branchHash });
  expect(await live()).toBe(before);
}

async function verifyBranchAsMember(
  owner: NativeWorldOwner,
  timelineId: string,
  partitionId: string,
) {
  const member = JSON.parse(
    await owner.sql(
      `SELECT row_to_json(m) FROM (SELECT principal_id, membership_id, roles, grants, privacy_ceiling
         FROM clockgrove.world_memberships
        WHERE world_id = '${owner.scope.worldId}' AND timeline_id = '${owner.scope.timelineId}' AND revoked_at IS NULL
          AND 'runtime:world-inspect' = ANY(grants) ORDER BY principal_id LIMIT 1) m`,
    ),
  );
  const context = constructTrustedExecutionContext({
    version: 1,
    tenantId: owner.scope.tenantId,
    principalId: member.principal_id,
    worldMembershipId: member.membership_id,
    worldId: owner.scope.worldId,
    timelineId,
    roles: member.roles,
    grants: member.grants,
    privacyCeiling: member.privacy_ceiling,
    correlationId: `scenario-replay-${timelineId}`,
    requestId: `scenario-replay-${timelineId}`,
    codeVersion: "test",
    protocolVersion: 1,
    ...testPlayerCaller,
  });
  return owner.withSqlClient((client) =>
    new PostgreSqlBranchTimelines(client, {
      artifacts: new PostgreSqlArtifactStore(client),
      decodeResource,
    }).verifyReplay(
      context,
      {
        tenantId: context.tenantId,
        worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
        timelineId: decodeOpaqueId(timelineId, "TimelineId"),
        partitionId: decodeOpaqueId(partitionId, "PartitionId"),
      },
      "exact",
    ),
  );
}
