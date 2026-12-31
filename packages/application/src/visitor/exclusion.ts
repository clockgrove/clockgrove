import { guestLabel, visitorNameKey } from "@clockgrove/domain";
import type { WorldVisitors } from "@clockgrove/kernel";
/** Match only a known persona or a unique full player name, including players away from the room. */
export function namedPlayers({ using, all }: Pick<WorldVisitors, "using" | "all">, word: string) {
  const exact = using(word);
  if (exact.length) return exact;
  const key = visitorNameKey(word);
  const matches = new Set(
    all()
      .filter((body) => {
        const label = body.playerName ?? guestLabel(body.personaId);
        return label && visitorNameKey(label) === key;
      })
      .map((body) => body.personaId),
  );
  return matches.size === 1 ? using([...matches][0]!) : [];
}
