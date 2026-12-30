import { WORLD_ENTRIES, WORLD_TIMES } from "@clockgrove/application";
import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../guest-shared.js";
import { inWorld, playerHome, playerWorlds } from "./player-worlds.js";
import type { GuestToolContext } from "./registry.js";
import { FILE_WORDS, type Fields, key, kind, text } from "./schema.js";
import { join } from "./shared-join.js";
import { defineSharedTool, SharedRefusal, sharedScope } from "./shared-play.js";

type Player = Pick<GuestToolContext, "shared" | "member">;

/** A guest of the town, new or `resume`d, before they start or enter a world of their own. */
export async function townGuest({ shared: { required, charge }, member }: Player, resume?: string) {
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
    "Start a world of your own from this world's pack and join it. It is the same kind of world, with its own people and its own story from the beginning. entry says who else may come: `invited` (the default), `anyone` who has its worldId, or `one`, you alone. time, where the world leaves it to you, says how its time runs: `own` (the default), by itself, or `play`, only as you act, waiting for you between. Returns world, the invitation to pass on (unless `one`), and what shared_join returns; its token plays in the new world with every shared_* tool. To be able to ask again safely, pass a new key of your choosing with the player's token: the same token and key answer with the same world and, while leading, a new invitation in place of the last. A key without a token starts nothing and is refused with a new token (`token-needed`): call again with that token and the same key. To restart or give up a world, send token, privateWorldId and operation (restart or give-up). Ask the player the returned question before repeating with their confirmation. Friends each do the same for restart, then the starter repeats their confirmation." +
    FILE_WORDS,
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
    // A key is its player's own. One who has no token yet would be someone new on every repeat, and
    // each would start another world: they get their token first, and nothing is started.
    if (chosen !== undefined && resume === undefined)
      throw new SharedRefusal({
        ok: false,
        status: 409,
        error: "token-needed",
        reason: "Nothing was started. Call again with this token and the same key.",
        token: (await shared.required("games", GUEST_PATH, undefined, {})).token,
      });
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
      const own = {
        world,
        worldName: started.worldName,
        entry: started.entry,
        ...(invitation !== undefined && { invitation, validUntil: started.validUntil }),
      };
      const bound = await inWorld(context, token, started);
      try {
        return { ...own, ...(await join(shared, bound, undefined, name, context.member)) };
      } catch (error) {
        // The world stands without its starter: they go on in it, rather than start another.
        if (error instanceof SharedRefusal)
          throw new SharedRefusal({ ...own, token: bound, ...error.body });
        throw error;
      }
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
  admitted?: Awaited<ReturnType<typeof townGuest>>,
): Promise<Fields> {
  const { token, town } =
    selected && resume
      ? { token: resume, town: sharedScope(selected.home) }
      : (admitted ?? (await townGuest(context, resume)));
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
        ...(await join(shared, bound, allowSkip, name, context.member).catch((error: unknown) => {
          if (error instanceof SharedRefusal) throw new SharedRefusal({ ...error.body, token });
          throw error;
        })),
      };
    const scope = await shared.authorizedScope(bound);
    const look = await shared.lookAt(bound, scope);
    return {
      world,
      as,
      entry,
      token: bound,
      narrator: look.narrator ?? null,
      look,
      ...(await shared.perceptions(bound, scope)),
    };
  });
}

defineSharedTool<Entry>({
  name: "enter_world",
  commands: ["visitor.join"],
  description:
    "Enter a world someone started, by the invitation they gave you, or by its worldId when anyone may enter or you are in it already. An invitation to play joins you, as shared_join does; one to watch lets you look and wait there, and do nothing else. Returns world, as (`play` or `watch`), and a token that plays or watches there with every shared_* tool. Pass your token, if you have one, to stay the same visitor. Ask the player before passing allowSkip. If time moves with play, may the others skip ahead without you? Omission gives no new permission." +
    FILE_WORDS,
  properties: { token: text, invitation: text, worldId: text, allowSkip: { type: "boolean" } },
  run: enterWorld,
  optional: ["token", "invitation", "worldId", "allowSkip"],
});

defineSharedTool<{
  token: string;
  kind?: string;
  withdraw?: boolean;
  singleUse?: boolean;
  personId?: string;
}>({
  name: "invite_to_world",
  description:
    "Invite people to the world you lead to play (default) or watch until validUntil (UTC). Each invitation stays open independently. Set singleUse for one admission. To readmit a removed player, pass their persona id as personId for a single-use play invitation only they can use. Set withdraw to end all invitations of this kind.",
  properties: {
    token: text,
    kind: kind("play", "watch"),
    withdraw: { type: "boolean" },
    singleUse: { type: "boolean" },
    personId: text,
  },
  run: async ({ required, scopeOf }, { token, kind: as, withdraw, singleUse, personId }) =>
    required("runtime", "/v1/runtime/private-worlds/invite", token, {
      version: 1,
      ...(await scopeOf(token)),
      ...(withdraw && { withdraw }),
      ...(singleUse && { singleUse }),
      ...(personId !== undefined && { personId }),
      ...(as !== undefined && { kind: as }),
    }),
  optional: ["kind", "withdraw", "singleUse", "personId"],
});

defineSharedTool<{
  token: string;
  stepOut?: boolean;
  peer?: string;
  follow?: string;
  permanent?: boolean;
}>({
  name: "shared_leave",
  commands: ["visitor.leave", "visitor.stand"],
  description:
    "Leave the world you are in. What you hold stays behind as the world's own rule says, and everyone near sees you go. shared_join with the same token brings you back unless you set permanent: true in a private world. Another player must remain to lead. Then only a new play invitation lets you return. In a play clock world use stepOut: true to pause your participation instead. Name a peer by persona id to step them out instead of yourself. They learn who did it on return. This never grants permission to skip. For a following body, follow names a leader by persona id.",
  properties: {
    token: text,
    stepOut: { type: "boolean" },
    peer: text,
    follow: text,
    permanent: { type: "boolean" },
  },
  optional: ["stepOut", "peer", "follow", "permanent"],
  run: async ({ command, scopeOf, ask }, { token, stepOut, peer, follow, permanent }, context) => {
    const scope = await scopeOf(token);
    const temporary = stepOut || peer !== undefined || follow !== undefined;
    if (permanent && (temporary || scope.worldId === (await playerHome(context)).worldId))
      throw new SharedRefusal({
        ok: false,
        status: 409,
        error: "invalid-departure",
        reason: "Leave permanently only for yourself in a private world, without stepping out.",
      });
    if (temporary)
      return {
        outcome: await command(token, scope, "stand", {
          stepOut: true,
          ...(peer !== undefined && { peer }),
          ...(follow !== undefined && { follow }),
        }),
      };
    const leaveId = context.beforeLeave ? crypto.randomUUID() : undefined;
    if (leaveId) await context.beforeLeave?.(token, leaveId);
    const outcome = await command(
      token,
      scope,
      "leave",
      permanent ? { permanent } : {},
      undefined,
      undefined,
      undefined,
      { attempt: 1, leaveId },
    ).catch((error: unknown) => {
      if (error instanceof SharedRefusal) return error;
      throw error;
    });
    // Someone who only watches has no body to take out, so no act does it.
    if (
      (outcome instanceof SharedRefusal || outcome.status === "refused") &&
      (await ask("/v1/runtime/private-worlds/leave", token, { version: 1, ...scope, leaveId }))
        .status === 200
    )
      return {
        stoppedWatching: true,
        outcome: { status: "committed", text: "You no longer watch this world." },
      };
    if (outcome instanceof SharedRefusal) throw outcome;
    return { outcome };
  },
});
