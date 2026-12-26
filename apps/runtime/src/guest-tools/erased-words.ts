import { perceivedWords } from "@clockgrove/kernel";
import { quotation } from "../scene-perceptions.js";
import { namedParts } from "./listed-families.js";
import { type Fields, list } from "./schema.js";

const erased = namedParts((family) => family.erased);

/** What stands in for an item's words that can be erased; undefined when its words are kept. */
export const withheldWords = (item: Fields) => erased.get(String(item.category));
export const erasable = (result: Fields) =>
  list(result.items).filter((item) => withheldWords(item) !== undefined);

/**
 * `result` with each brought thing's words, in item order, given by `words`. Those words can be
 * erased, so a kept answer never holds them: a repeat reads them again, while they last.
 * `perceived` ends with the descriptions of the items that aren't speech or private, in item order, so each
 * brought line is known by its item, never by what it says.
 */
export function broughtWords(result: Fields, words: (item: Fields) => string): Fields {
  const items = erasable(result);
  if (items.length === 0) return result;
  const given = new Map(items.map((item) => [item, words(item)]));
  const perceived = Array.isArray(result.perceived) ? result.perceived : [];
  const described = list(result.items).filter(
    (item) => !("speech" in item) && item.private !== true,
  );
  const before = perceived.length - described.length;
  return {
    ...result,
    perceived: perceived.map((line, index) => {
      const item = described[index - before];
      return (item && given.get(item)) ?? line;
    }),
    items: list(result.items).map((item) =>
      given.has(item) ? { ...item, text: given.get(item) } : item,
    ),
  };
}

/**
 * `result` without the words of the item the play `eventId` showed, which was deleted: in that
 * play's own line and in any other that quotes the same words. `words` is what was known of them.
 */
export function withoutPlayed(result: Fields, eventId: unknown, words: unknown): Fields {
  const own = erasable(result).filter(
    ({ eventIds }) => Array.isArray(eventIds) && eventIds.includes(eventId),
  );
  const said = new Set(own.map(({ text }) => text));
  const quoted = typeof words === "string" ? quotation(perceivedWords(words)) : undefined;
  return broughtWords(result, (item) => {
    const text = String(item.text);
    const same = said.has(item.text) || (quoted !== undefined && text.includes(quoted));
    return same ? String(withheldWords(item)) : text;
  });
}
