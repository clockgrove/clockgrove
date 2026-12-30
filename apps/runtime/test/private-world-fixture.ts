import type { TalkReceipt } from "@clockgrove/contracts";
import { expect } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import type { NativeWorldOwner } from "./world-owner/native-harness.js";

const OWNER_CEILING = `'{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`;
/** The person who starts the private world: a player of the town, not one of its owners. */
export const PERSON = "outsider-session-token";

export function privatePersona(town: NativeWorldOwner, worldId: string, who?: typeof PERSON) {
  const principal = who === PERSON ? "principal-outsider" : "principal-runtime";
  return town.sql(
    `SELECT DISTINCT persona_id FROM clockgrove.world_memberships WHERE world_id='${worldId}' AND principal_id='${principal}'`,
  );
}

/**
 * A world a player of `town` starts over HTTP, as the harness drives a town: the same routes under
 * the private world's scope. Calls are the town owner's unless they name PERSON: with `invited`
 * PERSON has asked them in to play, and otherwise they have an owner's views there and no more.
 */
export async function startPrivateWorld(town: NativeWorldOwner, invited = false) {
  const { tenantId } = town.scope;
  await town.sql(`
    INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person) VALUES ('${tenantId}', 1);
    INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('${tenantId}', 'principal-outsider') ON CONFLICT DO NOTHING;
    INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-person-'||md5(space_id),'persona-person','{world-member}',
        '{runtime:world-observe,runtime:world-command}','{"version":1,"allowedCategories":["public_scene","conversation"]}',now()
      FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';
    UPDATE clockgrove.world_memberships SET roles=array_append(roles,'owner'), privacy_ceiling=${OWNER_CEILING},
      grants=ARRAY(SELECT DISTINCT unnest(grants||'{runtime:world-observe,runtime:world-command,runtime:world-inspect,runtime:world-move-object}'))
      WHERE principal_id='principal-runtime'`);
  const started = await town.request(
    "/v1/runtime/private-worlds/start",
    { version: 1, ...town.scope, key: "mine", entry: "invited" },
    PERSON,
  );
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const { world: scope, invitation } = started.body as {
    world: NativeWorldOwner["scope"];
    invitation: string;
  };
  expect(scope.worldId).not.toBe(town.scope.worldId);
  const enter = (way: object) =>
    town.request("/v1/runtime/private-worlds/enter", { version: 1, ...town.scope, ...way });
  expect((await enter({ privateWorldId: scope.worldId })).status).toBe(403);
  if (invited)
    expect(await enter({ invitation })).toMatchObject({ status: 200, body: { as: "play" } });
  return { ...(await privateWorld(town, scope)), enter };
}

/** The started world `scope` names, driven through `town`'s runtime, which may have restarted since. */
export async function privateWorld(
  town: NativeWorldOwner,
  scope: NativeWorldOwner["scope"],
  commandPrefix = "private",
) {
  // A client names the place's route as the runtime last gave it out.
  const epoch = await town.sql(
    `SELECT DISTINCT routing_epoch FROM clockgrove.timeline_partitions WHERE world_id='${scope.worldId}'`,
  );
  const post = (path: string, fields: object = {}, credential?: string) =>
    town.request(`/v1/runtime/${path}`, { version: 1, ...scope, ...fields }, credential);
  // The town itself may be driven this way too, and a command's id is its own among both.
  const named = scope.worldId === town.scope.worldId ? "town" : commandPrefix;
  let commands = 0;
  /** One world command and its answer, and then every perception it owes its characters. */
  const command = async (type: string, payload: object, credential?: string, status = 200) => {
    // A join needs no revision of the place, which a running clock moves on.
    const revision =
      type === "visitor.join"
        ? null
        : BigInt(
            await town.sql(
              `SELECT revision FROM clockgrove.partition_states WHERE world_id='${scope.worldId}' AND space_id='${scope.spaceId}'`,
            ),
          );
    const key = `${named}-${++commands}`;
    const { target, ...envelope } = advanceCommand(town.world, key, 0n, revision);
    const { worldId, timelineId } = scope;
    const result = await town.submit(
      {
        ...envelope,
        target: { ...target, worldId, timelineId, id: worldId } as typeof target,
        type,
        payload: { schemaVersion: 1, ...payload },
      },
      { ...scope, routingEpoch: epoch, authorityEpoch: epoch },
      credential,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(status);
    await perceive();
    return { commandId: envelope.commandId, body: result.body };
  };
  const act = async (...sent: Parameters<typeof command>) => (await command(...sent)).commandId;
  const perceive = async () => {
    const passes = `/scene/perception-passes?${new URLSearchParams(scope)}`;
    expect((await town.request(passes, null)).status).toBe(200);
  };
  let messages = 0;
  /** One Talk turn with `actorId` in a new conversation; the harness's scripted model answers. */
  const talk = async (actorId: string, text: string, credential?: string) => {
    const created = await post("conversations/create", { actorId }, credential);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const { sessionId } = created.body as { sessionId: string };
    const said = { sessionId, messageId: `ask-${++messages}`, text };
    const talked = await post("talk", said, credential);
    expect(talked.status, JSON.stringify(talked.body)).toBe(200);
    await perceive();
    return talked.body as TalkReceipt;
  };
  return { scope, post, act, command, talk };
}
