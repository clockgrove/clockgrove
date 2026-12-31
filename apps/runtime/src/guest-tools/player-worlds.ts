import { GUEST_PATH } from "../guest-shared.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, list, message } from "./schema.js";
import { SharedRefusal, sharedScope } from "./shared-play.js";

type Player = Pick<GuestToolContext, "shared" | "member">;

/** Exchanges the guest's token for one whose every play_* call is in the world `answer` names. */
export async function inWorld(
  { shared: { required }, member }: Player,
  token: string,
  answer: Fields,
) {
  const { tenantId, worldId, timelineId, spaceId } = message(answer.world) ?? {};
  const world = { tenantId, worldId, timelineId, spaceId };
  if (member) return member.bind(world);
  return String((await required("games", GUEST_PATH, token, { world })).token);
}

/** A token may be bound to any place. Its issuer still identifies the home town. */
export async function playerHome({ shared, member }: Player) {
  if (member) return member.home();
  const { scope } = await shared.required("games", "/internal/guest-scope");
  return sharedScope(scope);
}

export async function playerWorlds(
  context: Player,
  token: string,
  home?: Fields,
  priorOnly = false,
) {
  const { shared } = context;
  // An unlisted ID may belong to a first-time program guest. Charge after choosing
  // their town, once they have an identity there.
  if (!priorOnly) await shared.charge(token);
  const { scope, homes } = await shared.required("games", "/internal/guest-scope");
  const town = home ?? sharedScope(scope);
  const towns = [
    ...(priorOnly ? [] : [town]),
    ...list(homes)
      .filter((home) => home.worldId !== town.worldId)
      .map((home) => sharedScope(home)),
  ];
  const groups = await Promise.all(
    towns.map(async (home) => {
      try {
        const answer = await shared.required("runtime", "/v1/runtime/private-worlds/list", token, {
          version: 1,
          ...home,
        });
        return list(answer.worlds).map(
          (world): Fields => ({ ...world, tenantId: home.tenantId, home }),
        );
      } catch (error) {
        // An installation may have towns this player never joined.
        if (
          error instanceof SharedRefusal &&
          ((towns.length > 1 && error.body.status === 403) ||
            (priorOnly && (error.body.status === 401 || error.body.status === 403)))
        )
          return [];
        throw error;
      }
    }),
  );
  const worlds = groups.flat();
  if (priorOnly && worlds.length) await shared.charge(token);
  return worlds.sort((a, b) => String(b.lastVisit).localeCompare(String(a.lastVisit)));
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
