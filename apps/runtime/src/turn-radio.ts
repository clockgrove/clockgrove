import { type Fields, list, message } from "./guest-tools/schema.js";

/** Only the in-process MCP adapter may attach a turn to a reauthorized request. */
export interface GuestTurn {
  view: object;
  radio: object;
  moments?: readonly object[];
}
export const guestTurns = new WeakMap<Request, GuestTurn>();

/** Keep names for the visitor's handles. A citation belongs only in the written answer. */
function narrator(look: Fields) {
  const names = new Map<string, string>();
  for (const { id, name } of list([
    look.place,
    ...list(look.things),
    ...list(look.made),
    ...list(look.people),
    ...list(look.residents),
  ])) {
    if (typeof id === "string" && /[.:-]/u.test(id) && typeof name === "string" && id !== name)
      names.set(id, name);
  }
  return (text: string, hearing = false) => {
    // Even a truncated actor caption ends with the cause note. Keep any earlier question.
    const note = hearing ? text.lastIndexOf(" Why? ") : -1;
    const words = note < 0 ? text : text.slice(0, note);
    const clean = words
      .replace(/\b[\w-]+(?:[.:][\w-]+)*\b/gu, (handle) => names.get(handle) ?? handle)
      .replace(
        /(?:[\w.-]+-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?::[\w-]+)*|\b(?:persona-guest-[\da-f]+|visitor-object-\d+)\b/giu,
        "",
      );
    return clean === words
      ? words
      : clean
          .replace(/\(\s*\)/gu, "")
          .replace(/\s+(?=[.,!?])/gu, "")
          .replace(/ {2,}/gu, " ")
          .trim();
  };
}

/** The factory's shared-space record, projected from the exact answer, including keyed replays. */
export function turnSnapshot(result: Fields): GuestTurn | undefined {
  const look = message(result.look);
  const outcome = message(result.outcome);
  if (!look) return;
  const place = message(look.place);
  const radio = radioRecord(look, result);
  const residents = list(look.residents);
  const ids = new Set(residents.map(({ id }) => id));
  return {
    view: {
      look: {
        ok: true,
        spaceId: place?.id,
        name: place?.name,
        description: place?.description,
        exits: list(look.exits).map(({ id, name, to }) => ({ name: id, destination: name, to })),
        entities: [...list(look.things).filter(({ id }) => !ids.has(id)), ...list(look.made)],
      },
      inventory: look.carried ?? [],
      light: look.light,
      people: [
        ...list(look.people).map(({ id, name, kind }) => ({ id, name, kind })),
        ...residents.map(({ id, name }) => ({ id, name, kind: "inhabitant" })),
      ],
    },
    radio,
    ...(outcome && {
      moments: list(result.items)
        .slice(-6)
        .flatMap<object>((item) => {
          const speech = message(item.speech);
          if (speech) return [{ caption: speech.text, speaker: message(speech.speaker)?.name }];
          return typeof item.text === "string" ? [{ caption: item.text }] : [];
        }),
    }),
  };
}

/** HTTP observations and MCP responses with the same audible facts share a recording. */
export function radioRecord(look: Fields, result: Fields = {}) {
  const outcome = message(result.outcome);
  const spoken = narrator(look);
  const outcomeText = outcome?.text ?? outcome?.reason;
  const told = typeof outcomeText === "string" && spoken(outcomeText);
  const lines: Fields[] = [];
  if (told) lines.push({ text: told });
  for (const item of list(result.items)) {
    if (look.withoutHearing && item.category === "hearing") continue;
    const speech = message(item.speech);
    const speaker = message(speech?.speaker);
    if (typeof speech?.text === "string" && speaker) {
      const name = spoken(String(speaker.name));
      const text = spoken(speech.text);
      if (text)
        lines.push(
          speech.kind === "emote"
            ? { text: [name, text].filter(Boolean).join(" ") }
            : { text, speaker: { name: name || "Someone", kind: speaker.kind } },
        );
    } else if (typeof item.text === "string") {
      // A listener's caption is entirely authored, including any "Why?" in it.
      const listener =
        Array.isArray(item.eventIds) && item.eventIds.some((id) => /^hearing:\d+$/u.test(id));
      const text = spoken(item.text, item.category === "hearing" && !listener);
      if (text || item.change) lines.push({ text, change: item.change });
    }
  }
  const place = message(look.place);
  const world = {
    place: place && { ...place, description: spoken(String(place.description)) },
    people: list(look.people).map(({ name }) => name),
    things: [...list(look.things), ...list(look.made)].map(({ id, name, container }) => ({
      id,
      name,
      ...(container !== undefined && { contained: true, holder: message(container)?.name }),
    })),
    carried: look.inventory ?? [],
    heard: look.withoutHearing ? [] : (look.heard ?? []),
    lines,
    ...(look.withoutHearing ? { withoutHearing: true } : { performed: outcome?.performed }),
  };
  // A stationary act need not read the place aloud again. Never infer a prior
  // room or inventory from another request.
  return {
    world,
    ...(outcome && { before: { ...world, performed: undefined, lines: [], heard: [] } }),
  };
}
