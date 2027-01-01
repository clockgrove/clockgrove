import { turnNarrator } from "@clockgrove/contracts/client";
import { isActSentence } from "./guest-tools/outcomes.js";
import { type Fields, list, message } from "./guest-tools/schema.js";
import type { JoinedTurn } from "./visitor-turn.js";
export type TurnChoices = { pictures: boolean; sound: boolean };
export type Presentation = TurnChoices & {
  previous?: import("./turn-choices.js").SavedLook | null;
  turn?: JoinedTurn | undefined;
};

/** Only the in-process MCP adapter may attach a turn to a reauthorized request. */
export interface GuestTurn {
  replay?: boolean;
  choices?: Presentation;
  view: object;
  radio: object;
  sourceEvents: string[];
}
/** A fresh, private look carries preferences only as far as the same answer's presentation. */
export const answerChoices = new WeakMap<object, Presentation>();
export const guestTurns = new WeakMap<Request, GuestTurn>();

/** The factory's shared-space record, projected from the exact answer, including keyed replays. */
export function turnSnapshot(result: Fields): GuestTurn | undefined {
  const look = message(result.look);
  if (!look) return;
  const place = message(look.place);
  const radio = radioRecord(look, result);
  const choices = answerChoices.get(result);
  const residents = list(look.residents);
  const ids = new Set(residents.map(({ id }) => id));
  return {
    ...(choices && { choices }),
    view: {
      living: true,
      moves: look.moves,
      look: {
        ok: true,
        spaceId: place?.id,
        name: place?.name,
        proper: place?.proper,
        article: place?.article,
        description: place?.description,
        exits: list(look.exits).map(({ id, name, to, proper, article }) => ({
          name: id,
          destination: name,
          to,
          destinationProper: proper,
          destinationArticle: article,
        })),
        entities: [...list(look.things).filter(({ id }) => !ids.has(id)), ...list(look.made)],
      },
      inventory: look.carried ?? [],
      light: look.light,
      ...(typeof look.lightWords === "string" && { lightWords: look.lightWords }),
      ...(Array.isArray(look.visibleFacts) && { visibleFacts: look.visibleFacts }),
      people: [
        ...list(look.people).map(({ id, name, kind, proper, article }) => ({
          id,
          name,
          kind,
          proper,
          article,
        })),
        ...residents.map(({ id, name, proper, article }) => ({
          id,
          name,
          proper,
          article,
          kind: "inhabitant",
        })),
      ],
    },
    radio,
    // Captions can quote a recording that is no longer in the listener's view.
    sourceEvents: list(result.items).flatMap(({ eventIds }) =>
      Array.isArray(eventIds) ? eventIds.filter((id): id is string => typeof id === "string") : [],
    ),
  };
}

/** HTTP observations and MCP responses with the same audible facts share a recording. */
export function radioRecord(look: Fields, result: Fields = {}) {
  const outcome = message(result.outcome);
  const place = message(look.place);
  const things = [...list(look.things), ...list(look.made)];
  const people = list(look.people);
  const items = list(result.items);
  const { spoken, display } = turnNarrator(
    [
      place,
      ...things,
      ...things.map(({ container }) => message(container)),
      ...list(look.carried),
      ...people,
      ...people.flatMap(({ carrying }) => list(carrying)),
      ...list(look.residents),
      ...items.map(({ speech }) => message(message(speech)?.speaker)),
    ],
    Array.isArray(look.inventory) ? look.inventory : [],
  );
  // The act's receipt describes what happened. Only its speech and perceptions are lines.
  const outcomeText =
    outcome && !isActSentence(outcome) ? (outcome.text ?? outcome.reason) : outcome?.reason;
  const told = typeof outcomeText === "string" && spoken(outcomeText);
  const lines: Fields[] = [];
  if (told) lines.push({ text: told });
  for (const item of items) {
    if (look.withoutHearing && item.category === "hearing") continue;
    const speech = message(item.speech);
    const speaker = message(speech?.speaker);
    if (typeof speech?.text === "string" && speaker) {
      const name = display(speaker.name, "Someone");
      const text = spoken(speech.text);
      if (text)
        lines.push(
          speech.kind === "emote"
            ? { text: [name, text].filter(Boolean).join(" ") }
            : { text, speaker: { name, kind: speaker.kind } },
        );
    } else if (typeof item.text === "string") {
      // A listener's caption is entirely authored, including any "Why?" in it.
      const listener =
        Array.isArray(item.eventIds) && item.eventIds.some((id) => /^hearing:\d+$/u.test(id));
      const note = item.category === "hearing" && !listener ? item.text.lastIndexOf(" Why? ") : -1;
      const text = spoken(note < 0 ? item.text : item.text.slice(0, note));
      if (text || item.change)
        lines.push({
          text: text || "The sound changes.",
          change: item.change,
          ...(item.doorSound && !look.withoutHearing ? { doorSound: item.doorSound } : {}),
        });
    }
  }
  const completed = list(look.acts).flatMap(({ performed }) => (performed ? [performed] : []));
  const world = {
    place: place && {
      ...place,
      name: display(place.name, "Somewhere"),
      description: spoken(String(place.description)) || "You are here.",
    },
    people: people.map(({ name }) => display(name, "Someone")),
    things: things.map(({ id, name, container }) => ({
      id,
      name: display(name, "Something"),
      ...(container !== undefined && {
        contained: true,
        holder: display(message(container)?.name, "something"),
      }),
    })),
    carried: look.inventory ?? [],
    heard: look.withoutHearing ? [] : (look.heard ?? []),
    lines,
    ...(look.withoutHearing
      ? { withoutHearing: true }
      : { performed: outcome?.performed, ...(completed.length && { completed }) }),
  };
  // A stationary act need not read the place aloud again. Never infer a prior
  // room or inventory from another request.
  return {
    world,
    ...(outcome && {
      before: { ...world, completed: undefined, performed: undefined, lines: [], heard: [] },
    }),
  };
}
