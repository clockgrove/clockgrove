import { examineText } from "@clockgrove/kernel";

type View = Omit<Parameters<typeof examineText>[0], "inventory"> & {
  readonly guestId: string;
  readonly turn: number;
  readonly score: number;
  readonly light: string;
  readonly inventory: readonly (Thing & { readonly name: string; readonly lit?: boolean })[];
};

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

const SENSES = ["look", "touch", "smell", "listen"] as const;

/** Examine answers a shown thing, a person or, without `objectId`, the place, by one sense. */
export function observation(
  answer: View,
  action: { kind?: unknown; objectId?: unknown; characterId?: unknown; sense?: unknown },
  things: readonly Thing[],
) {
  if (action.kind === "examine") {
    const sense = SENSES.find((sense) => sense === action.sense);
    if (action.objectId === undefined) return examineText(answer, undefined, sense);
    return examineText(answer, String(action.objectId), sense, things);
  }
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
