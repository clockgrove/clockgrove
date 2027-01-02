import { pictureLightWords as LIGHT } from "@clockgrove/contracts/client";
// Alt text, made from the record alone: every fact the picture can show, in words.
import {
  type Light,
  type SeenPerson,
  type SeenThing,
  type View,
  visibleLines,
} from "./picture-view.js";
import type { TurnAnswer } from "./turn-answer.js";

export { LIGHT };

function list(names: readonly string[], none: string): string {
  return names.length === 0 ? none : names.join(", ");
}

/** A thing's name with what holds it and its state, as the alt text and the plain map say it. */
export function seen(entry: SeenThing): string {
  const notes = [
    ...(entry.holder === undefined ? [] : [`held by ${entry.holder.name}`]),
    ...(entry.lit === undefined ? [] : [entry.lit ? "lit" : "not lit"]),
    ...(entry.new ? ["new"] : []),
  ];
  return notes.length === 0 ? entry.name : `${entry.name} (${notes.join(", ")})`;
}

/** A person's name, kind and whether they are new, as the alt text and the plain map say it. */
export function person(entry: SeenPerson): string {
  return entry.new ? `${entry.name} (${entry.kind}, new)` : `${entry.name} (${entry.kind})`;
}

export function placeSentence(place: string, view: Pick<View, "light" | "lightWords">): string {
  const words = view.lightWords ?? LIGHT[view.light];
  return `You are in ${place}${words ? `, ${words}` : ""}.`;
}

function suffixStart(text: string, end: number, characters: string): number {
  while (end > 0 && characters.includes(text.charAt(end - 1))) end--;
  return end;
}

/** Finish one observer fact before joining it to the next. */
export function captionSentence(words: string): string {
  const text = words.trim().replace(/^[“‘"'(]*\p{Ll}/u, (start) => start.toUpperCase());
  const quotes = suffixStart(text, text.length, `"'”’»`);
  const marks = suffixStart(text, quotes, ".!?…。！？");
  if (marks < quotes) return text.slice(0, marks + 1) + text.slice(quotes);
  return text.slice(0, suffixStart(text, text.length, ",;:")) + ".";
}

export function captionChangesText(updates: readonly string[]): string {
  return updates
    .map((words, i) => captionSentence(i ? words : `Since your last look: ${words}`))
    .join(" ");
}

export function altText(view: View): string {
  const sentences = [
    ...(view.lightWords
      ? [captionSentence(`You are in ${view.place}`), captionSentence(view.lightWords)]
      : [captionSentence(placeSentence(view.place, view))]),
    captionSentence(
      `Ways out: ${list(
        view.ways.map(({ exit, to }) => (to === undefined ? exit : `${exit} to ${to}`)),
        "none you can see",
      )}`,
    ),
    captionSentence(`Here: ${list(view.things.map(seen), "nothing you can see")}`),
    captionSentence(`You carry: ${list(view.carried.map(seen), "nothing")}`),
    captionSentence(`With you: ${list(view.people.map(person), "no one")}`),
    ...visibleLines(view).map(captionSentence),
  ];
  if (view.since !== undefined) {
    const updates = changesIn(view.since, view.light, view.lightWords);
    sentences.push(captionChangesText(updates.length ? updates : ["nothing changed"]));
  }
  return sentences.join(" ");
}

/** What changed since the last look, in words; the plain map prints the same line. */
export function changes(view: View): string {
  return view.since === undefined
    ? ""
    : list(changesIn(view.since, view.light, view.lightWords), "nothing changed");
}

/** Each change since the last look, in words; empty when nothing changed. */
export function changesIn(
  since: NonNullable<View["since"]>,
  light: Light,
  lightWords?: string,
): string[] {
  const things = (words: string, entries: readonly { readonly name: string }[]) =>
    entries.length === 0 ? [] : [`${words} ${entries.map(({ name }) => name).join(", ")}`];
  const from = since.lightWords ?? (since.light && LIGHT[since.light]);
  const to = lightWords ?? LIGHT[light];
  const lightChange =
    since.light === undefined
      ? []
      : from && to
        ? [`the light changed from ${from} to ${to}`]
        : to
          ? [`you are now ${to}`]
          : from
            ? [`you are no longer ${from}`]
            : [];
  return [
    ...(since.moved === undefined
      ? []
      : [since.from === undefined ? "you moved" : `you came from ${since.from}`]),
    ...lightChange,
    ...(since.states ?? []).map((words) => words.replace(/\.$/u, "")),
    ...since.relit.map(({ name, lit }) => `${name} is now ${lit ? "lit" : "out"}`),
    ...things("you took", since.taken),
    ...things("you now have", since.gained),
    ...things("you put down", since.dropped),
    ...things("now in view:", since.appeared),
    ...things("no longer in view:", since.gone),
    ...since.held.map(
      ({ name, by, now }) =>
        `${now ? "now" : "no longer"} ${by === undefined ? "lying loose" : `held by ${by}`}: ${name}`,
    ),
    ...things("left:", since.left),
    ...things("now with you:", since.joined),
  ];
}

/** Visible facts for this viewer. Keep standing conditions separate from changes. */
export function describePaintingFacts(
  view: View,
  light: TurnAnswer["lightLeft"],
  events?: TurnAnswer["changes"],
) {
  const carried = view.carried.map(seen);
  const conditions = visibleLines(view);
  const changes = [
    ...(view.since ? changesIn(view.since, view.light, view.lightWords) : []),
    ...(events ?? []).map((event) => event.text),
  ];
  const lightLeft = light && { name: light.name, left: light.left, capacity: light.capacity };
  const compared = !!view.since;
  const alt = [
    `You carry: ${list(carried, "nothing")}.`,
    ...(lightLeft ? [`${lightLeft.name}: ${lightLeft.left} of ${lightLeft.capacity} left.`] : []),
    ...conditions,
    ...(compared || changes.length
      ? [`Since your last look: ${list(changes, "nothing changed")}.`]
      : []),
  ].join(" ");
  return {
    alt,
    facts: { carried, ...(lightLeft && { lightLeft }), conditions, changes, compared },
  };
}

export type PaintingFacts = ReturnType<typeof describePaintingFacts>["facts"];
