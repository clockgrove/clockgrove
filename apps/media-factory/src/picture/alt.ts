// Alt text, made from the record alone: every fact the picture can show, in words.
import type { Light, SeenPerson, SeenThing, View } from "./view.js";

export const LIGHT: Record<Light, string> = {
  daylight: "in daylight",
  lantern: "by lantern light",
  dark: "in the dark",
};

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

export function altText(view: View): string {
  const sentences = [
    `You are in ${view.place}, ${LIGHT[view.light]}.`,
    `Ways out: ${list(
      view.ways.map(({ exit, to }) => (to === undefined ? exit : `${exit} to ${to}`)),
      "none you can see",
    )}.`,
    `Here: ${list(view.things.map(seen), "nothing you can see")}.`,
    `You carry: ${list(view.carried.map(seen), "nothing")}.`,
    `With you: ${list(view.people.map(person), "no one")}.`,
  ];
  if (view.since !== undefined) sentences.push(`Since your last look: ${changes(view)}.`);
  return sentences.join(" ");
}

/** What changed since the last look, in words; the plain map prints the same line. */
export function changes(view: View): string {
  return view.since === undefined ? "" : list(changesIn(view.since, view.light), "nothing changed");
}

/** Each change since the last look, in words; empty when nothing changed. */
export function changesIn(since: NonNullable<View["since"]>, light: Light): string[] {
  const things = (words: string, entries: readonly { readonly name: string }[]) =>
    entries.length === 0 ? [] : [`${words} ${entries.map(({ name }) => name).join(", ")}`];
  return [
    ...(since.moved === undefined
      ? []
      : [since.from === undefined ? "you moved" : `you came from ${since.from}`]),
    ...(since.light === undefined
      ? []
      : [`the light changed from ${LIGHT[since.light]} to ${LIGHT[light]}`]),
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
