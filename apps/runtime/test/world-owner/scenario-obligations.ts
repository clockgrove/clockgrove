import { decodeOpaqueId, decodeSceneConnectionAttachment } from "@clockgrove/contracts";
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
import { assertScenarioPrivacy } from "../../../../tests/database/scenario-privacy.mjs";
import { PostgreSqlSceneStreamReader } from "../../src/observation.js";
import { sceneAuthorityFacts } from "../../src/scene-audience.js";
import { testPlayerCaller } from "../trusted-context.js";
import { advanceCommand, withClient } from "../world-fixture.js";
import { forkAsFixtureMember } from "./fork.js";
import { inspectNativeWorldOwner, type NativeWorldOwner } from "./native-harness.js";

export async function scenarioProjection(owner: NativeWorldOwner, key: string) {
  const query = new URLSearchParams(owner.scope);
  const inspected = await inspectNativeWorldOwner(owner);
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
    const attachments = (await owner.request(`/scene/attachments?${query}`, null)).body;
    if (!Array.isArray(attachments) || attachments.length !== 1)
      throw new Error("scenario SDK must have exactly one native scene attachment");
    const attachment = decodeSceneConnectionAttachment(attachments[0]);
    const member = JSON.parse(
      await owner.sql(
        `SELECT row_to_json(m) FROM (SELECT principal_id, membership_id, persona_id, roles, grants, privacy_ceiling
           FROM clockgrove.world_memberships
          WHERE world_id = '${owner.scope.worldId}' AND timeline_id = '${owner.scope.timelineId}'
            AND principal_id = '${attachment.principalId}' AND revoked_at IS NULL) m`,
      ),
    );
    const context = constructTrustedExecutionContext({
      version: 1,
      ...owner.scope,
      principalId: member.principal_id,
      worldMembershipId: member.membership_id,
      ...(member.persona_id === null ? {} : { personaId: member.persona_id }),
      roles: member.roles,
      grants: ["runtime:world-observe"],
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      correlationId: `scenario-projection-${key}`,
      requestId: `scenario-projection-${key}`,
      codeVersion: "test",
      protocolVersion: 1,
      ...testPlayerCaller,
    });
    const expected = await owner.withSqlClient((client) =>
      new PostgreSqlSceneStreamReader(client).read(
        attachment,
        null,
        context,
        sceneAuthorityFacts(member.grants, member.privacy_ceiling, attachment.talkRefused === true),
      ),
    );
    expect(projection).toEqual(expected.projection);
  } finally {
    client.disconnect();
  }
  return inspected;
}

/** The declared cut is the final authored step, before this independent branch advance. */
export async function scenarioClientAndBranch(owner: NativeWorldOwner, key: string) {
  const query = new URLSearchParams(owner.scope);
  expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
    settled: true,
  });
  await assertScenarioPrivacy(
    owner.sql,
    owner.scope,
    "principal-runtime",
    key.startsWith("differential-perception-"),
  );
  const inspected = await scenarioProjection(owner, key);
  const canonical = inspected.partition.document.state;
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

export async function verifyBranchAsMember(
  owner: NativeWorldOwner,
  timelineId: string,
  partitionId: string,
  mode: "exact" | "diagnostic" = "exact",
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
  return withClient(owner.fixture.environment, (client) =>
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
      mode,
    ),
  );
}
