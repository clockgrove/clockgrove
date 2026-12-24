import { decodeForkRequest } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type ForkFailurePoint,
  PostgreSqlArtifactStore,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { expect } from "vitest";
import { testPlayerCaller } from "../trusted-context.js";
import { advanceCommand, withClient } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";
export interface FixtureBelief {
  eventId: string;
  beliefId: string;
  revision: number;
  payload: Record<string, unknown>;
}
export async function consumeFixtureMeal(
  owner: NativeWorldOwner,
  timelineId: string,
  commandId: string,
  at: bigint,
) {
  const timeline = decodeOpaqueId(timelineId, "TimelineId");
  const eat = async () => {
    const command = advanceCommand(
      owner.world,
      commandId,
      at,
      BigInt(
        await owner.sql(
          `SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${timelineId}'`,
        ),
      ),
    );
    return owner.submit(
      {
        ...command,
        target: { ...command.target, timelineId: timeline },
        type: "resource.consume",
        payload: {
          schemaVersion: 1,
          objectId: "fixture.snack-dish",
          consumerId: "fixture.keeper",
          kind: "food",
          quantity: 1,
        },
      },
      { timelineId },
    );
  };
  // The world's own due work can commit between the read and the act: read again, as a client does.
  let eaten = await eat();
  if (eaten.status === 409 && (eaten.body as { kind?: unknown }).kind === "partition")
    eaten = await eat();
  expect(eaten.status, JSON.stringify(eaten.body)).toBe(200);
}
export async function prepareFixtureCognition(
  owner: NativeWorldOwner,
  mealCommandId = "meal",
  mealTime = 8_700_000_000n,
): Promise<FixtureBelief> {
  await owner.sql(`UPDATE clockgrove.world_memberships
    SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author',
      'runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
    privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","operator_evidence"]}'`);
  const advanced = await owner.submit(
    advanceCommand(owner.world, `before-${mealCommandId}`, mealTime, null, {
      maxInputs: 1024,
      maxEvents: 4096,
    }),
  );
  expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
  await consumeFixtureMeal(owner, owner.scope.timelineId, mealCommandId, mealTime);
  const query = new URLSearchParams(owner.scope);
  expect((await owner.request(`/scene/rule-passes?${query}`, null)).body).toEqual({
    settled: true,
  });
  await owner.request(`/scene/perception-passes?${query}`, null);
  return JSON.parse(
    await owner.sql(`SELECT json_build_object('eventId',event_id,
    'beliefId',payload->>'beliefId','revision',(payload->>'revision')::int,'payload',payload)
    FROM clockgrove.cognitive_events WHERE actor_id='fixture.keeper' AND event_type='BeliefRevised'
      AND payload->'proposition'->>'subject'='fixture.snack-dish'
    ORDER BY actor_sequence DESC LIMIT 1`),
  ) as FixtureBelief;
}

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

export function fixtureForkRequest(
  owner: NativeWorldOwner,
  forkRequestId: string,
  modelCallLimit?: number,
) {
  return decodeForkRequest({
    version: 1,
    forkRequestId,
    tenantId: owner.scope.tenantId,
    worldId: owner.scope.worldId,
    parentTimelineId: owner.scope.timelineId,
    ...(modelCallLimit === undefined ? {} : { modelCallLimit }),
  });
}

export function forkFixtureWorld(
  owner: NativeWorldOwner,
  forkRequestId: string,
  context = fixtureForkAuthor(owner, forkRequestId),
  failAt?: ForkFailurePoint,
  modelCallLimit?: number,
) {
  return withClient(owner.fixture.environment, (client) => {
    const forks = new PostgreSqlTimelineForks(client, {
      artifacts: new PostgreSqlArtifactStore(client),
    });
    return forks.fork(
      context,
      fixtureForkRequest(owner, forkRequestId, modelCallLimit),
      failAt ? { failAt } : {},
    );
  });
}

/** Forks as a world member holding runtime:world-author, on a runtime connection of its own. */
export async function forkAsFixtureMember(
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
        WHERE world_id = '${owner.scope.worldId}' AND timeline_id = '${owner.scope.timelineId}' AND revoked_at IS NULL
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
  return forkFixtureWorld(owner, forkRequestId, context, failAt, modelCallLimit);
}
