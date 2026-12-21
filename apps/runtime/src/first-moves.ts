import type { playerAnswer } from "./private-game-view.js";

type View = ReturnType<typeof playerAnswer>;

const howTo =
  "Choose a suggestion to check your surroundings or yourself without spending a turn. Look lists exits, things, people and actions. To play, send one action at a time using the listed IDs. Look again after each turn to see what changed.";

/** Even a pickup can solve a puzzle. Offer only reads of the player's own answer. */
export function firstMoves({ guestId, look }: Pick<View, "guestId" | "look">) {
  const object = look.ok && look.entities[0];
  const suggestions = [
    { kind: "status" as const, characterId: guestId },
    { kind: "inventory" as const, characterId: guestId },
    ...(object ? [{ kind: "examine" as const, objectId: object.id }] : []),
  ];
  return { howTo, suggestions };
}

export function observation(
  answer: View,
  action: { kind?: unknown; objectId?: unknown; characterId?: unknown },
) {
  if (action.kind === "examine") {
    const object = answer.look.ok && answer.look.entities[0];
    return object && object.id === action.objectId ? object.description : undefined;
  }
  if (action.characterId !== answer.guestId) return undefined;
  if (action.kind === "status")
    return `Turn ${answer.turn}. Score ${answer.score}. Light: ${answer.light}.`;
  if (action.kind === "inventory")
    return answer.inventory.length
      ? `You carry ${answer.inventory.map(({ name }) => name).join(", ")}.`
      : "You carry nothing.";
  return undefined;
}
