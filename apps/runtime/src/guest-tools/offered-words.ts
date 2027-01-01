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

/** Only a unique authored use or holding phrase is a direct command. */
export function offeredAct(
  words: string,
  offers: readonly import("@clockgrove/application").VisitorOffer[],
  uses: readonly string[],
  confirm?: string,
) {
  const phrase = words.trim().toLowerCase();
  const fallback = withoutSentenceMark(phrase, true);
  const names = new Set(uses);
  const use = offeredWords(
    offers.filter(({ act }) => act.kind === "use" && names.delete(String(act.use))),
    phrase,
    fallback,
    () => false,
  );
  const matched =
    use ??
    (confirm === undefined
      ? offeredWords(
          offers.filter(({ act }) =>
            ["ask-hold", "accept-hold", "decline-hold", "end-hold"].includes(act.kind),
          ),
          phrase,
          fallback,
          (input, label) => input === label.replace(/ for you$/u, " for me"),
        )
      : undefined);
  const chosen = offers.find(({ act }) => act === matched);
  return chosen && confirm !== undefined
    ? { ...chosen, payload: { ...chosen.payload, confirmCommandId: confirm } }
    : chosen;
}
