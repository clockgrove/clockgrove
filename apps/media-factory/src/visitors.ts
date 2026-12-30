// Players' names never reach a model. What a painter, reader or voice is sent calls each visitor by
// a neutral label; what code writes for the player keeps their name.
import { visitorLabels } from "@clockgrove/contracts";

export interface Cast {
  /** The label a visitor goes by. */
  label(name: string): string;
  /** The text with each visitor's name as one unbroken mark, so that no split divides a name. */
  marked(text: string): string;
  /** Marked text as a model is sent it. */
  sent(marked: string): string;
  /** Marked text as the player reads it. */
  shown(marked: string): string;
}

const tidy = (name: string) => name.normalize("NFC").trim().replace(/\s+/gu, " ");
const MARKS = /[\ue000-\uf8ff]/gu;
const FIRST_MARK = 0xe000;
const FILL = "\uf8ff";

/**
 * `authored` are the names the world's author gave. No label is anyone's name, and where a visitor
 * shares one the word stays in sentences, since it may mean the author's.
 */
export function castOf(visitors: Iterable<string>, authored: Iterable<string>): Cast {
  const own = new Set([...authored].map(tidy));
  // Decision: "Someone" is the record's own word for a visitor it doesn't name.
  const names = [...new Set([...visitors].map(tidy))]
    .filter((name) => name !== "" && name !== "Someone")
    .sort();
  const labels = visitorLabels(names.length, [...own, ...names]);
  const longest = names
    .filter((name) => !own.has(name))
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[\\^$.*+?()[\]{}|/-]/gu, "\\$&").replaceAll(" ", "\\s+"));
  const pattern =
    longest.length > 0 &&
    new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])(?:${longest.join("|")})(?![\\p{L}\\p{M}\\p{N}_])`, "gu");
  const unmarked = (marked: string, words: readonly string[]) =>
    marked.replace(/([\ue000-\uf8fe])\uf8ff*/gu, (_, mark: string) => {
      return words[mark.charCodeAt(0) - FIRST_MARK] ?? "";
    });
  return {
    label: (name) => labels[names.indexOf(tidy(name))] ?? name,
    marked(text) {
      if (!pattern) return text;
      return text
        .replace(MARKS, "")
        .normalize("NFC")
        .replace(pattern, (name) => {
          const index = names.indexOf(tidy(name));
          return String.fromCharCode(FIRST_MARK + index).padEnd(labels[index]!.length, FILL);
        });
    },
    sent: (marked) => (pattern ? unmarked(marked, labels) : marked),
    shown: (marked) => (pattern ? unmarked(marked, names) : marked),
  };
}
