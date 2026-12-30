import type { GameDeclaration, OpenGame } from "@clockgrove/domain";

export const WORLD_NEWS_ROUTE = "/v1/runtime/visitors/news";
/** Where a storyteller's registration for a visitor is kept. */
export const WORLD_NEWS_ADDRESS_ROUTE = `${WORLD_NEWS_ROUTE}/address`;
/** The MCP event a storyteller registers for. */
export const NEWS_EVENT = "visitor.news";

/**
 * What a world's rules let happen while a player is away. A rule of play that lands in the living
 * path answers for its own field in `worldNewsRules`.
 */
export interface WorldNewsRules {
  /** A game can end here. */
  readonly games?: boolean;
  /** Someone else may act there. */
  readonly others?: boolean;
  /** Someone who lives there may act where a player can perceive it. */
  readonly residents?: boolean;
  /** A game there has ordered turns, together or sealed rounds, which wait for its players. */
  readonly turns?: boolean;
  /** Skipping ahead, taking back or starting over waits for every player's word. */
  readonly asks?: boolean;
  /** An untended claim ends. */
  readonly lapses?: boolean;
}

interface NewsKindRule {
  readonly where: keyof WorldNewsRules | "othersOrResidents";
  /** Time alone can bring it, so a private world wakes for it (a turn: see `roundsWait`). */
  readonly byTime?: true;
  /** How long after it happened it is still worth telling; a later signal is dropped. */
  readonly staleAfterHours: number;
  readonly description: string;
}

/**
 * The news a world can hold for a player who is away, each where the rule it comes from applies.
 * Decision (issue 2086): a day, so news of one evening still goes the next morning whatever the quiet
 * hours, and yesterday's is not told as new; a turn waits for its player, so it is worth telling for three.
 */
export const WORLD_NEWS_KINDS = {
  turn: {
    where: "turns",
    byTime: true,
    staleAfterHours: 72,
    description: "It is your turn in a game you are in.",
  },
  skip: {
    where: "asks",
    staleAfterHours: 24,
    description: "The others wait for your word: to skip ahead, take something back or start over.",
  },
  friend: {
    where: "others",
    staleAfterHours: 24,
    description: "Someone you share this world with did something.",
  },
  resident: {
    where: "residents",
    byTime: true,
    staleAfterHours: 24,
    description: "Someone who lives here said or did something where you are.",
  },
  claim: {
    where: "lapses",
    byTime: true,
    staleAfterHours: 24,
    description: "A place you claimed is about to lapse.",
  },
  speech: {
    where: "othersOrResidents",
    byTime: true,
    staleAfterHours: 24,
    description: "Someone spoke within your hearing.",
  },
  visitor: {
    where: "others",
    staleAfterHours: 24,
    description: "Someone arrived or left.",
  },
  act: {
    where: "othersOrResidents",
    byTime: true,
    staleAfterHours: 24,
    description: "Someone acted or asked for help.",
  },
  outcome: {
    where: "games",
    byTime: true,
    staleAfterHours: 24,
    description: "A game you played in or witnessed ended.",
  },
} as const satisfies Record<string, NewsKindRule>;
export type WorldNewsKind = keyof typeof WORLD_NEWS_KINDS;

/** The kinds that time alone can bring. */
export const NEWS_BY_TIME = (Object.keys(WORLD_NEWS_KINDS) as WorldNewsKind[]).filter(
  (kind) => "byTime" in WORLD_NEWS_KINDS[kind],
);

/** The kinds that time alone can bring while every game with turns waits on a sealed round. */
export const NEWS_BY_TIME_IN_ROUNDS = NEWS_BY_TIME.filter((kind) => kind !== "turn");

/**
 * Whether time alone brings nobody a turn: each game with ordered or together turns, or with a sealed round
 * that something other than a player may open, is played, and waits on a sealed round everywhere it
 * is. A round's own deadline and reminder wake the world.
 */
export const roundsWait = (
  declared: readonly GameDeclaration[],
  open: readonly Pick<OpenGame, "game" | "turn">[],
): boolean =>
  declared
    .filter(({ start, turns }) =>
      turns?.phases.some(
        ({ rule }) =>
          rule === "ordered" || rule === "together" || (rule === "sealed" && start.on === "event"),
      ),
    )
    .every(({ id }) => {
      const played = open.filter(({ game }) => game === id);
      return played.length > 0 && played.every(({ turn }) => turn?.waits === true);
    });

/** The longest any kind stays fresh, in hours. */
export const LONGEST_FRESH_HOURS = Math.max(
  ...Object.values(WORLD_NEWS_KINDS).map(({ staleAfterHours }) => staleAfterHours),
);

/** One flat entry per kind or personal wait so undo can remove each event independently. */
export type NewsByKind = Readonly<
  Record<
    string,
    {
      readonly eventId: string;
      readonly happenedAt: string;
      readonly kind?: WorldNewsKind;
      readonly wait?: string;
    }
  >
>;

/** When news of `kind` that happened at `at` goes stale. */
export const staleAt = (kind: WorldNewsKind, at: Date): number =>
  at.getTime() + WORLD_NEWS_KINDS[kind].staleAfterHours * 60 * 60 * 1000;

/** The kinds a world under `rules` offers. */
export function offeredWorldNews(rules: WorldNewsRules): WorldNewsKind[] {
  return (Object.keys(WORLD_NEWS_KINDS) as WorldNewsKind[]).filter((kind) => {
    const { where } = WORLD_NEWS_KINDS[kind];
    return where === "othersOrResidents"
      ? !!(rules.others || rules.residents)
      : rules[where] === true;
  });
}
