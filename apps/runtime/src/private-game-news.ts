import { DeliveryRefusedError, validateDeliveryConsent } from "@clockgrove/application";
import { type DeliveryConsent, decodeConversationChannel } from "@clockgrove/contracts";
import { z } from "@clockgrove/model-gateway";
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

/** Decision (issue 2085): one signal a day over the 14 idle days a guest's game is kept. */
const DEFAULT_LIMIT = 14;
/** The simulator's active-turn limit. */
export const MAX_NEWS_LIMIT = 256;

/** What a visitor agreed to, kept beside their game and never in its journal. */
export interface NewsAgreement {
  readonly on: boolean;
  readonly kinds: readonly string[];
  readonly timeZone: string | null;
  readonly quietHours: DeliveryConsent["quietHours"];
  /** The most signals this game ever sends this visitor. */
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
export function parseNewsChange(text: string, kinds: object = NEWS_KINDS): NewsChange | undefined {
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
  here: "game" | "world" = "game",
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
