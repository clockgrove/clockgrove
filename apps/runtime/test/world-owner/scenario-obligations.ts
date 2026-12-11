import { expect } from "vitest";
import {
  decodeBrowserScope,
  type SceneProjection,
  SceneProjectionClient,
  sceneSocket,
} from "../../../../packages/client/src/index.js";
import { advanceCommand } from "../world-fixture.js";
import { forkAsFixtureMember } from "./fork.js";
import { expectHistoryReplayInert } from "./history-replay.js";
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
  await expectHistoryReplayInert({
    scope: { ...owner.scope, timelineId: fork.branchTimelineId },
    sql: owner.sql,
    withSqlClient: owner.withSqlClient,
  });
  expect(await live()).toBe(before);
}
