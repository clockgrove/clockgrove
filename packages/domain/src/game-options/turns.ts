// game-order: after space
// game-order: before lifecycle
import { z } from "zod";
import {
  count,
  type GameInput,
  type GameOption,
  type GamePerson,
  id,
  MAX_GAME_CONDITIONS,
  MAX_GAME_ENDINGS,
  MAX_GAME_PLAYERS,
  person,
  personFields,
  personOf,
  samePerson,
} from "../game-option.js";
import type { GameDeclaration, OpenGame } from "../games.js";
import { readSealed, roundClosed, type SealedRules } from "./sealed.js";

interface Character {
  readonly actorId: string;
  readonly fallback: string | readonly string[];
  readonly moves?: readonly {
    readonly type: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }[];
  readonly model?: {
    readonly alias: string;
    readonly maxCostMicrousd: number;
    readonly options?: readonly string[];
  };
}

type TurnEnd = { readonly count: number } | { readonly act: string };
type Phase = { readonly id: string } & (
  | { readonly rule: "free"; readonly end?: TurnEnd }
  | {
      readonly rule: "ordered";
      readonly end: TurnEnd;
      readonly first?: number;
      readonly deadlineMs?: number;
      readonly onTimeout?: "pass" | "advance";
    }
  | {
      readonly rule: "together";
      readonly lengthMs: number;
      readonly waitFor: "everyone" | "present";
      readonly deadlineMs?: number;
      readonly advance: boolean;
      readonly end?: TurnEnd;
    }
  | ({
      /** A together phase whose orders nobody else learns until they all settle at once. */
      readonly rule: "sealed";
      readonly lengthMs: number;
      readonly deadlineMs?: number;
      readonly advance: boolean;
    } & SealedRules)
);

const progress = z.strictObject({
  ...personFields,
  acts: count,
  spentMs: count,
  done: z.boolean(),
});
const wall = z.string().regex(/^[0-9]+$/u);
const turn = z.strictObject({
  phase: id,
  holder: z.strictObject(personFields).optional(),
  /** In a sealed round, everyone it asks, in the order they joined, each done once they gave theirs. */
  seats: z.array(progress).max(MAX_GAME_PLAYERS),
  deadline: wall.optional(),
  /** The number of the game's latest sealed round. */
  round: count.min(1).optional(),
  /** That round is open, or closed and not yet settled. */
  waits: z.literal(true).optional(),
  /** Why it closed. */
  closed: z.enum(["everyone", "time"]).optional(),
  /** When whoever still owes orders is reminded, until they have been. */
  remindAt: wall.optional(),
});
// package-export
export type GameTurn = z.infer<typeof turn>;
declare module "../game-option.js" {
  interface GameOptionActs {
    pass: { readonly kind: "game-pass"; readonly gameId: string };
  }
}
declare module "../games.js" {
  interface OpenGame {
    readonly turn?: z.infer<typeof turn>;
  }
  interface GameOptionFacts {
    pass: { readonly action: "game-pass" };
    turn: {
      readonly action: "game-turn";
      readonly beginsTurn?: true;
      readonly turn: z.infer<typeof turn>;
      /** What accounts say of a sealed round: it opened, its reminder is due, or it now asks `to` too. */
      readonly news?: "opened" | "reminder" | "asked";
      readonly to?: readonly GamePerson[];
    };
  }
  interface GameDeclaration {
    readonly turns?: {
      readonly characters?: readonly Character[];
      readonly acts: readonly string[];
      readonly pieces: readonly string[];
      readonly leaveOnExit: boolean;
      readonly phases: readonly Phase[];
    };
  }
}

const CODE = "INVALID_POLICY";
// One round can earn at most the longest visitor wait, a day of world work.
const DAY_MS = 86_400_000;

function readPhases(input: GameInput, value: unknown, acts: readonly string[], minimum: number) {
  const { at, each, record, oneOf, isRecord, told, whole, distinct, fail } = input;
  const path = `${at}.turns.phases`;
  function ending(raw: unknown, field: string): TurnEnd {
    if (isRecord(raw) && Object.hasOwn(raw, "act")) {
      const { act } = record(raw, field, ["act"]);
      return { act: oneOf(act, `${field}.act`, acts) };
    }
    const { count } = record(raw, field, ["count"]);
    return { count: whole(count, `${field}.count`, 1) };
  }
  const phases = each(value, path, MAX_GAME_ENDINGS, (raw, field): Phase => {
    const rule = oneOf(isRecord(raw) ? raw.rule : undefined, `${field}.rule`, [
      "free",
      "ordered",
      "together",
      "sealed",
    ]);
    const common = ["id", "rule"];
    if (rule === "ordered") {
      const row = record(raw, field, [...common, "end"], ["first", "deadlineMs", "onTimeout"]);
      if (row.onTimeout !== undefined && row.deadlineMs === undefined)
        fail(CODE, field + ".deadlineMs", "expected a deadline for the timeout");
      return {
        id: told(row.id, field + ".id"),
        rule,
        end: ending(row.end, field + ".end"),
        ...(row.first !== undefined && { first: whole(row.first, field + ".first", 1, minimum) }),
        ...(row.deadlineMs !== undefined && {
          deadlineMs: whole(row.deadlineMs, field + ".deadlineMs", 1),
        }),
        ...(row.onTimeout !== undefined && {
          onTimeout: oneOf(row.onTimeout, field + ".onTimeout", ["pass", "advance"]),
        }),
      };
    }
    const shared = [...common, "lengthMs", "advance"];
    const row =
      rule === "free"
        ? record(raw, field, common, ["end"])
        : rule === "together"
          ? record(raw, field, [...shared, "waitFor"], ["deadlineMs", "end"])
          : record(
              raw,
              field,
              [...shared, "from", "conflicts", "missing"],
              ["deadlineMs", "remindMs", "orders", "choose"],
            );
    const base = {
      id: told(row.id, `${field}.id`),
      ...(row.end !== undefined && { end: ending(row.end, `${field}.end`) }),
    };
    if (rule === "free") return { ...base, rule };
    if (typeof row.advance !== "boolean")
      return fail(CODE, `${field}.advance`, "expected a boolean");
    const timed = {
      lengthMs: whole(row.lengthMs, `${field}.lengthMs`, 1, DAY_MS),
      advance: row.advance,
      ...(row.deadlineMs !== undefined && {
        deadlineMs: whole(row.deadlineMs, `${field}.deadlineMs`, 1),
      }),
    } as const;
    return rule === "together"
      ? {
          ...base,
          rule,
          waitFor: oneOf(row.waitFor, `${field}.waitFor`, ["everyone", "present"]),
          ...timed,
        }
      : { id: base.id, rule, ...timed, ...readSealed(input, row, field, acts) };
  });
  distinct(
    phases.map(({ id }) => id),
    path,
  );
  phases.forEach((phase, i) => {
    if (phases.length > 1 && phase.rule === "free" && !phase.end)
      fail(CODE, `${path}[${i}].end`, "expected an end to reach the next phase");
  });
  return phases;
}

// package-export
export function gamePhase(game: GameDeclaration, open: OpenGame) {
  const phases = game.turns?.phases;
  return phases?.find((one) => one.id === open.turn?.phase) ?? phases?.[0];
}

// package-export
export function nextPlayer(open: OpenGame, first = 1) {
  const { players, turn } = open;
  const eligible = (player: (typeof players)[number]) =>
    player.status === "playing" &&
    !turn?.seats.some((seat) => samePerson(seat, player) && seat.done);
  // Joining or losing another seat must never interrupt a turn in progress.
  const holder = turn?.holder;
  const current =
    holder && players.find((player) => samePerson(player, holder) && eligible(player));
  if (current) return current;
  const start = first <= players.length ? first - 1 : 0;
  return [...players.slice(start), ...players.slice(0, start)].find(eligible);
}

// package-export
export function turnRefusal(
  game: GameDeclaration,
  open: OpenGame,
  who: GamePerson,
  duration: number,
) {
  const phase = gamePhase(game, open);
  if (!phase || open.since === undefined)
    return { code: "not-allowed", reason: "There is no turn in play." };
  if (phase.rule === "sealed")
    return {
      code: "sealed-round",
      reason: "This round takes its orders in secret and settles them together. Give yours for it.",
    };
  if (phase.rule === "ordered") {
    const next = nextPlayer(open, phase.first);
    if (next && !samePerson(next, who))
      return { code: "out-of-turn", reason: `It is ${next.personaId}'s turn.` };
  }
  const seat = open.turn?.seats.find((one) => samePerson(one, who));
  if (seat?.done) return { code: "out-of-turn", reason: "You have finished this turn." };
  if (phase.rule === "together" && duration > phase.lengthMs - (seat?.spentMs ?? 0))
    return { code: "turn-too-short", reason: "That would take longer than you have left." };
  return undefined;
}

export const option: GameOption = {
  keys: ["turns"],
  open: { turn: turn.optional() },
  leaving(open, who, remaining) {
    if (!open.turn || roundClosed(open)) return {};
    const seats = open.turn.seats.filter((one) => !samePerson(one, who));
    const { deadline: _deadline, remindAt: _remind, ...untimed } = open.turn;
    // A round nobody is left to give anything for keeps no time until somebody joins.
    const deserted = untimed.waits && !remaining.some(({ status }) => status === "playing");
    return { turn: { ...(deserted ? untimed : open.turn), seats } };
  },
  acts: [
    {
      kind: "game-pass",
      fields: ["gameId"],
      decide(game, open, member) {
        const no = turnRefusal(game, open, member, 0);
        return no
          ? { ok: false, ...no }
          : { ok: true, fact: { action: "game-pass", gameId: open.gameId, ...personOf(member) } };
      },
    },
  ],
  facts: [
    {
      schema: z.strictObject({ action: z.literal("game-pass"), ...person }),
      // The pass is the player's receipt. Settlement records the resulting turn separately.
      apply: ({ games }) => games,
    },
    {
      schema: z.strictObject({
        action: z.literal("game-turn"),
        ...person,
        beginsTurn: z.literal(true).optional(),
        turn,
        news: z.enum(["opened", "reminder", "asked"]).optional(),
        to: z.array(z.strictObject(personFields)).min(1).max(MAX_GAME_PLAYERS).optional(),
      }),
      apply({ fact, changed }) {
        if (fact.action !== "game-turn") throw new TypeError("expected a game turn");
        return changed({ turn: fact.turn });
      },
    },
  ],
  reader() {
    const allocated = new Set<string>();
    return (input, game) => {
      const { raw, at, record, each, distinct, told, thing, pieces, fail } = input;
      if (raw.turns === undefined) return {};
      const path = `${at}.turns`;
      const row = record(
        raw.turns,
        path,
        ["acts", "pieces", "leaveOnExit", "phases"],
        ["characters"],
      );
      if (typeof row.leaveOnExit !== "boolean")
        return fail(CODE, `${path}.leaveOnExit`, "expected a boolean");
      if (row.leaveOnExit && raw.space === undefined)
        fail(CODE, `${at}.space`, "expected a place to leave");
      if (game.atOnce !== 1)
        fail(CODE, `${at}.atOnce`, "only one game may control the same pieces");
      const acts = each(row.acts, `${path}.acts`, MAX_GAME_CONDITIONS, told);
      distinct(acts, `${path}.acts`);
      const dealt = pieces(input.text(raw.id, `${at}.id`, CODE));
      const owned = each(row.pieces, `${path}.pieces`, MAX_GAME_CONDITIONS, (value, field) => {
        const id = typeof value === "string" && dealt.has(value) ? value : thing(value, field);
        if (allocated.has(id)) fail(CODE, field, "already controlled by a game");
        allocated.add(id);
        return id;
      });
      const phases = readPhases(input, row.phases, acts, game.players.min);
      const turns = { acts, pieces: owned, leaveOnExit: row.leaveOnExit, phases };
      if (row.characters === undefined) return { turns };
      const seats = path + ".characters";
      if (game.players.max < 2) fail(CODE, seats, "expected a game with room for another player");
      const allowed = [...new Set([...acts, "game-pass", "game-choose", "game-orders"])];
      const characters = each(
        row.characters,
        seats,
        game.players.max - 1,
        (value, at): Character => {
          const seat = record(value, at, ["actorId"], ["fallback", "model", "moves"]);
          const actorId = thing(seat.actorId, at + ".actorId");
          const preferences = (raw: unknown, path: string) => {
            const list = each(raw, path, allowed.length, (value, field) =>
              input.oneOf(value, field, allowed),
            );
            distinct(list, path);
            return list;
          };
          const fallback =
            seat.fallback === undefined
              ? "game-pass"
              : Array.isArray(seat.fallback)
                ? preferences(seat.fallback, at + ".fallback")
                : input.oneOf(seat.fallback, at + ".fallback", allowed);
          const moves =
            seat.moves === undefined
              ? undefined
              : each(seat.moves, at + ".moves", MAX_GAME_CONDITIONS, (value, field) => {
                  const move = record(value, field, ["type", "payload"]);
                  const type = told(move.type, field + ".type");
                  if (!type.startsWith("visitor.") || !input.isRecord(move.payload))
                    return fail(CODE, field, "expected a visitor command and payload");
                  return { type, payload: move.payload };
                });
          const base = { actorId, fallback, ...(moves && { moves }) };
          if (seat.model === undefined) return base;
          const key = at + ".model";
          const model = record(seat.model, key, ["alias", "maxCostMicrousd"], ["options"]);
          const options =
            model.options === undefined ? undefined : preferences(model.options, key + ".options");
          return {
            ...base,
            model: {
              alias: told(model.alias, key + ".alias"),
              maxCostMicrousd: input.whole(model.maxCostMicrousd, key + ".maxCostMicrousd", 1),
              ...(options && { options }),
            },
          };
        },
      );
      distinct(
        characters.map(({ actorId }) => actorId),
        seats,
      );
      return { turns: { ...turns, characters } };
    };
  },
};
