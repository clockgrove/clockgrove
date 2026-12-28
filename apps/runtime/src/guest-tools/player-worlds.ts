import { GUEST_PATH } from "../guest-shared.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, list, message } from "./schema.js";
import { SharedRefusal, sharedScope } from "./shared-play.js";

type Player = Pick<GuestToolContext, "shared" | "member">;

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
