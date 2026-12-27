import { GUEST_PATH } from "../guest-shared.js";
import type { GuestToolContext } from "./registry.js";
import { type Fields, message } from "./schema.js";

/**
 * The result of a way into another place of the world, with a token that plays there. It grants
 * nothing, as their membership of that place does, and is made anew on every repeat, never kept.
 */
export async function withPassage(
  { shared, member }: Pick<GuestToolContext, "shared" | "member">,
  token: string,
  result: Fields,
): Promise<Fields> {
  const outcome = message(result.outcome);
  const spaceId = message(outcome?.crossing)?.spaceId ?? message(outcome?.undone)?.spaceId;
  if (spaceId === undefined) return result;
  const { worldId, timelineId } = await shared.authorizedScope(token);
  const world = { worldId, timelineId, spaceId };
  if (member) return { ...result, token: await member.bind(world) };
  return { ...result, token: (await shared.required("games", GUEST_PATH, token, { world })).token };
}
