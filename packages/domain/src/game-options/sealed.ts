// game-order: after turns
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import {
  count,
  distinct,
  type GameInput,
  type GameOption,
  type GamePerson,
  id,
  MAX_GAME_ENDINGS,
  MAX_GAME_PLAYERS,
  person,
  personFields,
  personOf,
  samePerson,
} from "../game-option.js";
import type { GameDeclaration, GamesState, OpenGame } from "../games.js";

/** Decisions of issue 1973: they bound one round's settlement and what the state holds of it. */
// package-export
export const MAX_ROUND_ORDERS = 8;
// package-export
export const MAX_ORDER_LENGTH = 1024;
/** The longest reason kept with an outcome. */
const MAX_WHY_LENGTH = 512;
/** The longest name of an option: the sentence that says what became of it is kept as a reason. */
const MAX_OPTION_NAME = MAX_WHY_LENGTH - 64;
/** Names a turn or sealed phase can give an act besides its visitor kind. */
// package-export
export const GAME_ACT_ALIASES: ReadonlyMap<string, string> = new Map([
  ["pickup", "take"],
  ["play-piece", "play"],
]);

/**
 * Acts outside sealed play, including coming, going and taking back an act in person.
 */
const NOT_ORDERED: ReadonlySet<string> = new Set([
  "answer",
  "ask",
  "bring",
  "build",
  "describe",
  "detain",
  "emote",
  "examine",
  "hear",
  "join",
  "leave",
  "name",
  "order",
  "question",
  "referee",
  "reply",
  "sound",
  "stand",
  "tear",
  "try",
  "undo",
  "undo-agree",
  "undo-decline",
  "undo-replace",
  "undo-return",
  "undo-save",
  "withdraw",
  "write",
]);

// package-export
export type RoundClash = "none" | "first" | "lot" | "all";
/** What a sealed phase asks of its players, beside what every together phase has. */
// package-export
export interface SealedRules {
  /** `leader` is whoever has played longest, of each side where there are sides. */
  readonly from: "everyone" | "leader";
  /** `kinds` is also the order in which one step of the round settles. */
  readonly orders?: {
    readonly most: number;
    readonly kinds: readonly string[];
    readonly clashOn?: "named";
  };
  readonly choose?:
    | {
        readonly by: "vote" | "pick";
        readonly options: readonly { readonly id: string; readonly name: string }[];
      }
    | { readonly by: "bid"; readonly most: number };
  /** Who has their way when two orders, votes, bids or picks cannot both have it. */
  readonly conflicts: RoundClash;
  /** What becomes of whoever gave nothing. */
  readonly missing: "hold" | "leave";
  /** Wall milliseconds after its opening at which whoever still owes orders is reminded. */
  readonly remindMs?: number;
}

const order = z.strictObject({ type: id, payload: z.string().max(MAX_ORDER_LENGTH) });
const given = z.strictObject({
  ...personFields,
  orders: z.array(order).max(MAX_ROUND_ORDERS).optional(),
  choice: z.string().max(MAX_ORDER_LENGTH).optional(),
});
const outcome = z.strictObject({
  kind: id,
  result: z.enum(["done", "refused", "clashed", "none"]),
  clash: z
    .strictObject({
      rule: z.enum(["none", "first", "lot"]),
      things: z.array(id).max(MAX_ORDER_LENGTH),
    })
    .optional(),
  why: z.string().max(MAX_WHY_LENGTH).optional(),
});
const closing = z.enum(["everyone", "time"]);
const told = z.strictObject({
  ...personFields,
  round: count.min(1),
  by: closing,
  participation: z.enum(["ordered", "empty", "missed", "unasked"]),
  outcomes: z.array(outcome).max(MAX_ROUND_ORDERS),
});
const result = z.strictObject({
  option: id.optional(),
  name: id.optional(),
  by: z.strictObject(personFields).optional(),
  amount: count.optional(),
});
const chosen = z.strictObject({
  phase: id,
  round: count.min(1),
  results: z.array(result).max(MAX_GAME_PLAYERS),
});
const round = count.min(1);
const personKey = (one: GamePerson) =>
  JSON.stringify([one.principalId, one.worldMembershipId, one.personaId]);

/** One order as its player gave it: an ordinary visitor act, its payload in canonical JSON. */
// package-export
export type SealedOrder = z.infer<typeof order>;
// package-export
export type SealedGiven = z.infer<typeof given>;
// package-export
export type RoundOutcome = z.infer<typeof outcome>;
// package-export
export type RoundTold = z.infer<typeof told>;
// package-export
export type RoundChosen = z.infer<typeof chosen>;
// package-export
export type RoundClosing = z.infer<typeof closing>;

const sealedFact = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("sealed-orders"), gameId: id, round, given }),
  z.strictObject({ action: z.literal("round-told"), gameId: id, told }),
]);
/** What a round keeps from everyone but one player, as a `visitor.holding` event. */
// package-export
export type SealedFact = z.infer<typeof sealedFact>;

/** The private round fact a recorded payload is, or `undefined` when it is another kind. */
// package-export
export function sealedFactOf(payload: unknown): SealedFact | undefined {
  const { action } = (payload ?? {}) as { readonly action?: unknown };
  if (action !== "sealed-orders" && action !== "round-told") return undefined;
  const parsed = sealedFact.safeParse(payload);
  if (!parsed.success) throw new DomainValidationError("visitor.holding", "invalid sealed round");
  return parsed.data;
}

/** Whether the game's round has closed and still waits to be settled. */
// package-export
export const roundClosed = ({ turn }: Pick<OpenGame, "turn">): boolean =>
  turn?.waits === true && turn.closed !== undefined;

const others = <T extends GamePerson>(all: readonly T[] | undefined, one: GamePerson) =>
  (all ?? []).filter((other) => !samePerson(other, one));

/** The games with what a private round fact says of one player. */
// package-export
export function applySealedFact(games: GamesState | undefined, fact: SealedFact): GamesState {
  const open = games?.open.find(({ gameId }) => gameId === fact.gameId);
  if (!games || !open) throw new DomainValidationError("fact.gameId", "no such open game");
  const next: Partial<OpenGame> =
    fact.action === "sealed-orders"
      ? { sealed: [...others(open.sealed, fact.given), fact.given] }
      : {
          told: [
            ...others(open.told, fact.told),
            // Whoever left a side has no place in the game any more: their account alone tells them.
            ...(open.players.some((one) => samePerson(one, fact.told)) ? [fact.told] : []),
          ],
        };
  return {
    ...games,
    open: games.open.map((one) => (one === open ? { ...open, ...next } : one)),
  };
}

/** The games without what their rounds keep from everyone but one player. */
// package-export
export function withoutSealed(games: GamesState): GamesState {
  if (![...games.open, ...games.ended].some((one) => one.told || ("sealed" in one && one.sealed)))
    return games;
  return {
    ...games,
    open: games.open.map(({ sealed: _sealed, told: _told, ...open }) => open),
    ended: games.ended.map(({ told: _told, ...ended }) => ended),
  };
}

declare module "../game-option.js" {
  interface GameOptionActs {
    orders: {
      readonly kind: "game-orders";
      readonly gameId: string;
      readonly round: number;
      readonly orders: readonly {
        readonly type: string;
        readonly payload: Readonly<Record<string, unknown>>;
      }[];
    };
    choose: {
      readonly kind: "game-choose";
      readonly gameId: string;
      readonly round: number;
      /** The option's id, or a bid in digits. */
      readonly option: string;
    };
    withdraw: {
      readonly kind: "game-withdraw";
      readonly gameId: string;
      readonly round: number;
    };
  }
}
declare module "../games.js" {
  interface OpenGame {
    /** What players have given for the round that is open, each theirs alone. */
    readonly sealed?: readonly SealedGiven[];
    /** What became of each player's latest orders, each theirs alone. */
    readonly told?: readonly RoundTold[];
    /** What each phase that asks for a choice last came to. */
    readonly chosen?: readonly RoundChosen[];
  }
  interface KeptOfEnded {
    readonly told?: readonly RoundTold[];
    readonly chosen?: readonly RoundChosen[];
  }
  interface GameOptionFacts {
    orders: {
      readonly action: "game-orders";
      readonly round: number;
      readonly given: boolean;
    };
    closed: {
      readonly action: "game-closed";
      readonly round: number;
      readonly by: RoundClosing;
      readonly chosen?: RoundChosen;
    };
  }
}

/** One value in one spelling, so equal orders are equal text however their fields were sent. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([one], [two]) => (one < two ? -1 : 1))
      .map(([key, held]) => [key, canonical(held)]),
  );
}

const CLOSED_BY = { everyone: "everyone's orders were in", time: "its time was up" } as const;

/** One outcome of a player's orders, in words for them alone. */
// package-export
export function outcomeText({ kind, result, why, clash }: RoundOutcome): string {
  if (result === "none") return why ?? "You gave nothing for it.";
  const what = `Your ${kind}`;
  if (clash) {
    const rule = {
      none: "No clashing order goes through.",
      first: "Earlier joiners take priority.",
      lot: "A draw decides priority.",
    }[clash.rule];
    const about = clash.things.length ? ` over ${clash.things.join(", ")}` : "";
    const effect = result === "done" ? "It was carried out." : (why ?? "It was stopped.");
    return `${what} clashed${about}. ${rule} ${effect}`;
  }
  if (result === "done") return why ? `${what}: ${why}` : `${what} was carried out.`;
  return `${what} came to nothing${why ? `: ${why}` : "."}`;
}

/** What became of a player's orders in a round, in words for them alone. */
// package-export
export const toldText = ({ round, by, outcomes }: RoundTold): string =>
  [`Round ${round} closed because ${CLOSED_BY[by]}.`, ...outcomes.map(outcomeText)].join(" ");

/**
 * Whoever may give orders in a phase, in the order they joined the game. An open round keeps them as
 * its seats, and a closed one those it closed with.
 */
// package-export
export function orderers(_game: GameDeclaration, open: OpenGame, { from }: SealedRules) {
  const playing = open.players.filter((one) => one.status === "playing");
  return from === "everyone"
    ? playing
    : playing.filter((one) => playing.find(({ sideId }) => sideId === one.sideId) === one);
}

/**
 * Why `who` may not give, change or withdraw orders for `asked` now, if they may not. `expired` says
 * that the open round's time is up though nothing has settled it yet.
 */
// package-export
export function roundRefusal(
  game: GameDeclaration,
  open: OpenGame,
  who: GamePerson,
  asked: number,
  expired = false,
) {
  const no = (code: string, reason: string) => ({ code, reason });
  const phase = game.turns?.phases.find(({ id }) => id === open.turn?.phase);
  const { round: at, waits, closed } = open.turn ?? {};
  const now = waits && !closed && !expired ? at : undefined;
  const next = now ? ` Round ${now} is open now.` : " No round is open now.";
  if (at === undefined || asked > at)
    return no("round-not-open", `Round ${asked} has not opened.${next}`);
  if (asked < at || !waits) {
    const mine = open.told?.find((one) => samePerson(one, who));
    const what = mine?.round === asked ? toldText(mine) : `Round ${asked} has been settled.`;
    return no("round-closed", `${what}${next}`);
  }
  if (closed || expired)
    return no("round-closed", `Round ${asked} is being settled. What you gave before stands.`);
  if (phase?.rule !== "sealed") return no("round-not-open", "No round is open now.");
  if (!open.turn?.seats.some((one) => samePerson(one, who)))
    return no("not-ordering", "Only players asked when this round opened may order.");
  return undefined;
}

const wholeBid = /^(?:0|[1-9][0-9]{0,15})$/u;
const refusal = (code: string, reason: string) => ({ ok: false as const, code, reason });

/** What a player may read whole of its rounds once a game has ended too. */
const results = {
  told: distinct(told, MAX_GAME_PLAYERS, personKey).optional(),
  chosen: distinct(chosen, MAX_GAME_ENDINGS, ({ phase }) => phase).optional(),
};

export const option: GameOption = {
  keys: [],
  open: { sealed: distinct(given, MAX_GAME_PLAYERS, personKey).optional(), ...results },
  ended: results,
  keeps: ({ told, chosen }) => ({ ...(told && { told }), ...(chosen && { chosen }) }),
  leaving(open, who) {
    return {
      // What a closed round holds settles, whoever has left since.
      ...(open.sealed && !roundClosed(open) && { sealed: others(open.sealed, who) }),
      ...(open.told && { told: others(open.told, who) }),
    };
  },
  acts: [
    {
      kind: "game-orders",
      fields: ["gameId", "round", "orders"],
      schema: z.strictObject({
        kind: z.literal("game-orders"),
        gameId: id,
        round,
        orders: z
          .array(z.strictObject({ type: id, payload: z.record(z.string(), z.json()) }))
          .max(MAX_ROUND_ORDERS),
      }),
      decide(game, open, member, action) {
        if (action.kind !== "game-orders") throw new TypeError("expected orders");
        const no = roundRefusal(game, open, member, action.round);
        if (no) return { ok: false, ...no };
        const phase = game.turns?.phases.find(({ id }) => id === open.turn!.phase);
        const orders = phase?.rule === "sealed" ? phase.orders : undefined;
        // An empty list says that its player is done and gives nothing, whatever the round asks for.
        if (!orders && action.orders.length)
          return refusal("orders-invalid", "This round asks for a choice, not orders.");
        if (orders && action.orders.length > orders.most)
          return refusal("orders-invalid", `You may give at most ${orders.most} orders.`);
        if (sealedOrders(action.orders).some(({ payload }) => payload.length > MAX_ORDER_LENGTH))
          return refusal("orders-invalid", "One of these orders is too long.");
        return { ok: true, fact: givenFact(open, member, action.round, true) };
      },
    },
    {
      kind: "game-choose",
      fields: ["gameId", "round", "option"],
      schema: z.strictObject({
        kind: z.literal("game-choose"),
        gameId: id,
        round,
        option: z.string().min(1).max(MAX_ORDER_LENGTH),
      }),
      decide(game, open, member, action) {
        if (action.kind !== "game-choose") throw new TypeError("expected a choice");
        const no = roundRefusal(game, open, member, action.round);
        if (no) return { ok: false, ...no };
        const phase = game.turns?.phases.find(({ id }) => id === open.turn!.phase);
        const choose = phase?.rule === "sealed" ? phase.choose : undefined;
        if (!choose) return refusal("orders-invalid", "This round asks for orders, not a choice.");
        const { option: choice } = action;
        if (choose.by === "bid") {
          if (!wholeBid.test(choice) || Number(choice) > choose.most)
            return refusal("orders-invalid", `Bid a whole number from 0 to ${choose.most}.`);
        } else if (!choose.options.some((one) => one.id === choice))
          return refusal(
            "orders-invalid",
            `Choose one of: ${choose.options.map((one) => one.id).join(", ")}.`,
          );
        return { ok: true, fact: givenFact(open, member, action.round, true) };
      },
    },
    {
      kind: "game-withdraw",
      fields: ["gameId", "round"],
      schema: z.strictObject({ kind: z.literal("game-withdraw"), gameId: id, round }),
      decide(game, open, member, action) {
        if (action.kind !== "game-withdraw") throw new TypeError("expected a withdrawal");
        const no = roundRefusal(game, open, member, action.round);
        if (no) return { ok: false, ...no };
        if (!open.sealed?.some((one) => samePerson(one, member)))
          return refusal("nothing-given", "You have given nothing for this round.");
        return { ok: true, fact: givenFact(open, member, action.round, false) };
      },
    },
  ],
  facts: [
    {
      schema: z.strictObject({
        action: z.literal("game-orders"),
        ...person,
        round,
        given: z.boolean(),
      }),
      receipt: (fact) =>
        fact.action === "game-orders" ? { round: fact.round, given: fact.given } : {},
      apply({ fact, open, changed }) {
        if (fact.action !== "game-orders" || !open.turn) throw new TypeError("expected orders");
        const seats = open.turn.seats.map((seat) =>
          samePerson(seat, fact) ? { ...seat, done: fact.given } : seat,
        );
        return changed({
          turn: { ...open.turn, seats },
          ...(!fact.given && open.sealed && { sealed: others(open.sealed, fact) }),
        });
      },
    },
    {
      schema: z.strictObject({
        action: z.literal("game-closed"),
        ...person,
        round,
        by: closing,
        chosen: chosen.optional(),
      }),
      whoever: true,
      apply({ fact, open, time, changed }) {
        if (fact.action !== "game-closed" || !open.turn) throw new TypeError("expected a closing");
        const { chosen } = fact;
        const {
          waits: _waits,
          announcedDeadline: _announced,
          remindAt: _remind,
          deadline: _deadline,
          ...turn
        } = open.turn;
        return changed({
          turn: { ...turn, closed: fact.by },
          // The round waited for its players: that time is not time they were gone (`abandonAfterMs`).
          players: open.players.map((one) =>
            one.activeAt === undefined ? one : { ...one, activeAt: time },
          ),
          ...(open.sealed && { sealed: [] }),
          ...(chosen && {
            chosen: [...(open.chosen ?? []).filter((one) => one.phase !== chosen.phase), chosen],
          }),
        });
      },
    },
  ],
};

const givenFact = (open: OpenGame, who: GamePerson, round: number, given: boolean) => ({
  action: "game-orders" as const,
  gameId: open.gameId,
  ...personOf(who),
  round,
  given,
});

/** Orders as the state keeps them. A payload names its schema version whether its sender did or not. */
// package-export
export const sealedOrders = (
  orders: readonly { readonly type: string; readonly payload: Readonly<Record<string, unknown>> }[],
): SealedOrder[] =>
  orders.map(({ type, payload }) => ({
    type,
    payload: JSON.stringify(canonical({ schemaVersion: 1, ...payload })),
  }));

const CODE = "INVALID_POLICY";

/** What a sealed phase declares beside the fields it shares with a together phase. */
export function readSealed(
  input: GameInput,
  row: Record<string, unknown>,
  field: string,
  acts: readonly string[],
): SealedRules {
  const { record, oneOf, isRecord, told, whole, each, distinct, fail } = input;
  if ((row.orders === undefined) === (row.choose === undefined))
    fail(CODE, field, "expected either orders or choose");
  let asks: Pick<SealedRules, "orders" | "choose">;
  if (row.orders !== undefined) {
    const at = `${field}.orders`;
    const raw = record(row.orders, at, ["most", "kinds"], ["clashOn"]);
    const kinds = each(raw.kinds, `${at}.kinds`, acts.length, (value, where) => {
      const kind = oneOf(value, where, acts);
      if (kind === "play")
        fail(CODE, where, "Media play cannot be sealed. Use play-piece for a private piece");
      if (kind.startsWith("game-") || NOT_ORDERED.has(kind))
        fail(CODE, where, `expected an act a player can order. ${kind} requires a direct command`);
      return kind;
    });
    distinct(kinds, `${at}.kinds`);
    asks = {
      orders: {
        most: whole(raw.most, `${at}.most`, 1, MAX_ROUND_ORDERS),
        kinds,
        ...(raw.clashOn !== undefined && {
          clashOn: oneOf(raw.clashOn, `${at}.clashOn`, ["named"]),
        }),
      },
    };
  } else {
    const at = `${field}.choose`;
    const by = oneOf(isRecord(row.choose) ? row.choose.by : undefined, `${at}.by`, [
      "vote",
      "pick",
      "bid",
    ]);
    if (by === "bid")
      asks = {
        choose: { by, most: whole(record(row.choose, at, ["by", "most"]).most, `${at}.most`, 1) },
      };
    else {
      const raw = record(row.choose, at, ["by", "options"]);
      const options = each(raw.options, `${at}.options`, MAX_GAME_ENDINGS, (value, where) => {
        const one = record(value, where, ["id", "name"]);
        const name = told(one.name, `${where}.name`);
        if (name.length > MAX_OPTION_NAME)
          fail(CODE, `${where}.name`, `expected at most ${MAX_OPTION_NAME} characters`);
        return { id: told(one.id, `${where}.id`), name };
      });
      distinct(
        options.map(({ id }) => id),
        `${at}.options`,
      );
      asks = { choose: { by, options } };
    }
  }
  const { deadlineMs } = row;
  if (row.remindMs !== undefined && typeof deadlineMs !== "number")
    fail(CODE, `${field}.remindMs`, "expected a deadlineMs to remind of");
  return {
    ...asks,
    from:
      row.from === undefined
        ? "everyone"
        : oneOf(row.from, `${field}.from`, ["everyone", "leader"]),
    conflicts: oneOf(
      row.conflicts,
      `${field}.conflicts`,
      asks.choose?.by === "pick" ? ["none", "first", "lot", "all"] : ["none", "first", "lot"],
    ),
    missing:
      row.missing === undefined
        ? "hold"
        : oneOf(row.missing, `${field}.missing`, ["hold", "leave"]),
    ...(row.remindMs !== undefined && {
      remindMs: whole(row.remindMs, `${field}.remindMs`, 1, (deadlineMs as number) - 1),
    }),
  };
}
