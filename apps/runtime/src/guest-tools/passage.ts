import { GUEST_PATH } from "../guest-shared.js";
import { type Fields, message } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

/**
 * The result of a way into another place of the world, with a token that plays there. It grants
 * nothing, as their membership of that place does, and is made anew on every repeat, never kept.
 */
export async function withPassage(
  shared: Pick<SharedPlay, "authorizedScope" | "required">,
  token: string,
  result: Fields,
): Promise<Fields> {
  const crossing = message(message(result.outcome)?.crossing);
  if (crossing === undefined) return result;
  const { worldId, timelineId } = await shared.authorizedScope(token);
  const world = { worldId, timelineId, spaceId: crossing.spaceId };
  return { ...result, token: (await shared.required("games", GUEST_PATH, token, { world })).token };
}
