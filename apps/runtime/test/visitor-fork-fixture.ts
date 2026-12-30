import { decodeForkRequest } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { testPlayerCaller } from "./trusted-context.js";
import type { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

/** Give the fixture's reader fork rights on the source. */
export async function visitorFork(
  fixture: DatabaseFixture,
  world: Awaited<ReturnType<typeof visitorFixture>>,
) {
  const {
    target: { tenantId, worldId, timelineId },
    identity,
    route,
    sql,
  } = world;
  const roles = ["member"];
  const grants = ["runtime:world-command", "runtime:world-observe", "runtime:world-author"];
  const privacyCeiling = { version: 1, allowedCategories: ["public_scene", "private_cognition"] };
  await sql(`UPDATE clockgrove.world_memberships SET roles=ARRAY['${roles.join("','")}'],
  grants=ARRAY['${grants.join("','")}'], privacy_ceiling='${JSON.stringify(privacyCeiling)}'
  WHERE principal_id='reader' AND timeline_id='${timelineId}'`);
  return (forkRequestId: string) =>
    withClient(fixture.environment, (client) =>
      new PostgreSqlTimelineForks(client, { artifacts: new PostgreSqlArtifactStore(client) }).fork(
        constructTrustedExecutionContext({
          version: 1,
          tenantId,
          worldId,
          timelineId,
          spaceId: route.spaceId,
          ...identity,
          ...testPlayerCaller,
          roles,
          grants,
          privacyCeiling,
          correlationId: forkRequestId,
          requestId: forkRequestId,
          codeVersion: "test",
          protocolVersion: 1,
        }),
        decodeForkRequest({
          version: 1,
          tenantId,
          worldId,
          parentTimelineId: timelineId,
          forkRequestId,
        }),
      ),
    );
}

export async function settleVisitorRules(
  fixture: DatabaseFixture,
  world: Awaited<ReturnType<typeof visitorFixture>>,
  cut: bigint,
) {
  const { target, route } = world;
  await withClient(fixture.environment, async (client) => {
    const artifacts = new PostgreSqlArtifactStore(client);
    for (let remaining = cut; remaining > 0n; remaining--) {
      const pass = await recordCommittedRuleFirings(
        client,
        artifacts,
        { scope: { ...target, ...route }, partitionSequence: cut },
        { submit: () => Promise.reject(new Error("unexpected rule command")) },
        false,
      );
      if (!pass.continue) break;
    }
  });
}

export async function playCopy(
  fixture: DatabaseFixture,
  world: Awaited<ReturnType<typeof visitorFixture>>,
  branchTimelineId: string,
) {
  const {
    target: { tenantId, worldId },
    route,
    identity,
    authorization,
  } = world;
  const timelineId = decodeOpaqueId(branchTimelineId, "TimelineId");
  const scope = { tenantId, worldId, timelineId, partitionId: route.partitionId };
  await withClient(fixture.environment, async (client) => {
    const branches = new PostgreSqlBranchTimelines(client, {
      artifacts: new PostgreSqlArtifactStore(client),
      decodeResource,
    });
    await branches.materialize(
      constructTrustedExecutionContext({
        version: 1,
        tenantId,
        worldId,
        timelineId,
        spaceId: route.spaceId,
        ...identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "play",
        requestId: "play",
        codeVersion: "test",
        protocolVersion: 1,
      }),
      scope,
    );
  });
  return timelineId;
}
