import { type Fields, list, message } from "./schema.js";

export function withoutSentenceMark(phrase: string, allowQuestion = false) {
  return phrase.replace(allowQuestion ? /[.!?]$/u : /[.!]$/u, "");
}

/** A final mark can belong to a name. Only retry when the whole phrase matched nothing. */
export function offeredWords(
  offers: unknown,
  phrase: string,
  fallback: string,
  alias: (words: string, label: string, act: Fields) => boolean,
) {
  const choices = list(offers).flatMap(({ act, says }) => {
    const choice = message(act);
    return choice && typeof says === "string" ? [{ choice, label: says.toLowerCase() }] : [];
  });
  for (const words of phrase === fallback ? [phrase] : [phrase, fallback]) {
    const matches = choices.filter(
      ({ choice, label }) => words === label || alias(words, label, choice),
    );
    if (matches.length) return matches.length === 1 ? matches[0]!.choice : undefined;
  }
  return undefined;
}
