import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { CommonsState } from "@clockgrove/domain";
import { lookAsVisitor } from "@clockgrove/kernel";
import { mutedPlayers } from "@clockgrove/persistence";
import type { Look } from "./visitor-looks/family.js";

export { type LivingScene, livingLook } from "@clockgrove/kernel";

/** Filter the words on a copy for this reader, preserving names used to find rooms and things. */
export function visibleCommons(commons: CommonsState, muted: ReadonlySet<string>): CommonsState {
  if (!muted.size) return commons;
  function visible<T extends { descriptionBy?: string; name: string }>(item: T) {
    return item.descriptionBy && muted.has(item.descriptionBy)
      ? { ...item, description: item.name }
      : item;
  }
  return { ...commons, rooms: commons.rooms.map(visible), objects: commons.objects.map(visible) };
}

/** Project only after the shared place cache has received the unmodified state. */
export async function visibleLook<T extends Look>(
  look: T,
  context?: TrustedExecutionContext,
  muted?: ReadonlySet<string>,
): Promise<T> {
  const { state, sight, view } = look;
  const commons = state.commons;
  if (!context || !commons || (!commons.rooms.length && !commons.objects.length)) return look;
  const visible = visibleCommons(
    commons,
    muted ?? look.requests?.muted ?? (await mutedPlayers(look.client, context)),
  );
  if (visible === commons) return look;
  const room = visible.rooms.find((item) => item.spaceId === view.spaceId);
  const filtered = { ...state, commons: visible };
  if (!room || commons.rooms.includes(room)) return { ...look, state: filtered };
  const policy = {
    ...sight.policy,
    spaces: sight.policy.spaces.map((space) =>
      space.id === room.spaceId ? { ...space, description: room.description } : space,
    ),
  };
  const shown = lookAsVisitor(policy, sight.anchor, filtered, sight.possessions, sight.observer);
  return {
    ...look,
    state: filtered,
    sight: { ...sight, policy },
    view: shown.ok ? shown : { ...view, description: "" },
  };
}
