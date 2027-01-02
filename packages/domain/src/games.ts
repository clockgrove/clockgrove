// package-export: *

import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import {
  count,
  distinct,
  GAME_ENDINGS_KEPT,
  GAME_TABLES_KEPT,
  type GameOption,
  type GameOptionAction,
  type GamePerson,
  id,
  ids,
  MAX_GAME_CONDITIONS,
  MAX_GAME_INVITED,
  MAX_GAME_PLAYERS,
  MAX_GAME_POINTS,
  MAX_GAMES,
  MAX_GAMES_AT_ONCE,
  type OptionDecision,
  person,
  personFields,
  personOf,
  samePerson,
} from "./game-option.js";
import { GAME_HINT_LEVELS } from "./game-options/hints.js";
import type { GameCondition, GameEnding, GameResult } from "./game-options/lifecycle.js";
import { validSeats } from "./game-options/sides.js";
import { placement, type StartPlacement } from "./game-options/starts.js";
import { TRY_RESULTS } from "./game-options/tests.js";
import { options } from "./game-options.list.js";
import { sha256Hex } from "./sha256.js";
import { type StancesState, stanceClosures } from "./stances.js";
import type { WorldState } from "./world.js";

/** An authored visitor.use. Its name identifies the act in game rules and the journal. */
export interface NamedUse {
  readonly name: string;
  readonly before: string;
  readonly after: string;
  readonly targetId?: string;
  readonly spaceId?: string;
  readonly tools?: readonly string[];
  readonly held?: boolean;
  readonly irreversible?: boolean;
  readonly requires?: "opened" | "marked" | "closed";
  readonly opens?: boolean;
  readonly takes?: number;
}

export type { GamePerson } from "./game-option.js";
export { currentHint } from "./game-options/hints.js";
export { onGameSide, sideHolding } from "./game-options/sides.js";
export { type AssignedStart, assignedStartOf, type StartPlacement } from "./game-options/starts.js";

export const gameOptions: readonly GameOption[] = options;
export const gameActs: readonly OptionDecision[] = gameOptions.flatMap(
  (option) => option.acts ?? [],
);
export const gameActFields = Object.fromEntries(
  gameActs.map((act) => [act.kind, act.fields]),
) as Record<GameOptionAction["kind"], readonly string[]>;
const optionFacts = gameOptions.flatMap((option) => option.facts ?? []);
const factsByAction = new Map(optionFacts.map((fact) => [fact.schema.shape.action.value, fact]));
if (factsByAction.size !== optionFacts.length) throw new Error("duplicate game option fact");
if (Object.keys(gameActFields).length !== gameActs.length)
  throw new Error("duplicate game option act");

/** A seat learns its own result, never the source, table or identities of other players. */
export function gameEndingFor(fact: GameFact, reader: GamePerson) {
  if (fact.action !== "game-ended") return;
  const seat = fact.players.find((one) => samePerson(one, reader));
  if (!seat) return;
  const { gameId, game, ending, says } = fact;
  return { gameId, game, ending, says, result: seat.result, score: seat.score };
}

export function gameReceipt(fact: GameFact) {
  return {
    action: fact.action,
    gameId: fact.gameId,
    ...(fact.action === "game-start" && { game: fact.game }),
    ...factsByAction.get(fact.action)?.receipt?.(fact),
  };
}

function fields(area: "start" | "open" | "ended" | "seat" | "player") {
  const shape: Record<string, z.ZodType> = {};
  for (const option of gameOptions) {
    for (const [key, value] of Object.entries(option[area] ?? {})) {
      if (Object.hasOwn(shape, key)) throw new Error(`duplicate game ${area} field ${key}`);
      shape[key] = value;
    }
  }
  return shape;
}
/** Town admission and private play use the same membership roles (02_authority.sql). */
export const GUEST_PLAYER_ROLES: readonly string[] = ["world-member", "world-guest"];

export interface GameDeclaration {
  readonly id: string;
  readonly name: string;
  readonly about: string;
  readonly players: {
    readonly min: number;
    readonly max: number;
    /** The visitor roles that may play; absent, any visitor. */
    readonly roles?: readonly string[];
    /** Exclude guest memberships even if they share a listed role. */
    readonly guests?: boolean;
  };
}

const personKey = ({ principalId, worldMembershipId, personaId }: GamePerson): string =>
  JSON.stringify([personaId, worldMembershipId, principalId]);

const keptKey = (one: KeptGamePoints) =>
  JSON.stringify([one.game, personKey(one), !!one.hint, one.points]);

export interface GameSeat extends GamePerson {}

const hintPayment = z.enum(["floor", "negative"]);
const maxPayments = MAX_GAME_POINTS * GAME_HINT_LEVELS.length;
const gameSource = z.strictObject({
  departure: z.strictObject({ eventId: id, sequence: z.string().regex(/^[0-9]+$/u) }).optional(),
  eventId: id,
  sequence: z.string().regex(/^[0-9]+$/u),
  ...personFields,
  act: id,
});
const credit = z.strictObject({
  at: z.string().regex(/^[0-9]+$/u),
  act: id,
  fromGameId: id.optional(),
  source: gameSource.optional(),
  skill: z.strictObject({ test: id, result: z.enum(TRY_RESULTS) }).optional(),
  commandId: id.optional(),
  says: id,
});
const change = credit.extend({ worth: z.number().int() });
// Repeated awards keep the most recent breakdown within the existing snapshot budget.
const maxChanges = MAX_GAME_POINTS + maxPayments + 1;
const changes = z.array(change).max(maxChanges).optional();
type Scored = {
  readonly truncated?: true | undefined;
  readonly changes?: readonly z.infer<typeof change>[];
};
export interface GamePlayer extends GameSeat, Scored {
  readonly status: "playing" | "gave-up";
  /** They agree to stop. */
  readonly agrees: boolean;
  readonly score: number;
  /** Kept costs still due after undo also took earnings back. */
  readonly hintDue?: number;
  readonly paidHints?: readonly string[];
  /** Actual charges after score floors, in paidHints order. */
  readonly hintCharges?: readonly number[];
  /** The points they already have in this game. */
  readonly awarded: readonly string[];
}

export interface OpenGame {
  readonly gameId: string;
  readonly game: string;
  /** When its play began; absent while it still waits for its fewest players. */
  readonly since?: bigint;
  /** When its time began, for a game that starts with the world, whoever has come since. */
  readonly from?: bigint;
  readonly players: readonly GamePlayer[];
  /** Once per game, even if the earner later leaves a side. */
  readonly groupAwards?: readonly string[];
  readonly invited: readonly GameSeat[];
}

export interface GameScore extends GamePerson {
  readonly score: number;
}

/** The score several games between the same players have come to. */
export interface GameTable {
  readonly fromGameId?: string | undefined;
  /** The game and the players it is between (`gameTableKey`). */
  readonly key: string;
  readonly games: number;
  readonly scores: readonly (GameScore & {
    readonly parts?: readonly { fromGameId: string; worth: number }[] | undefined;
  })[];
  /** The declared points or number of games is reached; the next game starts a new one. */
  readonly complete: boolean;
}

export interface EndedGame {
  readonly source?: z.infer<typeof gameSource> | undefined;
  readonly revealKnowledge?: true;
  readonly gameId: string;
  readonly game: string;
  /** The declared ending's id, or how it ended without one. */
  readonly ending: string;
  readonly name: string;
  readonly says: string;
  readonly players: readonly (GameScore &
    Scored & {
      readonly sideId?: string;
      readonly assisted?: true;
      readonly result: GameResult;
    })[];
  readonly table?: GameTable;
}

/** What the state alone keeps of an ended game, as option files declare it. */
// biome-ignore lint/suspicious/noEmptyInterface: filled by option files.
export interface KeptOfEnded {}

export interface GamesState {
  /** How many games of each declaration have started. */
  readonly started: readonly { readonly game: string; readonly count: number }[];
  readonly open: readonly OpenGame[];
  /** Latest last. */
  readonly ended: readonly (EndedGame & KeptOfEnded & { readonly at: bigint })[];
  /** Latest last. */
  readonly tables: readonly GameTable[];
  /** A table still running was dropped from `tables`: one that is not there may be in the journal. */
  readonly forgotten?: true;
  /** Points an undo kept whose game it took back: their player has them again in the next one they play. */
  readonly kept?: readonly KeptGamePoints[];
  /** The game whose ending stopped this world. */
  readonly over?: string;
}

/** Points of a declared game that stay with their player though the game went back. */
export interface KeptGamePoints extends GamePerson {
  readonly game: string;
  readonly points: string;
  readonly hint?: z.infer<typeof hintPayment> | undefined;
  readonly credit?: z.infer<typeof credit> | undefined;
  readonly worth: number;
}

// biome-ignore lint/suspicious/noEmptyInterface: filled by option files.
export interface GameOptionFacts {}
export interface GameStart {
  readonly action: "game-start";
  readonly gameId: string;
  readonly game: string;
  /** Nobody yet, when it starts with the world. */
  readonly players: readonly GameSeat[];
  /** Whether that is enough of them for play to begin. */
  readonly begins: boolean;
  /** The world time a game that starts with the world runs from. */
  readonly from?: string;
}
export type GameFact =
  | GameStart
  | (GamePerson & {
      readonly action: "game-invite";
      readonly gameId: string;
      /** Everyone here who uses the persona invited; each of them may join. */
      readonly invited: readonly GameSeat[];
    })
  | (GameSeat & {
      readonly action: "game-join";
      readonly placement?: StartPlacement;
      readonly gameId: string;
      readonly begins: boolean;
    })
  | (GamePerson & {
      readonly action: "game-give-up" | "game-agree";
      readonly gameId: string;
    })
  | (GamePerson & { readonly gameId: string } & GameOptionFacts[keyof GameOptionFacts])
  | (GamePerson & {
      readonly action: "game-points";
      readonly group?: true;
      readonly ending?: true;
      readonly gameId: string;
      readonly points: string;
      readonly when?:
        | GameCondition
        | { readonly is: "hint-paid"; readonly level: (typeof GAME_HINT_LEVELS)[number] };
      readonly hint?: z.infer<typeof hintPayment> | undefined;
      readonly credit?: z.infer<typeof credit> | undefined;
      readonly worth: number;
    })
  | (EndedGame & {
      readonly action: "game-ended";
      readonly carryover?: GameEnding["carryover"];
      /** Where it is perceived. */
      readonly spaces: readonly string[];
      readonly stops?: true;
    });

const awardCondition: z.ZodType = z.lazy(() =>
  z.union([
    z.strictObject({ is: z.literal("account-held") }),
    z.strictObject({ is: z.literal("setting"), settingId: id, optionId: id }),
    z.strictObject({ is: z.literal("thing-in"), thing: id, space: id }),
    z.strictObject({ is: z.literal("thing-inside"), thing: id, container: id }),
    z.strictObject({
      is: z.literal("thing-state"),
      thing: id,
      state: z.enum(["broken", "opened", "consumed", "burning", "gone"]),
    }),
    z
      .strictObject({
        is: z.literal("amount"),
        thing: id,
        atLeast: count.optional(),
        atMost: count.optional(),
      })
      .refine(({ atLeast, atMost }) => atLeast !== undefined || atMost !== undefined),
    z.strictObject({ is: z.literal("player-in"), space: id }),
    z.strictObject({ is: z.literal("player-holds"), thing: id }),
    z.strictObject({ is: z.literal("player-holds-piece"), piece: id }),
    z.strictObject({ is: z.literal("player-laid"), piece: id, pile: id }),
    z.strictObject({ is: z.literal("move-is"), pieces: ids(MAX_GAME_CONDITIONS) }),
    z.strictObject({ is: z.literal("sensed"), thing: id }),
    z.strictObject({ is: z.enum(["sensed", "sound-stopped", "sound-returned"]), sound: id }),
    z.strictObject({ is: z.literal("dropped"), thing: id, space: id.optional() }),
    z.strictObject({ is: z.literal("acted"), act: id, thing: id.optional() }),
    z.strictObject({ is: z.literal("earned"), point: id }),
    z.strictObject({ is: z.literal("score"), atLeast: count }),
    z.strictObject({ is: z.literal("elapsed"), ms: count.min(1) }),
    z.strictObject({ is: z.literal("tried"), test: id, result: z.enum(TRY_RESULTS) }),
    z.strictObject({
      is: z.literal("chosen"),
      phase: id,
      option: id.optional(),
      who: z.literal("another").optional(),
    }),
    z.strictObject({
      is: z.enum(["all", "any"]),
      of: z.array(awardCondition).max(MAX_GAME_CONDITIONS),
    }),
    z.strictObject({ is: z.literal("not"), of: awardCondition }),
  ]),
);

const points = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const results = z.enum(["win", "loss", "neither"]);

const seatFields = { ...personFields, ...fields("seat") };
const people = (max: number) => distinct(z.strictObject(seatFields), max, personKey);
const tableSchema = z.strictObject({
  fromGameId: id.optional(),
  key: id,
  games: count.min(1),
  scores: distinct(
    z.strictObject({
      ...personFields,
      score: points,
      parts: z
        .array(z.strictObject({ fromGameId: id, worth: points }))
        .max(GAME_ENDINGS_KEPT)
        .optional(),
    }),
    MAX_GAME_PLAYERS,
    personKey,
  ),
  complete: z.boolean(),
});
const endedFields = {
  source: gameSource.optional(),
  revealKnowledge: z.literal(true).optional(),
  gameId: id,
  game: id,
  ending: id,
  name: id,
  says: id,
  players: distinct(
    z.strictObject({
      ...seatFields,
      score: points,
      truncated: z.literal(true).optional(),
      changes,
      assisted: z.literal(true).optional(),
      result: results,
    }),
    MAX_GAME_PLAYERS,
    personKey,
  ),
  table: tableSchema.optional(),
};
const gamesSchema = z.strictObject({
  started: distinct(
    z.strictObject({ game: id, count: count.min(1) }),
    // One for each game this world's packs ever declared.
    Number.MAX_SAFE_INTEGER,
    ({ game }) => game,
  ),
  open: distinct(
    z
      .strictObject({
        gameId: id,
        game: id,
        groupAwards: ids(MAX_GAME_POINTS).optional(),
        since: z.bigint().min(0n).optional(),
        from: z.bigint().min(0n).optional(),
        players: distinct(
          z.strictObject({
            ...seatFields,
            ...fields("player"),
            status: z.enum(["playing", "gave-up"]),
            agrees: z.boolean(),
            score: points,
            awarded: ids(MAX_GAME_POINTS),
            hintDue: count.optional(),
            paidHints: ids(maxPayments).optional(),
            hintCharges: z.array(count).max(maxPayments).optional(),
            truncated: z.literal(true).optional(),
            changes,
          }),
          MAX_GAME_PLAYERS,
          personKey,
        ),
        ...fields("open"),
        invited: people(MAX_GAME_INVITED),
      })
      .refine((game) => validSeats(game as OpenGame), "invalid game seats"),
    // One more of a game may start before the abandoned one it replaces is ended.
    MAX_GAMES * (MAX_GAMES_AT_ONCE + 1),
    ({ gameId }) => gameId,
  ),
  ended: distinct(
    z.strictObject({ ...endedFields, ...fields("ended"), at: z.bigint().min(0n) }),
    GAME_ENDINGS_KEPT,
    ({ gameId }) => gameId,
  ),
  tables: distinct(tableSchema, GAME_TABLES_KEPT, ({ key }) => key),
  forgotten: z.literal(true).optional(),
  kept: distinct(
    z.strictObject({
      ...personFields,
      game: id,
      points: id,
      worth: points,
      hint: hintPayment.optional(),
      credit: credit.optional(),
    }),
    // Each player's points of each game this world's packs ever declared.
    Number.MAX_SAFE_INTEGER,
    keptKey,
  )
    .min(1)
    .optional(),
  over: id.optional(),
});

const factSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("game-start"),
    gameId: id,
    game: id,
    ...fields("start"),
    players: people(MAX_GAME_PLAYERS),
    begins: z.boolean(),
    from: z
      .string()
      .regex(/^\d{1,30}$/u)
      .optional(),
  }),
  z.strictObject({
    action: z.literal("game-invite"),
    ...person,
    invited: people(MAX_GAME_INVITED).min(1),
  }),
  z.strictObject({
    action: z.literal("game-join"),
    placement: placement.optional(),
    ...person,
    ...fields("seat"),
    begins: z.boolean(),
  }),
  z.strictObject({ action: z.literal("game-give-up"), ...person }),
  z.strictObject({ action: z.literal("game-agree"), ...person }),

  ...optionFacts.map((fact) => fact.schema),
  z.strictObject({
    action: z.literal("game-points"),
    group: z.literal(true).optional(),
    ending: z.literal(true).optional(),
    ...person,
    points: id,
    when: z
      .union([
        awardCondition,
        z.strictObject({ is: z.literal("hint-paid"), level: z.enum(GAME_HINT_LEVELS) }),
      ])
      .optional(),
    worth: points,
    hint: hintPayment.optional(),
    credit: credit.optional(),
  }),
  z.strictObject({
    action: z.literal("game-ended"),
    ...endedFields,
    carryover: z
      .strictObject({
        kind: z.literal("writing"),
        space: id,
        maxLength: z.number().int().min(1).max(280),
        keep: z.number().int().min(1).max(5),
      })
      .optional(),
    spaces: ids(MAX_GAME_PLAYERS),
    stops: z.literal(true).optional(),
  }),
]);

/** The fact a recorded value is, or `undefined` when it is not one of a game's. */
export function gameFactOf(value: unknown): GameFact | undefined {
  const parsed = factSchema.safeParse(value);
  return parsed.success ? (parsed.data as GameFact) : undefined;
}

export function validateGamesState(value: unknown): asserts value is GamesState {
  const parsed = gamesSchema.safeParse(value);
  if (!parsed.success)
    throw new DomainValidationError(
      ["state.games", ...parsed.error.issues[0]!.path.map(String)].join("."),
      "invalid games state",
    );
}

/** What tells one table from another: its game and exactly who plays it, as one hash. */
export function gameTableKey(game: string, players: readonly GamePerson[]): string {
  return sha256Hex(
    new TextEncoder().encode(JSON.stringify([game, ...players.map(personKey).sort()])),
  );
}

/** The table a recorded value is, as an ending's `table` holds it. */
export function decodeGameTable(value: unknown): GameTable {
  const parsed = tableSchema.safeParse(value);
  if (!parsed.success) throw new DomainValidationError("fact.table", "invalid game table");
  return parsed.data;
}

const NO_GAMES: GamesState = Object.freeze({ started: [], open: [], ended: [], tables: [] });

export function gameStarting(game: GameDeclaration) {
  const fields: Partial<GameStart> = {};
  for (const option of gameOptions) Object.assign(fields, option.starting?.(game));
  return fields;
}
function gameStarted(fact: GameStart) {
  const fields: Partial<OpenGame> = {};
  for (const option of gameOptions) Object.assign(fields, option.started?.(fact));
  return fields;
}
function player(person: GameSeat, time: bigint): GamePlayer {
  const fields: Partial<GamePlayer> = {};
  for (const option of gameOptions) Object.assign(fields, option.join?.(person, time));
  return {
    ...personOf(person),
    ...fields,
    status: "playing",
    agrees: false,
    score: 0,
    awarded: [],
  };
}

/** The players who come into a game of `game`, with what an undo kept for them, and what it still keeps. */
function takeKept(games: GamesState, game: string, players: readonly GamePlayer[]) {
  const due = (one: KeptGamePoints) =>
    one.game === game && players.some((player) => samePerson(player, one));
  const { kept = [], ...rest } = games;
  const left = kept.filter((one) => !due(one));
  return {
    rest: { ...rest, ...(left.length > 0 && { kept: left }) },
    players: players.map((player) => {
      const theirs = kept.filter((one) => due(one) && samePerson(player, one));
      return theirs.reduce<GamePlayer>(
        (current, one) => ({ ...current, ...award(current, one) }),
        player,
      );
    }),
  };
}

// Undo can restore a lower balance than the one the player bought the hint with.
function award(
  player: GamePlayer,
  fact: Pick<KeptGamePoints, "points" | "hint" | "credit" | "worth"> & { readonly ending?: true },
) {
  // When undo removes the earnings too, keep the unpaid part against future gains.
  const due = (player.hintDue ?? 0) + (fact.hint === "floor" ? -fact.worth : 0);
  const balance = player.score + (fact.hint === "floor" ? 0 : fact.worth);
  const paid = Math.min(due, Math.max(0, balance));
  return {
    score: balance - paid,
    ...((player.hintDue || due > paid) && { hintDue: due - paid }),
    ...(fact.hint
      ? {
          paidHints: [...(player.paidHints ?? []), fact.points],
          hintCharges: [...(player.hintCharges ?? []), -fact.worth],
        }
      : !fact.ending &&
        !player.awarded.includes(fact.points) && { awarded: [...player.awarded, fact.points] }),
    ...(fact.credit && {
      ...(player.changes?.length === maxChanges && { truncated: true as const }),
      changes: [...(player.changes ?? []), { ...fact.credit, worth: fact.worth }].slice(
        -maxChanges,
      ),
    }),
  };
}

function refuse(field: string, message: string): never {
  throw new DomainValidationError(`fact.${field}`, message);
}

/** The games as `fact` leaves them, at `time`. */
export function applyGameFact(
  games: GamesState = NO_GAMES,
  fact: GameFact,
  time: bigint,
): GamesState {
  if (fact.action === "game-start") {
    if (games.open.some(({ gameId }) => gameId === fact.gameId)) refuse("gameId", "already open");
    if (!validSeats(fact)) refuse("players", "invalid starting seats");
    const before = games.started.find(({ game }) => game === fact.game)?.count ?? 0;
    const { rest, players } = takeKept(
      games,
      fact.game,
      fact.players.map((seat) => player(seat, time)),
    );
    return {
      ...rest,
      started: [
        ...games.started.filter(({ game }) => game !== fact.game),
        { game: fact.game, count: before + 1 },
      ],
      open: [
        ...games.open,
        {
          gameId: fact.gameId,
          game: fact.game,
          ...(fact.begins && { since: time }),
          ...(fact.from !== undefined && { from: BigInt(fact.from) }),
          ...gameStarted(fact),
          players,
          invited: [],
        },
      ],
    };
  }
  const open = games.open.find(({ gameId }) => gameId === fact.gameId);
  if (!open) return refuse("gameId", "no such open game");
  if (fact.action === "game-ended") {
    const { action: _action, spaces: _spaces, carryover: _offer, stops, ...ended } = fact;
    const kept: Partial<KeptOfEnded> = {};
    for (const option of gameOptions) Object.assign(kept, option.keeps?.(open));
    const tables = fact.table
      ? [...games.tables.filter(({ key }) => key !== fact.table!.key), fact.table]
      : games.tables;
    // One that is complete is spent, so it goes before any that its players still add to.
    const dropped =
      tables.length > GAME_TABLES_KEPT
        ? (tables.find(({ complete }) => complete) ?? tables[0])
        : undefined;
    return {
      ...games,
      open: games.open.filter((one) => one !== open),
      ended: [
        ...games.ended,
        {
          ...ended,
          ...kept,
          at: time,
          players: ended.players.map((player) => {
            const prior = open.players.find((one) => samePerson(one, player));
            return prior?.changes
              ? {
                  ...player,
                  changes: prior.changes,
                  ...(prior.truncated && { truncated: true as const }),
                }
              : player;
          }),
        },
      ].slice(-GAME_ENDINGS_KEPT),
      tables: tables.filter((table) => table !== dropped),
      ...(dropped && !dropped.complete && { forgotten: true as const }),
      ...(stops && { over: fact.gameId }),
    };
  }
  const changedIn = (held: GamesState, next: Partial<OpenGame>): GamesState => ({
    ...held,
    open: held.open.map((one) => (one === open ? { ...open, ...next } : one)),
  });
  const changed = (next: Partial<OpenGame>) => changedIn(games, next);
  if (fact.action === "game-join") {
    if (open.players.some((one) => samePerson(one, fact)))
      refuse("personaId", "already in the game");
    const side = open.sides?.find((one) => one.id === fact.sideId);
    const count = open.players.filter((one) => one.sideId === fact.sideId).length;
    if (
      open.sides &&
      (!side ||
        count >= side.capacity ||
        !open.invited.some((one) => samePerson(one, fact) && one.sideId === fact.sideId))
    )
      return refuse("sideId", "no invited seat");
    const { rest, players } = takeKept(games, open.game, [player(fact, time)]);
    return changedIn(rest, {
      players: [...open.players, ...players],
      invited: open.invited.filter(
        (one) =>
          !samePerson(one, fact) &&
          !(side && count + 1 === side.capacity && one.sideId === side.id),
      ),
      ...(fact.begins && { since: time }),
    });
  }
  const handler = factsByAction.get(fact.action);
  const playing =
    open.players.find(
      (one) =>
        samePerson(one, fact) &&
        (one.status === "playing" || (fact.action === "game-points" && fact.ending)),
    ) ??
    // No such fact changes a player's own seat (`became`, `leave`).
    (handler?.whoever ? player(fact, time) : refuse("personaId", "not playing the game"));
  const became = (next: Partial<GamePlayer>, gameChange?: Partial<OpenGame>) =>
    changed({
      ...gameChange,
      players: open.players.map((one) => (one === playing ? { ...playing, ...next } : one)),
    });

  const leave = () => {
    const players = open.players.filter((one) => one !== playing);
    const left: Partial<OpenGame> = {};
    for (const option of gameOptions) Object.assign(left, option.leaving?.(open, playing, players));
    if (open.sides) {
      const remaining = players.some((one) => one.sideId === playing.sideId);
      const side = open.sides.find((one) => one.id === playing.sideId);
      if (!side) return refuse("sideId", "no such side");
      const effect = remaining ? ("remaining" as const) : side.onAbandon.kind;
      const departure = { personaId: playing.personaId, effect };
      const sides = open.sides.map((one) => (one === side ? { ...side, departure } : one));
      return changed({
        ...left,
        players,
        sides,
        invited:
          effect === "hold" || effect === "dissolve"
            ? open.invited.filter((one) => one.sideId !== side.id)
            : open.invited,
      });
    }
    // Nothing is given up before play begins: whoever leaves makes room, unless nobody else is left.
    if (open.since === undefined && open.players.length > 1) return changed({ ...left, players });
    return changed({
      ...left,
      players: open.players.map((one) =>
        one === playing ? { ...playing, status: "gave-up", agrees: false } : one,
      ),
    });
  };
  switch (fact.action) {
    case "game-invite":
      return changed({
        invited: [
          ...open.invited.filter((one) => !fact.invited.some((also) => samePerson(one, also))),
          ...fact.invited,
        ],
      });

    case "game-give-up":
      return leave();
    case "game-agree":
      return became({ agrees: true });
    case "game-points": {
      if (!fact.group) return became(award(playing, fact));
      const paid = open.groupAwards ?? [];
      if (paid.includes(fact.points)) return refuse("points", "already earned by the group");
      return became(award(playing, fact), { groupAwards: [...paid, fact.points] });
    }

    default: {
      if (!handler) return refuse("action", "unknown game fact");
      return handler.apply({ games, open, fact, time, changed, became, leave });
    }
  }
}

/** Points an undo leaves with their player, recorded with it. */
export interface KeptPoints extends KeptGamePoints {
  /** The game they were given in, which the undo may have taken back. */
  readonly gameId: string;
}

/** What the engine had spent and sent since the act, which no undo gets back. */
export interface EngineKept {
  readonly modelCalls: number;
  /** What characters had sent or done outside the world, and the news delivered to players. */
  readonly sent: number;
}

const discardedOrder = z.strictObject({ ...person, round: count.min(1) });
type DiscardedOrder = z.infer<typeof discardedOrder>;

/** What the journal keeps of an undo: how many acts, whose, and what stays. */
export interface UndoneFact {
  readonly action: "undone";
  readonly discarded?: readonly DiscardedOrder[] | undefined;
  readonly acts: number;
  readonly players: readonly string[];
  readonly kept: readonly KeptPoints[];
  readonly closures?: StancesState["closed"] | undefined;
  /** Whose stays had ended for good since: an undo brings nobody's back. */
  readonly ended?: readonly EndedStay[] | undefined;
  readonly engine: EngineKept;
}
type EndedStay = Pick<GamePerson, "principalId" | "personaId">;

const undoneSchema = z.strictObject({
  action: z.literal("undone"),
  discarded: z.array(discardedOrder).optional(),
  acts: count,
  players: z.array(id),
  kept: z.array(
    z.strictObject({
      ...person,
      game: id,
      points: id,
      worth: points,
      hint: hintPayment.optional(),
      credit: credit.optional(),
    }),
  ),
  closures: stanceClosures.optional(),
  ended: z
    .array(z.strictObject({ principalId: id, personaId: id }))
    .min(1)
    .optional(),
  engine: z.strictObject({ modelCalls: count, sent: count }),
});

/** The fact a recorded value is, or `undefined` when it is not an undo's. */
export function undoneFactOf(value: unknown): UndoneFact | undefined {
  const parsed = undoneSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** An undo must never bring back the old contents of an edited or withdrawn order.
 * Carry just the affected seats through repeated rewinds, including returns to a save. */
export function discardedOrders(restored: GamesState | undefined, facts: readonly unknown[]) {
  const key = (gameId: string, round: number, who: GamePerson) =>
    JSON.stringify([gameId, round, personKey(who)]);
  const pending = new Map<string, DiscardedOrder>();
  for (const { gameId, turn, sealed } of restored?.open ?? []) {
    if (!turn?.round) continue;
    for (const who of sealed ?? [])
      pending.set(key(gameId, turn.round, who), {
        gameId,
        round: turn.round,
        ...personOf(who),
      });
  }
  if (!pending.size) return {};
  const discarded: DiscardedOrder[] = [];
  for (const value of facts) {
    const fact = gameFactOf(value);
    for (const edit of fact?.action === "game-orders"
      ? [fact]
      : (undoneFactOf(value)?.discarded ?? [])) {
      const id = key(edit.gameId, edit.round, edit);
      const seat = pending.get(id);
      if (!seat) continue;
      discarded.push(seat);
      pending.delete(id);
    }
  }
  return discarded.length ? { discarded } : {};
}

/** Use the ordinary withdrawal reducer on both replay and live restoration. */
export function forgetDiscardedOrders(state: WorldState, discarded: UndoneFact["discarded"]) {
  if (!state.games || !discarded?.length) return state;
  const games = discarded.reduce(
    (held, seat) =>
      applyGameFact(held, { action: "game-orders", ...seat, given: false }, state.simulationTime),
    state.games,
  );
  return { ...state, games };
}

/** The points of `facts`, taken back, that the pack keeps through an undo and `restored` does not hold. */
export function keptThroughUndo(
  declared: readonly GameDeclaration[] | undefined,
  restored: GamesState | undefined,
  facts: readonly unknown[],
): readonly KeptPoints[] {
  const kept = new Map<string, KeptPoints>();
  const games = new Map(restored?.open.map(({ gameId, game }) => [gameId, game]));
  for (const value of facts) {
    const fact = gameFactOf(value);
    if (fact?.action === "game-start") games.set(fact.gameId, fact.game);
    const game = fact && games.get(fact.gameId);
    const found: readonly KeptPoints[] =
      fact?.action === "game-points"
        ? fact.ending || game === undefined
          ? []
          : [
              {
                ...personOf(fact),
                gameId: fact.gameId,
                game,
                points: fact.points,
                ...(fact.hint && { hint: fact.hint }),
                ...(fact.credit && { credit: fact.credit }),
                worth: fact.worth,
              },
            ]
        : (undoneFactOf(value)?.kept ?? []);
    for (const one of found) {
      const point = declared
        ?.find(({ id }) => id === one.game)
        ?.score?.points.find(({ id }) => id === one.points);
      if (!one.hint && point?.undo !== "kept") continue;
      const player = playingIn(restored, one);
      if (player) {
        if (!(one.hint ? player.paidHints : player.awarded)?.includes(one.points))
          kept.set(`${one.gameId}/${keptKey(one)}`, one);
      } else if (!restored?.kept?.some((other) => keptKey(other) === keptKey(one)))
        kept.set(keptKey(one), one);
    }
  }
  return [...kept.values()];
}

/** The player who still plays the game that `kept` points were given in. */
const playingIn = (games: GamesState | undefined, kept: KeptPoints) =>
  games?.open
    .find(({ gameId }) => gameId === kept.gameId)
    ?.players.find((one) => samePerson(one, kept) && one.status === "playing");

/** The state with the points an undo kept: in the game they were given in, or for the next one. */
export function applyKeptPoints(state: WorldState, kept: readonly KeptPoints[]): WorldState {
  if (!kept.length) return state;
  const games = kept.reduce<GamesState>((held, { game, ...one }) => {
    if (playingIn(held, { game, ...one }))
      return applyGameFact(held, { action: "game-points", ...one }, state.simulationTime);
    const { gameId, ...points } = one;
    const carried = {
      ...points,
      game,
      ...(one.credit && { credit: { fromGameId: gameId, ...one.credit } }),
    };
    return { ...held, kept: [...(held.kept ?? []), carried] };
  }, state.games ?? NO_GAMES);
  return { ...state, games };
}

/** The undo receipt covers the world. Each restored place or crossing keeps only its characters'
 * closures, replacing earlier ones on the same subject without changing any ended stance. */
export function closuresHere(
  state: Pick<WorldState, "entities">,
  closures: UndoneFact["closures"],
) {
  if (!closures?.length) return [];
  const here = new Set<string>(state.entities.map(({ objectId }) => objectId));
  return closures.filter(({ actorId }) => here.has(actorId));
}

export function applyKeptClosures<T extends Pick<WorldState, "stances">>(
  state: T,
  kept: StancesState["closed"],
): T {
  if (!kept.length) return state;
  const { ended = [], closed = [] } = state.stances ?? {};
  const key = ({ actorId, subjectId }: (typeof kept)[number]) =>
    JSON.stringify([actorId, subjectId]);
  const replaced = new Set(kept.map(key));
  return {
    ...state,
    stances: { ended, closed: [...closed.filter((one) => !replaced.has(key(one))), ...kept] },
  };
}
