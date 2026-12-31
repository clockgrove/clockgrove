import { DeliveryRefusedError, validateDeliveryConsent } from "@clockgrove/application";
import { type DeliveryConsent, decodeConversationChannel } from "@clockgrove/contracts";
import type { GameDeclaration, OpenGame } from "@clockgrove/domain";
import { z } from "@clockgrove/model-gateway";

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

/** Signal allowance per agreement (docs/protocols/world-news.md). */
const DEFAULT_LIMIT = 14;

export const MAX_NEWS_LIMIT = 256;

/** What a member agreed to, kept outside the world journal. */
export interface NewsAgreement {
  readonly on: boolean;
  readonly kinds: readonly string[];
  readonly timeZone: string | null;
  readonly quietHours: DeliveryConsent["quietHours"];
  /** The most signals the member agrees to receive. */
  readonly limit: number;
  /** Where the visitor's app wants signals: opaque, and shown to nobody else. */
  readonly handle: string | null;
}

export const NO_NEWS: NewsAgreement = {
  on: false,
  kinds: [],
  timeZone: null,
  quietHours: null,
  limit: DEFAULT_LIMIT,
  handle: null,
};

/** The agreement as the engine's delivery policy reads it, for a signal of `kind`. */
export function newsConsent(
  agreement: NewsAgreement,
  kind: string,
  version: number,
  reservedUnits: number,
): DeliveryConsent {
  return {
    enabled: agreement.on && agreement.kinds.includes(kind),
    // Quiet hours need a zone, so without one the policy never reads this.
    timezone: agreement.timeZone ?? "UTC",
    quietHours: agreement.quietHours,
    budgetLimit: agreement.limit,
    version,
    reservedUnits,
  };
}

const minute = z.int().min(0).max(1439);
const newsChange = z
  .strictObject({
    on: z.boolean(),
    kinds: z.array(z.string()),
    timeZone: z.string().nullable(),
    quietHours: z.strictObject({ startMinute: minute, endMinute: minute }).nullable(),
    limit: z.int().min(1).max(MAX_NEWS_LIMIT),
    handle: z.string().nullable(),
  })
  .partial();
export type NewsChange = z.infer<typeof newsChange>;

/** A `POST /news` body, or undefined when it is not one. */
export function parseNewsChange(text: string, kinds: object): NewsChange | undefined {
  try {
    const change = newsChange.parse(JSON.parse(text || "{}"));
    if (change.kinds && change.kinds.length > Object.keys(kinds).length) return undefined;
    if (typeof change.handle === "string") decodeConversationChannel(change.handle, "handle");
    return change;
  } catch {
    return undefined;
  }
}

/**
 * `agreement` with `change` made, or the plain reason it cannot be; `used` signals are spent or held
 * `here`, a private game or a world.
 */
export function changedNews(
  agreement: NewsAgreement,
  change: NewsChange,
  offered: readonly string[],
  used: number,
  here: "game" | "world",
): NewsAgreement | string {
  const next = {
    ...agreement,
    ...Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)),
  } as NewsAgreement;
  if (next.on && offered.length === 0)
    return here === "game"
      ? "Nothing happens in this game while you are away, so it has no news to send."
      : "This world has no news to send you while you are away.";
  if (next.kinds.some((kind) => !offered.includes(kind)))
    return `This world offers these kinds of news: ${offered.join(", ") || "none"}.`;
  if (next.on && next.kinds.length === 0) return "Choose at least one kind of news.";
  if (next.limit < used)
    return `This ${here} has already sent or is holding ${used} signals, so the limit cannot be lower.`;
  if (next.quietHours && next.timeZone === null) return "Quiet hours need your time zone.";
  try {
    validateDeliveryConsent(newsConsent(next, "", 0, 0));
  } catch (error) {
    if (!(error instanceof DeliveryRefusedError)) throw error;
    return "That is not a time zone this world knows. Use a name such as Europe/Paris.";
  }
  return { ...next, kinds: [...new Set(next.kinds)] };
}
