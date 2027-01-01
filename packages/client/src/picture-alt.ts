import { pictureLightWords as LIGHT } from "@clockgrove/contracts/client";
// Alt text, made from the record alone: every fact the picture can show, in words.
import {
  buildView,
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

export function altText(view: View): string {
  const sentences = [
    placeSentence(view.place, view),
    `Ways out: ${list(
      view.ways.map(({ exit, to }) => (to === undefined ? exit : `${exit} to ${to}`)),
      "none you can see",
    )}.`,
    `Here: ${list(view.things.map(seen), "nothing you can see")}.`,
    `You carry: ${list(view.carried.map(seen), "nothing")}.`,
    `With you: ${list(view.people.map(person), "no one")}.`,
    ...visibleLines(view),
  ];
  if (view.since !== undefined) sentences.push(`Since your last look: ${changes(view)}.`);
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

/** The words beside each token in the band, in reading order. */
export function describeBand(
  view: View,
  light: TurnAnswer["lightLeft"],
  events?: TurnAnswer["changes"],
) {
  const rows: { words: string; key: string; fallback?: string }[] = view.carried.map((item, i) => ({
    words: `${i === 0 ? "You carry: " : ""}${seen(item)}${i === view.carried.length - 1 ? "." : ","}`,
    key: `thing:${item.id}`,
    fallback: item.lit ? "thing@lit=lit" : "thing",
  }));
  if (!rows.length) rows.push({ words: "You carry: nothing.", key: "you" });
  if (light) {
    const source = [...view.carried, ...view.things].find(({ id }) => id === light.id);
    rows.push({
      words: `${light.name}: ${light.left} of ${light.capacity} left.`,
      key: `thing:${light.id}`,
      fallback: source?.lit ? "thing@lit=lit" : "thing",
    });
  }
  for (const words of visibleLines(view)) rows.push({ words, key: "you" });
  const updates = [
    ...(view.since ? changesIn(view.since, view.light, view.lightWords) : []),
    ...(events ?? []).map((event) => event.text),
  ];
  if (view.since || updates.length)
    rows.push({
      words: `Since your last look: ${list(updates, "nothing changed")}.`,
      key: "you",
    });
  return { rows, alt: rows.map((row) => row.words).join(" ") };
}

/** The band's facts remain available even when the drawing job fails. */
export function bandText(
  answer: TurnAnswer,
  before?: TurnAnswer,
  seen?: readonly string[],
  facts?: readonly string[],
): string {
  const view = buildView(answer, before, seen, facts);
  return view ? describeBand(view, answer.lightLeft, answer.changes).alt : "";
}
