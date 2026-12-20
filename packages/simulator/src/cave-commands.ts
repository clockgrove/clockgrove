import type { LiveDecisionPoint, VisitorMap } from "@clockgrove/kernel";
import type { Rules } from "./cave-choices.js";

type Room = VisitorMap["spaces"][number];
type Entity = VisitorMap["entities"][number];

export function normalize(text: string) {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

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
  const hints = new Map([[choir, "The choir rings here. Take what you need."]]);
  const queue = [choir];
  for (const destination of queue) {
    for (const room of rooms) {
      if (hints.has(room.id)) continue;
      const exit = room.exits.find((e) => e.to === destination);
      if (!exit) continue;
      hints.set(room.id, `The choir sounds louder toward ${exit.name}.`);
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
      ? held(guard.keyId)
      : "maximumLoad" in guard
        ? load <= guard.maximumLoad
        : opened.includes(index);
  return allows ? undefined : guard.refusal;
}
