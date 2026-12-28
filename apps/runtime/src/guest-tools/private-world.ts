import { WORLD_ENTRIES, WORLD_TIMES } from "@clockgrove/application";
import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../guest-shared.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, key, kind, list, message, text } from "./schema.js";
import { join } from "./shared-join.js";
import { defineSharedTool, SharedRefusal, sharedScope } from "./shared-play.js";

type Player = Pick<GuestToolContext, "shared" | "member">;

/** A guest of the town, new or `resume`d, before they start or enter a world of their own. */
async function townGuest({ shared: { required, charge }, member }: Player, resume?: string) {
  if (member) return { token: resume ?? "town", town: await member.home() };
  const identity =
    resume === undefined
      ? await required("games", GUEST_PATH, undefined, {})
      : await required("games", GUEST_PATH, resume);
  const token = resume ?? String(identity.token);
  const town = sharedScope(identity.town ?? identity.scope);
  // A token for a private world is a town guest's already.
  if (JSON.stringify(town) === JSON.stringify(sharedScope(identity.scope)))
    await required("runtime", GUEST_JOIN_ROUTE, token, { ...town, privateEntry: true });
  await charge(token);
  return { token, town };
}

/** Exchanges the guest's token for one whose every shared_* call is in the world `answer` names. */
export async function inWorld(
  { shared: { required }, member }: Player,
  token: string,
  answer: Fields,
) {
  const { worldId, timelineId, spaceId } = message(answer.world) ?? {};
  const world = { worldId, timelineId, spaceId };
  if (member) return member.bind(world);
  return String((await required("games", GUEST_PATH, token, { world })).token);
}

/** A token may be bound to any place. Its issuer still identifies the home town. */
export async function playerHome({ shared, member }: Player, token: string) {
  if (member) return member.home();
  const identity = await shared.required("games", GUEST_PATH, token);
  return sharedScope(identity.town ?? identity.scope);
}

export async function playerWorlds(context: Player, token: string, home?: Fields) {
  const town = home ?? (await playerHome(context, token));
  const { shared } = context;
  await shared.charge(token);
  const answer = await shared.required("runtime", "/v1/runtime/private-worlds/list", token, {
    version: 1,
    ...town,
  });
  return list(answer.worlds);
}

/** Use the ordinary look so that cover, light and the player's senses still apply. */
export async function visibleCompany(context: Player, token: string, world: Fields) {
  const { shared } = context;
  const bound = await inWorld(context, token, { world });
  try {
    const look = await shared.lookAt(bound, await shared.authorizedScope(bound));
    return [...look.people, ...(look.residents ?? [])].map(({ name }) => name);
  } catch (error) {
    if (!(error instanceof SharedRefusal)) throw error;
    return null;
  }
}

/** A refusal after the guest was admitted carries their token, so the same guest can try again. */
async function carrying<T>(token: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SharedRefusal && error.body.token === undefined)
      throw new SharedRefusal({ ...error.body, token });
    throw error;
  }
}

defineSharedTool({
  name: "start_world",
  commands: ["visitor.join"],
  description:
    "Start a world of your own from this world's pack and join it. It is the same kind of world, with its own people and its own story from the beginning. entry says who else may come: `invited` (the default), `anyone` who has its worldId, or `one`, you alone. time, where the world leaves it to you, says how its time runs: `own` (the default), by itself, or `play`, only as you act, waiting for you between. Returns world, the invitation to pass on (unless `one`), and what shared_join returns; its token plays in the new world with every shared_* tool. Pass a new key of your choosing, and that same key again only when unsure the first call went through: it answers with the same world and, while leading, a new invitation in place of the last. To restart or give up a world, send token, privateWorldId and operation (restart or give-up). Ask the player the returned question before repeating with their confirmation. Friends each do the same for restart, then the starter repeats their confirmation.",
  properties: {
    token: text,
    entry: kind(...WORLD_ENTRIES),
    time: kind(...WORLD_TIMES),
    key,
    operation: kind("restart", "give-up"),
    privateWorldId: text,
    confirmation: text,
  },
  run: async (
    shared,
    { token: resume, name, entry, time, key: chosen, operation, privateWorldId, confirmation },
    context,
  ) => {
    const { token, town } = await townGuest(context, resume);
    return carrying(token, async () => {
      const started = await shared.required("runtime", "/v1/runtime/private-worlds/start", token, {
        version: 1,
        ...town,
        ...(operation !== undefined ? { operation } : { key: chosen ?? crypto.randomUUID() }),
        ...(privateWorldId !== undefined && { privateWorldId }),
        ...(confirmation !== undefined && { confirmation }),
        ...(entry !== undefined && { entry }),
        ...(time !== undefined && { time }),
      });
      if (started.status !== undefined) return { ...started, token };
      const { world, invitation } = started;
      const joined = await join(
        shared,
        await inWorld(context, token, started),
        undefined,
        name,
        context.member,
      );
      return {
        world,
        worldName: started.worldName,
        entry: started.entry,
        ...(invitation !== undefined && { invitation }),
        ...joined,
      };
    });
  },
  optional: ["token", "entry", "time", "key", "operation", "privateWorldId", "confirmation"],
});

type Entry = {
  name?: string;
  token?: string;
  invitation?: string;
  worldId?: string;
  allowSkip?: boolean;
};

/** Retain the entry policy and admission checks when resuming a listed private world. */
export async function enterWorld(
  shared: Player["shared"],
  { token: resume, name, invitation, worldId, allowSkip }: Entry,
  context: GuestToolContext,
  selected?: Fields,
): Promise<Fields> {
  const { token, town } = await townGuest(context, resume);
  return carrying(token, async () => {
    const entered = await shared.required("runtime", "/v1/runtime/private-worlds/enter", token, {
      version: 1,
      ...town,
      ...(invitation !== undefined && { invitation }),
      ...(worldId !== undefined && { privateWorldId: worldId }),
    });
    if (worldId && entered.as === "play") {
      const current =
        selected ??
        (await playerWorlds(context, token, town)).find((world) => world.worldId === worldId);
      if (current) entered.world = sharedScope({ ...current, tenantId: town.tenantId });
    }
    const bound = await inWorld(context, token, entered);
    const { world, as, entry } = entered;
    if (as === "play")
      return {
        world,
        worldName: entered.worldName,
        as,
        entry,
        ...(entered.skipQuestion && allowSkip === undefined
          ? {
              skipQuestion:
                "If time moves with play, may the others skip ahead without you? Use shared_sleep with allowSkip to answer.",
            }
          : {}),
        ...(await join(shared, bound, allowSkip, name, context.member)),
      };
    const scope = await shared.authorizedScope(bound);
    const look = await shared.lookAt(bound, scope);
    return { world, as, entry, token: bound, look, ...(await shared.perceptions(bound, scope)) };
  });
}

defineSharedTool<Entry>({
  name: "enter_world",
  commands: ["visitor.join"],
  description:
    "Enter a world someone started, by the invitation they gave you, or by its worldId when anyone may enter or you are in it already. An invitation to play joins you, as shared_join does; one to watch lets you look and wait there, and do nothing else. Returns world, as (`play` or `watch`), and a token that plays or watches there with every shared_* tool. Pass your token, if you have one, to stay the same visitor. Ask the player before passing allowSkip. If time moves with play, may the others skip ahead without you? Omission gives no new permission.",
  properties: { token: text, invitation: text, worldId: text, allowSkip: { type: "boolean" } },
  run: enterWorld,
  optional: ["token", "invitation", "worldId", "allowSkip"],
});

defineSharedTool({
  name: "invite_to_world",
  description:
    "Get a new invitation to the world you lead, to `play` in it (the default) or only to `watch`. It replaces the last invitation of that kind; people already in stay. Anyone who has its words may enter.",
  properties: { token: text, kind: kind("play", "watch") },
  run: async ({ required, scopeOf }, { token, kind: as }) =>
    required("runtime", "/v1/runtime/private-worlds/invite", token, {
      version: 1,
      ...(await scopeOf(token!)),
      ...(as !== undefined && { kind: as }),
    }),
  optional: ["kind"],
});

defineSharedTool<{ token: string; stepOut?: boolean; peer?: string; follow?: string }>({
  name: "shared_leave",
  commands: ["visitor.leave", "visitor.stand"],
  description:
    "Leave the world you are in. What you hold stays behind as the world's own rule says, and everyone near sees you go. shared_join with the same token brings you back. In a play clock world use stepOut: true to pause your participation instead. Name a peer by persona id to step them out instead of yourself. They learn who did it on return. This never grants permission to skip. For a following body, follow names a leader by persona id.",
  properties: { token: text, stepOut: { type: "boolean" }, peer: text, follow: text },
  optional: ["stepOut", "peer", "follow"],
  run: async ({ command, scopeOf }, { token, stepOut, peer, follow }) => ({
    outcome:
      stepOut || peer !== undefined || follow !== undefined
        ? await command(token, await scopeOf(token), "stand", {
            stepOut: true,
            ...(peer !== undefined && { peer }),
            ...(follow !== undefined && { follow }),
          })
        : await command(token, await scopeOf(token), "leave", {}),
  }),
});
