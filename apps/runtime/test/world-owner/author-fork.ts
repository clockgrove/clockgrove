import { decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type ForkFailurePoint,
  PostgreSqlArtifactStore,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { testPlayerCaller } from "../trusted-context.js";
import { connect } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

export const forkTestRequest = (
  owner: NativeWorldOwner,
  forkRequestId: string,
  modelCallLimit?: number,
) =>
  decodeForkRequest({
    version: 1,
    forkRequestId,
    ...(modelCallLimit === undefined ? {} : { modelCallLimit }),
    tenantId: owner.scope.tenantId,
    worldId: owner.scope.worldId,
    parentTimelineId: owner.scope.timelineId,
  });

/** Forks as a world member holding runtime:world-author, on a runtime connection of its own. */
export async function forkAsAuthor(
  owner: NativeWorldOwner,
  forkRequestId: string,
  {
    failAt,
    ceiling,
    modelCallLimit,
  }: { failAt?: ForkFailurePoint; ceiling?: readonly string[]; modelCallLimit?: number } = {},
) {
  const member = JSON.parse(
    await owner.sql(
      `SELECT row_to_json(m) FROM (SELECT principal_id, membership_id, roles, grants, privacy_ceiling
         FROM clockgrove.world_memberships
        WHERE tenant_id = '${owner.scope.tenantId}' AND world_id = '${owner.scope.worldId}'
          AND timeline_id = '${owner.scope.timelineId}' AND space_id = '${owner.scope.spaceId}' AND revoked_at IS NULL
          AND 'runtime:world-author' = ANY(grants) ORDER BY principal_id LIMIT 1) m`,
    ),
  );
  const context = constructTrustedExecutionContext({
    version: 1,
    tenantId: owner.scope.tenantId,
    principalId: member.principal_id,
    worldMembershipId: member.membership_id,
    worldId: owner.scope.worldId,
    timelineId: owner.scope.timelineId,
    roles: member.roles,
    grants: member.grants,
    privacyCeiling:
      ceiling === undefined
        ? member.privacy_ceiling
        : { version: 1, allowedCategories: [...ceiling] },
    correlationId: forkRequestId,
    requestId: forkRequestId,
    codeVersion: "test",
    protocolVersion: 1,
    ...testPlayerCaller,
  });
  const client = connect(owner.fixture.environment);
  try {
    const forks = new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    });
    return await forks.fork(
      context,
      forkTestRequest(owner, forkRequestId, modelCallLimit),
      failAt ? { failAt } : {},
    );
  } finally {
    await client.close();
  }
}
