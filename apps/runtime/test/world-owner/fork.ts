import { decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlTimelineForks } from "@clockgrove/persistence";
import { testPlayerCaller } from "../trusted-context.js";
import { connect } from "../world-fixture.js";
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

export async function forkFixtureWorld(owner: NativeWorldOwner, forkRequestId: string) {
  const request = decodeForkRequest({
    version: 1,
    forkRequestId,
    tenantId: owner.scope.tenantId,
    worldId: owner.scope.worldId,
    parentTimelineId: owner.scope.timelineId,
  });
  const context = fixtureForkAuthor(owner, forkRequestId);
  const client = connect(owner.fixture.environment);
  try {
    return await new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    }).fork(context, request);
  } finally {
    await client.close();
  }
}
