import { sha256Hex } from "@clockgrove/domain";
import { canonicalBytes } from "@clockgrove/kernel";
import type { RoundOrderKind, RoundRules } from "@clockgrove/world-pack-sdk";
import type {
  GameAction,
  PlayableGameSession,
  PrivateGameDefinition,
  PrivateGameFeedEntry,
  Refusal,
} from "./private-game.js";

/** One order: a visitor action of a kind the pack's rounds allow. */
export type RoundOrder = Extract<GameAction, { readonly kind: RoundOrderKind }>;

export interface OrderOutcome {
  readonly order: RoundOrder;
  /** The step it settled in: a player's n-th order settles in step n. */
  readonly step: number;
  readonly result: "done" | "refused" | "clashed";
  readonly why: string;
}

/** What one player gave in a settled round and what came of it. */
export interface SettledPlayer {
  readonly guestId: string;
  /** Whether the round was this player's to order; one who was not only perceived it. */
  readonly ordering: boolean;
  readonly gave: boolean;
  /** A player who gave none and, by the pack's `missing: "leave"`, left the game. */
  readonly left?: true;
  readonly outcomes: readonly OrderOutcome[];
  /** What the player perceived of the orders as they settled. */
  readonly perceived: readonly PrivateGameFeedEntry[];
}

export interface Settlement {
  readonly round: number;
  readonly closedAt: number;
  readonly closedBy: "everyone" | "time";
  readonly players: readonly SettledPlayer[];
}

/** A message for a visitor who agreed to them; the host delivers it. */
export interface RoundNotice {
  readonly guestId: string;
  readonly round: number;
  readonly closesAt: number;
  readonly text: string;
}

/** Everything a round table holds, for the host to store beside the game's journal. */
export interface RoundRecord {
  readonly schemaVersion: 1;
  readonly round: number;
  readonly state: "open" | "over";
  readonly opensAt: number;
  readonly closesAt: number;
  /** The round's orderers in seat (join) order. */
  readonly orderers: readonly string[];
  /** Each orderer's committed orders; a missing key is no orders yet. */
  readonly orders: Readonly<Record<string, readonly RoundOrder[]>>;
  readonly consent: readonly string[];
  readonly notices: readonly RoundNotice[];
  readonly last?: Settlement;
}

/** What one visitor may know of the round: never anything another visitor gave. */
export interface RoundView {
  readonly round: number;
  readonly state: "open" | "over";
  readonly closesAt?: number;
  readonly ordering: boolean;
  /** This visitor's committed orders, or null when they have committed none. */
  readonly orders: readonly RoundOrder[] | null;
}

export type RoundResult =
  | { readonly ok: true; readonly view: RoundView }
  | { readonly ok: false; readonly refusal: Refusal; readonly view: RoundView };

export interface RoundTable {
  /** Each call taking `now` (epoch milliseconds, the host's clock) first settles a due round. */
  view(guestId: string, now: number): RoundView;
  /** Give, or replace, this visitor's orders for `round`; giving commits them. */
  order(guestId: string, round: number, orders: unknown, now: number): RoundResult;
  withdraw(guestId: string, round: number, now: number): RoundResult;
  /** The latest settled round as this visitor took part in it and perceived it. */
  report(guestId: string, now: number): (Omit<Settlement, "players"> & SettledPlayer) | undefined;
  /** Why each of this visitor's orders in the latest settled round came out as it did. */
  why(guestId: string, now: number): string[];
  /** Agree, or stop agreeing, to be told when a round awaits this visitor's orders. */
  notify(guestId: string, enabled: boolean): void;
  /** When the open round closes by time: the one moment a host need wake for. */
  due(): number | undefined;
  /** Notices to deliver, removed from the table. */
  takeNotices(): RoundNotice[];
  record(): RoundRecord;
}

// The scene protocol's limit on spoken text, which also bounds every stored order operand.
const OPERAND_LIMIT = 512;
const fields: Record<RoundOrderKind, readonly string[]> = {
  move: ["exit"],
  pickup: ["objectId"],
  drop: ["objectId"],
  put: ["objectId", "containerId"],
  use: ["toolId", "targetId", "use"],
  give: ["objectId", "characterId"],
  say: ["text"],
  whisper: ["personId", "text"],
  wait: [],
  listen: [],
  touch: [],
  light: ["target"],
  extinguish: ["target"],
};
// The operands that name a thing; two orders in a step naming the same thing clash.
const things = ["objectId", "containerId", "toolId", "targetId", "target"] as const;

const refusals = {
  "game-over": "This game is over.",
  "not-ordering": "You give no orders this round.",
  "orders-invalid": "Those orders are not ones this game takes.",
} as const;

function rulesOf(definition: PrivateGameDefinition): RoundRules {
  const rules = definition.policy.game?.rounds;
  if (!rules) throw new Error("This game does not play in rounds");
  return rules;
}

/** Open round 1 of `game`, a session of an ordinary private game whose pack declares rounds. */
export function createRoundTable(
  game: PlayableGameSession,
  definition: PrivateGameDefinition,
  now: number,
): RoundTable {
  const rules = rulesOf(definition);
  const record: RoundRecord = {
    schemaVersion: 1,
    round: 1,
    state: "open",
    opensAt: now,
    closesAt: now + rules.waitMinutes * 60_000,
    orderers: orderersOf(game, rules),
    orders: {},
    consent: [],
    notices: [],
  };
  return roundTable(game, rules, record);
}

/** Rebuild a table from its stored record and the game resumed from its journal. */
export function resumeRoundTable(
  game: PlayableGameSession,
  definition: PrivateGameDefinition,
  record: RoundRecord,
): RoundTable {
  if (record.schemaVersion !== 1) throw new Error("Unknown round record");
  return roundTable(game, rulesOf(definition), structuredClone(record));
}

function orderersOf(game: PlayableGameSession, rules: RoundRules) {
  const present = game.visitors().map(({ guestId }) => guestId);
  return rules.orderers === "leader" ? present.slice(0, 1) : present;
}

function describe(order: RoundOrder) {
  const operands = fields[order.kind].map((key) => String(order[key as keyof RoundOrder]));
  return [order.kind, ...operands].join(" ");
}

function roundTable(
  game: PlayableGameSession,
  rules: RoundRules,
  initial: RoundRecord,
): RoundTable {
  let state: RoundRecord = initial;
  const waitMs = rules.waitMinutes * 60_000;
  const gameId = game.read().gameId;

  const present = () => new Set(game.visitors().map(({ guestId }) => guestId));

  /** This visitor's committed orders, read only from the record's own keys. */
  function given(guestId: string) {
    return Object.hasOwn(state.orders, guestId) ? state.orders[guestId] : undefined;
  }

  function parse(value: unknown): RoundOrder[] | undefined {
    if (!Array.isArray(value) || value.length > rules.orders.maximum) return undefined;
    const parsed: RoundOrder[] = [];
    for (const raw of value) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
      const kind = rules.orders.kinds.find((allowed) => allowed === raw.kind);
      if (!kind) return undefined;
      const keys = fields[kind];
      const extra = Object.keys(raw).filter((key) => key !== "kind" && !keys.includes(key));
      if (extra.length) return undefined;
      for (const key of keys) {
        const operand = (raw as Record<string, unknown>)[key];
        if (typeof operand !== "string" || !operand || operand.length > OPERAND_LIMIT)
          return undefined;
      }
      parsed.push(structuredClone(raw) as RoundOrder);
    }
    return parsed;
  }

  function open(round: number, opensAt: number) {
    const orderers = orderersOf(game, rules);
    const closesAt = opensAt + waitMs;
    // A visitor who left never comes back, so their consent retires; a closed round's notices go.
    const here = present();
    const consent = state.consent.filter((guestId) => here.has(guestId));
    const told = orderers.filter((guestId) => consent.includes(guestId));
    state = {
      ...state,
      round,
      state: "open",
      opensAt,
      closesAt,
      orderers,
      orders: {},
      consent,
      notices: told.map((guestId) => notice(guestId, round, closesAt)),
    };
  }

  function notice(guestId: string, round: number, closesAt: number): RoundNotice {
    return { guestId, round, closesAt, text: `Round ${round} is open: give your orders.` };
  }

  /** Settle every round that is due by `now`, opening the next after each. */
  function advance(now: number) {
    while (state.state === "open") {
      const here = present();
      const ordering = state.orderers.filter((guestId) => here.has(guestId));
      const everyone = ordering.length > 0 && ordering.every((g) => given(g));
      if (!everyone && now < state.closesAt) return;
      const closedAt = everyone ? now : state.closesAt;
      const changed = settle(closedAt, everyone ? "everyone" : "time");
      if (game.standing().finished) {
        state = { ...state, state: "over", orders: {}, consent: [], notices: [] };
        return;
      }
      // A round that changed nothing, whose next round has the same orderers, repeats unchanged
      // until someone acts: skip ahead, settling the last skipped round as it would have settled.
      const next = orderersOf(game, rules);
      const stable =
        !changed &&
        next.length === state.orderers.length &&
        next.every((guestId, seat) => state.orderers[seat] === guestId);
      const skipped = stable ? Math.max(0, Math.floor((now - closedAt) / waitMs)) : 0;
      if (skipped && state.last) {
        const { last } = state;
        state = {
          ...state,
          last: {
            ...last,
            round: last.round + skipped,
            closedAt: closedAt + skipped * waitMs,
            players: last.players.map((player) => ({ ...player, perceived: [] })),
          },
        };
      }
      open(state.round + 1 + skipped, closedAt + skipped * waitMs);
    }
  }

  /** Settle the open round; whether anything was given or anyone left. */
  function settle(closedAt: number, closedBy: Settlement["closedBy"]) {
    const here = present();
    const seats = state.orderers.filter((guestId) => here.has(guestId));
    // Every present visitor perceives the settlement, orderer or not.
    const from = new Map([...here].map((g) => [g, game.visitor(g)!.history().length]));
    const left = new Set<string>();
    if (rules.missing === "leave")
      for (const g of seats) if (!given(g) && !game.visitor(g)!.leave().refusal) left.add(g);
    const outcomes = new Map<string, OrderOutcome[]>(seats.map((g) => [g, []]));
    const steps = Math.max(0, ...seats.map((g) => given(g)?.length ?? 0));
    for (let step = 1; step <= steps; step++) {
      // Each order's things as its own visitor's act would resolve them at the start of the step.
      const orders = seats.flatMap((guestId, seat) => {
        const order = given(guestId)?.[step - 1];
        return order ? [{ guestId, seat, order, claims: claims(guestId, order) }] : [];
      });
      const settles: ((typeof orders)[number] & { readonly won?: true })[] = [];
      for (const clash of clashes(orders)) {
        if (clash.length === 1) {
          settles.push(clash[0]!);
          continue;
        }
        const winner = pick(clash, step);
        for (const entry of clash) {
          if (entry === winner) {
            settles.push({ ...entry, won: true });
            continue;
          }
          // Name only what this visitor's own order named that another order also named.
          const others = new Set(
            clash
              .filter((other) => other !== entry)
              .flatMap(({ claims }) => claims.map(({ id }) => id)),
          );
          const shared = entry.claims.filter(({ id }) => others.has(id));
          const named = [
            ...new Set((shared.length ? shared : entry.claims).map(({ operand }) => operand)),
          ].join(", ");
          outcomes.get(entry.guestId)!.push({
            order: entry.order,
            step,
            result: "clashed",
            why: `Step ${step}: your order to ${describe(entry.order)} clashed with another order for ${named}; ${clashRule()}`,
          });
        }
      }
      const rank = (kind: RoundOrderKind) => rules.sequence.indexOf(kind);
      settles.sort((a, b) => rank(a.order.kind) - rank(b.order.kind) || a.seat - b.seat);
      for (const { guestId, order, won } of settles) {
        const session = game.visitor(guestId);
        const answer = session?.act(order);
        const refusal = !session ? "You have left this game." : answer?.refusal?.reason;
        const by = won ? ` It clashed with another order and ${clashRule()}` : "";
        outcomes.get(guestId)!.push({
          order,
          step,
          result: refusal ? "refused" : "done",
          why: refusal
            ? `Step ${step}: your order to ${describe(order)} could not happen: ${refusal}`
            : `Step ${step}: your order to ${describe(order)} happened.${by}`,
        });
      }
    }
    const players = [...here].map((guestId): SettledPlayer => {
      const session = game.visitor(guestId);
      return {
        guestId,
        ordering: seats.includes(guestId),
        gave: !!given(guestId),
        ...(left.has(guestId) && { left: true as const }),
        outcomes: outcomes.get(guestId) ?? [],
        perceived: session?.perceptions(from.get(guestId)) ?? [],
      };
    });
    state = { ...state, last: { round: state.round, closedAt, closedBy, players } };
    return left.size > 0 || seats.some((g) => given(g));
  }

  /** Each thing `order` names, as typed and as the visitor's own act would resolve it now. */
  function claims(guestId: string, order: RoundOrder) {
    const session = game.visitor(guestId);
    return things.flatMap((key) => {
      const operand = (order as Partial<Record<(typeof things)[number], string>>)[key];
      return operand === undefined ? [] : [{ operand, id: session?.target?.(operand) ?? operand }];
    });
  }

  /** Orders grouped where any two name the same thing, each group in seat order. */
  function clashes<
    T extends { readonly seat: number; readonly claims: readonly { readonly id: string }[] },
  >(orders: readonly T[]): T[][] {
    const groups: T[][] = [];
    for (const entry of orders) {
      const ids = entry.claims.map(({ id }) => id);
      const touching = groups.filter((group) =>
        group.some(({ claims }) => claims.some(({ id }) => ids.includes(id))),
      );
      const merged = [...touching.flat(), entry].sort((a, b) => a.seat - b.seat);
      for (const group of touching) groups.splice(groups.indexOf(group), 1);
      groups.push(merged);
    }
    return groups;
  }

  function pick<T extends { readonly seat: number; readonly order: RoundOrder }>(
    clash: readonly T[],
    step: number,
  ): T | undefined {
    if (rules.conflicts === "none") return undefined;
    if (rules.conflicts === "seat") return clash[0];
    const seed = { gameId, round: state.round, step, clash: clash.map(({ order }) => order) };
    const draw = Number.parseInt(sha256Hex(canonicalBytes(seed)).slice(0, 8), 16);
    return clash[draw % clash.length];
  }

  function clashRule() {
    if (rules.conflicts === "none") return "this game stops every order in a clash.";
    if (rules.conflicts === "seat") return "this game gives a clash to whoever joined first.";
    return "this game settles a clash by lot.";
  }

  function refused(code: keyof typeof refusals | "round-closed", guestId: string): RoundResult {
    const reason =
      code === "round-closed"
        ? `That round has closed; this is round ${state.round}.`
        : refusals[code];
    return { ok: false, refusal: { code, reason }, view: view(guestId) };
  }

  function view(guestId: string): RoundView {
    const ordering = state.state === "open" && state.orderers.includes(guestId);
    return {
      round: state.round,
      state: state.state,
      ...(state.state === "open" && { closesAt: state.closesAt }),
      ordering: ordering && present().has(guestId),
      // A copy: a caller editing it never changes what was committed.
      orders: ordering && given(guestId) ? structuredClone([...given(guestId)!]) : null,
    };
  }

  /** Why `guestId` may not change orders for `round` now, if they may not. */
  function barred(guestId: string, round: number) {
    if (state.state === "over") return "game-over" as const;
    if (round !== state.round) return "round-closed" as const;
    if (!view(guestId).ordering) return "not-ordering" as const;
    return undefined;
  }

  function report(guestId: string, now: number) {
    advance(now);
    const last = state.last;
    const player = last?.players.find((entry) => entry.guestId === guestId);
    if (!last || !player) return undefined;
    const { players: _players, ...round } = last;
    return structuredClone({ ...round, ...player });
  }

  return {
    view(guestId, now) {
      advance(now);
      return view(guestId);
    },
    order(guestId, round, orders, now) {
      advance(now);
      const bar = barred(guestId, round);
      if (bar) return refused(bar, guestId);
      const parsed = parse(orders);
      if (!parsed) return refused("orders-invalid", guestId);
      state = { ...state, orders: { ...state.orders, [guestId]: parsed } };
      advance(now);
      return { ok: true, view: view(guestId) };
    },
    withdraw(guestId, round, now) {
      advance(now);
      const bar = barred(guestId, round);
      if (bar) return refused(bar, guestId);
      const { [guestId]: _withdrawn, ...orders } = state.orders;
      state = { ...state, orders };
      return { ok: true, view: view(guestId) };
    },
    report,
    why(guestId, now) {
      const player = report(guestId, now);
      if (!player) return [];
      if (!player.ordering) return ["This round was not yours to order."];
      if (player.gave)
        return player.outcomes.length
          ? player.outcomes.map(({ why }) => why)
          : ["You gave no orders this round."];
      return [
        player.left
          ? "You gave no orders in time, so you left the game, as this game rules."
          : "You gave no orders in time, so you held, as this game rules.",
      ];
    },
    notify(guestId, enabled) {
      const consent = state.consent.filter((g) => g !== guestId);
      const waiting =
        enabled && state.state === "open" && view(guestId).ordering && !given(guestId);
      state = {
        ...state,
        consent: enabled ? [...consent, guestId] : consent,
        notices: [
          ...state.notices.filter((entry) => entry.guestId !== guestId),
          ...(waiting ? [notice(guestId, state.round, state.closesAt)] : []),
        ],
      };
    },
    due: () => (state.state === "open" ? state.closesAt : undefined),
    takeNotices() {
      const { notices } = state;
      state = { ...state, notices: [] };
      return structuredClone([...notices]);
    },
    record: () => structuredClone(state),
  };
}
