export const WORLD_NEWS_ROUTE = "/v1/runtime/visitors/news";

/**
 * What a world's rules let happen while a player is away. A rule of play that lands in the living
 * path answers for its own field in `worldNewsRules`.
 */
export interface WorldNewsRules {
  /** Someone else may act there. */
  readonly others?: boolean;
  /** A game there waits for whose go it is. */
  readonly turns?: boolean;
  /** Time skips ahead only on every player's word. */
  readonly skips?: boolean;
  /** An untended claim ends. */
  readonly lapses?: boolean;
}

/** The news a world can hold for a player who is away, each where the rule it comes from applies. */
export const WORLD_NEWS_KINDS = {
  turn: { where: "turns", description: "It is your turn in a game you are in." },
  skip: { where: "skips", description: "The others want to skip ahead and wait for your word." },
  friend: { where: "others", description: "Someone you share this world with did something." },
  claim: { where: "lapses", description: "A place you claimed is about to lapse." },
} as const satisfies Record<string, { where: keyof WorldNewsRules; description: string }>;
export type WorldNewsKind = keyof typeof WORLD_NEWS_KINDS;

/** The kinds a world under `rules` offers. */
export function offeredWorldNews(rules: WorldNewsRules): WorldNewsKind[] {
  return (Object.keys(WORLD_NEWS_KINDS) as WorldNewsKind[]).filter(
    (kind) => rules[WORLD_NEWS_KINDS[kind].where] === true,
  );
}
