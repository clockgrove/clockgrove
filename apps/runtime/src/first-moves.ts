import type { playerAnswer } from "./private-game-view.js";

type View = ReturnType<typeof playerAnswer>;

/** A thing a look body lists, by the id its actions take. */
type Thing = { id: string; description: string };

const howTo =
  "Choose a suggestion to check your surroundings or yourself without spending a turn. Look lists exits, things, people and actions. To play, send one action at a time using the listed IDs. Look again after each turn to see what changed.";

/**
 * Even a pickup can solve a puzzle. Offer only reads of the player's own answer.
 * Given a look body's things, examine names the first of them, an id that look lists; without
 * them it falls back to the answer's first entity.
 */
export function firstMoves(
  { guestId, look }: Pick<View, "guestId" | "look">,
  things?: readonly Thing[],
) {
  const object = things ? things[0] : look.ok && look.entities[0];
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
  things: readonly Thing[],
) {
  if (action.kind === "examine")
    return [things, answer.look.ok ? answer.look.entities : [], answer.inventory].flatMap(
      (listed) => listed.find(({ id }) => id === action.objectId) ?? [],
    )[0]?.description;
  if (action.characterId !== answer.guestId) return undefined;
  if (action.kind === "status")
    return `Turn ${answer.turn}. Score ${answer.score}. Light: ${lightWords(answer)}.`;
  if (action.kind === "inventory")
    return answer.inventory.length
      ? `You carry ${answer.inventory.map(({ name }) => name).join(", ")}.`
      : "You carry nothing.";
  return undefined;
}

/** The light enum stays a machine value; status names the carried light by the pack's name. */
function lightWords({ light, inventory }: Pick<View, "light" | "inventory">) {
  if (light !== "lantern") return light;
  return inventory.find(({ lit }) => lit === true)?.name ?? "your light";
}
