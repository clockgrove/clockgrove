import { type LiveDecisionPoint, nameReading, type VisitorMap, wayBears } from "@clockgrove/kernel";
import type { Rules } from "./cave-choices.js";
import { opener, sealedLock } from "@clockgrove/kernel";

type Room = VisitorMap["spaces"][number];
type Entity = VisitorMap["entities"][number];

export function normalize(text: string) {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

type Named = { readonly name: string; readonly proper?: true; readonly article?: string };

/** A pack name as a sentence reads it: bare if proper, with its article, or "the". */
export function called(named: Named) {
  const { proper, article } = nameReading(named);
  if (proper) return named.name;
  const word = article ?? "the";
  return word ? `${word} ${named.name}` : named.name;
}

/** A carried thing as its holder's own: "your lantern", or a proper name bare. */
export function yours(named: Named) {
  return named.proper ? named.name : `your ${named.name}`;
}

export const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Resolve a group against the objects within reach, before spending a turn. */
export function* parseCommand(
  text: string,
  visible: readonly Entity[],
  actorId: string,
): Generator<LiveDecisionPoint, { command: string } | { reason: string }, string> {
  const command = normalize(text).replace(/^take the /, "take ");
  if (!command.startsWith("take ")) return { command };
  const noun = command.slice(5);
  const matches = visible.filter(
    (item) => normalize(item.name) === noun || (item.group && normalize(item.group) === noun),
  );
  if (matches.length > 1) {
    const options = matches.map((item, i) => ({
      key: `take_${i}`,
      description: `Interpret "${noun}" as ${item.name}.`,
    }));
    const choice = yield {
      pointId: "visitor.meaning",
      actorId,
      options: [...options, { key: "clarify", description: "Ask which one." }],
      fallback: "clarify",
    };
    const match = matches[options.findIndex((o) => o.key === choice)];
    if (match) return { command: `take ${normalize(match.name)}` };
    return { reason: `Which one? ${matches.map((item) => item.name).join(" or ")}?` };
  }
  return { command: matches[0] ? `take ${normalize(matches[0].name)}` : command };
}

/** Follow the sound back along directed passages, preferring the first shortest path. */
export function choirHints(rooms: readonly Room[], choir: string) {
  const sounds = `Sounds from ${called(rooms.find((room) => room.id === choir)!)}`;
  const hints = new Map([[choir, "Sounds ring all around you here. Take what you need."]]);
  const queue = [choir];
  for (const destination of queue) {
    for (const room of rooms) {
      if (hints.has(room.id)) continue;
      const exit = room.exits.find((e) => e.to === destination);
      if (!exit) continue;
      hints.set(room.id, `${sounds} grow louder toward ${exit.name}.`);
      queue.push(room.id);
    }
  }
  return hints;
}

export function refusal(
  guard: Rules["guards"][number],
  held: (id: string) => boolean,
  load: number,
  opened: readonly number[],
  index: number,
) {
  const allows =
    "keyId" in guard
      ? // A key guard is a lock sealed to its key, opened by the rule every fastening follows.
        opener(sealedLock(`${guard.from}\n${guard.exit}`, guard.keyId), {
          carries: held,
          inside: true,
        }) === "key"
      : "maximumLoad" in guard
        ? wayBears({ bears: guard.maximumLoad }, load)
        : opened.includes(index);
  return allows ? undefined : guard.refusal;
}
