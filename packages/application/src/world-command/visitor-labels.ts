import { guestLabel } from "@clockgrove/domain";

/** The ids and chosen name that stand for one player. */
export interface VisitorMention {
  readonly personaId: string;
  readonly principalId?: string;
  readonly worldMembershipId?: string;
  readonly playerName?: string;
}

const wordCharacter = "[\\p{L}\\p{N}]";

/**
 * Neutral labels for one model request, numbered in the order the players are given. No label is a
 * player's name. Mask a text once: only the players given here are known not to be named by a label.
 */
export function visitorLabels(players: readonly VisitorMention[]) {
  const labels = new Map<string, string>();
  const names = new Set(players.map(({ playerName }) => playerName?.toLowerCase()));
  let number = 0;
  function next() {
    let label: string;
    do label = `visitor ${++number}`;
    while (names.has(label));
    return label;
  }
  const mentions = new Map<string, string>();
  for (const { personaId, principalId, worldMembershipId, playerName } of players) {
    const label = labels.get(personaId) ?? next();
    labels.set(personaId, label);
    for (const mention of [
      personaId,
      principalId,
      worldMembershipId,
      playerName,
      guestLabel(personaId),
    ])
      if (mention && !mentions.has(mention)) mentions.set(mention, label);
  }
  const alternatives = [...mentions.keys()]
    .sort((a, b) => b.length - a.length)
    .map((mention) => {
      const escaped = mention.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const before = /^[\p{L}\p{N}]/u.test(mention) ? `(?<!${wordCharacter})` : "";
      const after = /[\p{L}\p{N}]$/u.test(mention) ? `(?!${wordCharacter})` : "";
      return before + escaped + after;
    });
  // With no players there is nothing to find, and an empty pattern would match everywhere.
  const pattern = new RegExp(alternatives.join("|") || "(?!)", "gu");
  /** Masks every string value. Object keys are the engine's own vocabulary. */
  function mask<T>(value: T): T;
  function mask(value: unknown): unknown {
    if (typeof value === "string") return value.replace(pattern, (found) => mentions.get(found)!);
    if (Array.isArray(value)) return value.map((item) => mask(item));
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mask(item)]));
    return value;
  }
  return { mask };
}
