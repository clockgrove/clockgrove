import { decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlTimelineForks } from "@clockgrove/persistence";
import { testPlayerCaller } from "./trusted-context.js";
import type { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

/** Give the fixture's reader owner inspection rights on the source. */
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
  const roles = ["member", "owner"];
  const grants = [
    "runtime:world-command",
    "runtime:world-observe",
    "runtime:world-author",
    "runtime:world-inspect",
  ];
  const privacyCeiling = { version: 1, allowedCategories: ["public_scene", "private_cognition"] };
  await sql(`UPDATE clockgrove.world_memberships SET roles=ARRAY['${roles.join("','")}'],
  grants=ARRAY['${grants.join("','")}'], privacy_ceiling='${JSON.stringify(privacyCeiling)}'
  WHERE principal_id='reader' AND timeline_id='${timelineId}'`);
  return (forkRequestId: string, journalPosition?: string) =>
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
          ...(journalPosition && { journalPosition }),
        }),
      ),
    );
}
