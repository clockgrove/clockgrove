import type { PrivateGameDefinition } from "@clockgrove/simulator";

/** The news a game can hold for a visitor who is away, each drawn from what its feed tells them. */
export const NEWS_KINDS = {
  turn: "A round opened or settled, so it is your turn again.",
  letter: "Someone sent words meant for you alone.",
  speech: "Someone spoke where you are.",
  visitor: "Someone came to where you are, or left.",
  act: "Someone did something where you are, or asked for your help.",
  outcome: "The game was won or ended.",
} as const;
export type NewsKind = keyof typeof NEWS_KINDS;

/**
 * The kinds a world offers: only what can happen there while the visitor is away. Nothing moves in
 * a game for one visitor until they act, unless its pack plays in rounds.
 */
export function offeredNews(game: PrivateGameDefinition["policy"]["game"]): NewsKind[] {
  const shared = !game?.expedition && (game?.visitors?.maximum ?? 1) > 1;
  return [
    ...(game?.rounds ? (["turn"] as const) : []),
    ...(shared ? (["letter", "speech", "visitor", "act", "outcome"] as const) : []),
  ];
}
