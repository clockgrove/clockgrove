// Who left a photo, recording or film a visitor has in reach, and when, from the world's own
// recorded events (issue 1931): the one that last put it down and the one that brought it in. Then who
// wrote on it or tore it up, and what it answers or is answered by (issue 1932).

import {
  leftSentence,
  markSentence,
  nameReading,
  resolveVisitorTarget,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import { thingLeavings } from "@clockgrove/persistence";
import { behaviorPolicy, type VisitorPlotRead } from "./visitor-plot.js";

const DAY_MS = 86_400_000n;

/** World time as the world's own day and the hour of it: "Day 2 09:30". */
function worldTime(time: bigint, dayLength: bigint): string {
  const minutes = ((time % dayLength) * 1440n) / dayLength;
  const pad = (value: bigint) => String(value).padStart(2, "0");
  return `Day ${time / dayLength + 1n} ${pad(minutes / 60n)}:${pad(minutes % 60n)}`;
}

type Read = Pick<
  VisitorPlotRead,
  "authorization" | "head" | "state" | "resources" | "personaId" | "sight"
> & {
  readonly visitor: Parameters<typeof thingLeavings>[2];
  readonly person: (personaId: string) => { readonly id: string; readonly name: string };
};

/** Refused, saying nothing of what is there, for a thing the visitor can't tell or reach. */
export async function readVisitorLeft(
  client: Parameters<typeof thingLeavings>[0],
  read: Read,
  target: string,
  before?: string,
) {
  const { sight, state, personaId } = read;
  const { policy, anchor, possessions, observer } = sight;
  if (anchor === null)
    return {
      ok: false,
      error: "visitor-absent",
      reason: "Join the world first, then ask about something in front of you.",
    } as const;
  const resolved = resolveVisitorTarget(
    policy,
    { state, possessions: possessions ?? [] },
    { ...observer, spaceId: anchor },
    target,
  );
  if (!resolved.ok) return { ok: false, error: resolved.code, reason: resolved.reason } as const;
  const item = visitorItemById(policy, resolved.objectId);
  if (!item?.media)
    return {
      ok: false,
      error: "not-media",
      reason: "Ask this about a photo, a recording or a film.",
    } as const;
  const { proper, article } = nameReading(item);
  const thing = proper ? item.name : `${article ?? "the"} ${item.name}`;
  const dayLength = behaviorPolicy(read.resources)?.environment?.dayLengthMs ?? DAY_MS;
  const { leavings, marks, earlier } = await thingLeavings(
    client,
    read.authorization,
    read.visitor,
    resolved.objectId,
    read.head,
    before,
  );
  const person = (id: string) =>
    id === personaId ? { ...read.person(id), name: "You" } : read.person(id);
  const causes = leavings.map(({ eventId, act, personaId: id, simulationTime }) => {
    const by = person(id);
    const at = worldTime(simulationTime, dayLength);
    const category = act === "brought" ? "brought" : "left";
    return {
      eventId,
      category,
      by,
      at,
      text: leftSentence(thing, { act, who: by.name, when: at }),
    } as const;
  });
  const last = causes.at(-1);
  const marked = marks.map(({ eventId, act, personaId: id, simulationTime, other }) => {
    const by = person(id);
    const at = worldTime(simulationTime, dayLength);
    const linked = other === null ? undefined : visitorItemById(policy, other);
    return {
      eventId,
      category: act,
      by,
      at,
      // The other thing, wherever it now is: its id, and what kind of thing it is.
      ...(linked && { thing: { id: visitorHandle(policy, linked), name: linked.name } }),
      text: markSentence(thing, { act, who: by.name, when: at, other: linked?.name }),
    } as const;
  });
  return {
    ok: true,
    // As the look shows it, so a hidden thing's own id is never told.
    thing: { id: visitorHandle(policy, item), name: item.name },
    by: last?.by ?? null,
    at: last?.at ?? null,
    text: last?.text ?? leftSentence(thing),
    causes: [...causes, ...marked],
    ...(earlier !== undefined && { earlier }),
  } as const;
}
