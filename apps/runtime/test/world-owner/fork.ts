import { decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type ForkFailurePoint,
  PostgreSqlArtifactStore,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { testPlayerCaller } from "../trusted-context.js";
import { withClient } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

export function fixtureForkAuthor(owner: NativeWorldOwner, forkRequestId: string) {
  return constructTrustedExecutionContext({
    ...owner.scope,
    ...testPlayerCaller,
    version: 1,
    principalId: "principal-runtime",
    worldMembershipId: "membership-runtime",
    personaId: "persona-runtime",
    roles: ["world-member"],
    grants: ["runtime:world-author"],
    privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
    correlationId: forkRequestId,
    requestId: forkRequestId,
    codeVersion: "test",
    protocolVersion: 1,
  });
}

export function fixtureForkRequest(owner: NativeWorldOwner, forkRequestId: string) {
  return decodeForkRequest({
    version: 1,
    forkRequestId,
    tenantId: owner.scope.tenantId,
    worldId: owner.scope.worldId,
    parentTimelineId: owner.scope.timelineId,
  });
}

export function forkFixtureWorld(
  owner: NativeWorldOwner,
  forkRequestId: string,
  context = fixtureForkAuthor(owner, forkRequestId),
  failAt?: ForkFailurePoint,
) {
  return withClient(owner.fixture.environment, (client) => {
    const forks = new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    });
    return forks.fork(context, fixtureForkRequest(owner, forkRequestId), failAt ? { failAt } : {});
  });
}

/** Forks as a world member holding runtime:world-author, on a runtime connection of its own. */
export async function forkAsFixtureMember(
  owner: NativeWorldOwner,
  forkRequestId: string,
  failAt?: ForkFailurePoint,
  ceiling?: readonly string[],
) {
  const member = JSON.parse(
    await owner.sql(
      `SELECT row_to_json(m) FROM (SELECT principal_id, membership_id, roles, grants, privacy_ceiling
         FROM clockgrove.world_memberships
        WHERE world_id = '${owner.scope.worldId}' AND revoked_at IS NULL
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
  return forkFixtureWorld(owner, forkRequestId, context, failAt);
}
