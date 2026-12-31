import type { LivingInputs } from "@clockgrove/contracts/client";
import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../guest-shared.js";
import { inWorld, playerWorlds } from "./player-worlds.js";
import type { GuestToolContext } from "./registry.js";
import type { Fields } from "./schema.js";
import { join } from "./shared-join.js";
import { SharedRefusal, sharedScope } from "./shared-play.js";

type Player = Pick<GuestToolContext, "shared" | "member">;

/** A guest of the town, new or `resume`d, before they start or enter a world of their own. */
export async function townGuest({ shared: { required, charge }, member }: Player, resume?: string) {
  if (member) return { token: resume ?? "world", town: await member.home() };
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

export async function startWorld(
  shared: Player["shared"],
  resume: string | undefined,
  name: string | undefined,
  args: LivingInputs["play_start"],
  context: GuestToolContext,
): Promise<Fields> {
  const { entry, time, key: chosen, operation, privateWorldId, confirmation } = args;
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
}
