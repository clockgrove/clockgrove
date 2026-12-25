import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";

/** What an ending is for one player. */
export type GameResult = "win" | "loss" | "neither";

/** Something true or false of the world, or of the world and one player of the game. */
export type GameCondition =
  | { readonly is: "thing-in"; readonly thing: string; readonly space: string }
  | { readonly is: "thing-inside"; readonly thing: string; readonly container: string }
  | {
      readonly is: "thing-state";
      readonly thing: string;
      readonly state: "broken" | "opened" | "consumed" | "gone";
    }
  | {
      readonly is: "amount";
      readonly thing: string;
      readonly atLeast?: number;
      readonly atMost?: number;
    }
  | { readonly is: "player-in"; readonly space: string }
  | { readonly is: "player-holds"; readonly thing: string }
  | { readonly is: "score"; readonly atLeast: number }
  | { readonly is: "elapsed"; readonly ms: number }
  | { readonly is: "all" | "any"; readonly of: readonly GameCondition[] }
  | { readonly is: "not"; readonly of: GameCondition };

/** How an ending is named and told, and what it is for the players it names and for the others. */
export interface GameOutcome {
  readonly name: string;
  readonly says: string;
  readonly result: GameResult;
  readonly others: GameResult;
}

export interface GameEnding extends GameOutcome {
  readonly id: string;
  /** What brings it about, in words for its players. */
  readonly how: string;
  readonly when: GameCondition;
  /** Whether one player the condition holds for is enough, or it must hold for every player. */
  readonly who: "any" | "all";
  /** Points for the players it names. */
  readonly points?: number;
  /** The world stops with the game, where a world may stop: never in a town. */
  readonly world?: "stops";
}

export interface GameDeclaration {
  readonly id: string;
  readonly name: string;
  readonly about: string;
  readonly players: {
    readonly min: number;
    readonly max: number;
    /** The visitor roles that may play; absent, any visitor. */
    readonly roles?: readonly string[];
  };
  readonly start:
    | { readonly on: "world" }
    | { readonly on: "players" }
    | { readonly on: "event"; readonly type: string; readonly thing?: string };
  /** How many may run at once. */
  readonly atOnce: number;
  /** Where it is played, and so where its ending is perceived; absent, wherever its players are. */
  readonly space?: string;
  readonly score?: {
    readonly name: string;
    /** Points a player gets once in a game, when the condition first holds for them. */
    readonly points: readonly {
      readonly id: string;
      readonly worth: number;
      readonly when: GameCondition;
    }[];
    /** The score carries over games between the same players until one has the points, or the games are played. */
    readonly carry?: { readonly points: number } | { readonly games: number };
  };
  readonly endings: readonly GameEnding[];
  readonly givingUp: GameOutcome;
  readonly agreeing: GameOutcome;
}

/** The limits below are decisions of issue 2173: they bound what one act judges and a state holds. */
export const MAX_GAMES = 16;
export const MAX_GAMES_AT_ONCE = 8;
export const MAX_GAME_PLAYERS = 16;
export const MAX_GAME_ENDINGS = 16;
export const MAX_GAME_POINTS = 32;
/** The most conditions one game may nest and list in all its points and endings. */
export const MAX_GAME_CONDITIONS = 128;
/** The most points one award, ending or carried score may be worth. */
export const MAX_GAME_WORTH = 1_000_000;
/** How many people a game's players may have invited who have not joined yet. */
export const MAX_GAME_INVITED = 32;
/** The latest endings and carried tables a world's state keeps; older ones stay in the journal. */
export const GAME_ENDINGS_KEPT = 32;
export const GAME_TABLES_KEPT = 64;

export interface GamePlayer {
  readonly personaId: string;
  readonly status: "playing" | "gave-up";
  /** They agree to stop. */
  readonly agrees: boolean;
  readonly score: number;
  /** The points they already have in this game. */
  readonly awarded: readonly string[];
}

export interface OpenGame {
  readonly gameId: string;
  readonly game: string;
  /** When its play began; absent while it still waits for its fewest players. */
  readonly since?: bigint;
  readonly players: readonly GamePlayer[];
  readonly invited: readonly string[];
}

export interface GameScore {
  readonly personaId: string;
  readonly score: number;
}

/** The score several games between the same players have come to. */
export interface GameTable {
  readonly games: number;
  readonly scores: readonly GameScore[];
  /** The declared points or number of games is reached; the next game starts a new one. */
  readonly complete: boolean;
}

export interface EndedGame {
  readonly gameId: string;
  readonly game: string;
  /** The declared ending's id, or how it ended without one. */
  readonly ending: string;
  readonly name: string;
  readonly says: string;
  readonly players: readonly (GameScore & { readonly result: GameResult })[];
  readonly table?: GameTable;
}

export interface GamesState {
  /** How many games of each declaration have started. */
  readonly started: readonly { readonly game: string; readonly count: number }[];
  readonly open: readonly OpenGame[];
  /** Latest last. */
  readonly ended: readonly (EndedGame & { readonly at: bigint })[];
  /** Latest last; the players are in id order. */
  readonly tables: readonly (GameTable & { readonly game: string })[];
  /** The game whose ending stopped this world. */
  readonly over?: string;
}

/** `ending` of a game that ended without one its pack lists. */
export const GAVE_UP = "gave-up";
export const AGREED = "agreed";
export const ABANDONED = "abandoned";

export type GameFact =
  | {
      readonly action: "game-start";
      readonly gameId: string;
      readonly game: string;
      readonly players: readonly string[];
      /** Whether that is enough of them for play to begin. */
      readonly begins: boolean;
    }
  | {
      readonly action: "game-invite";
      readonly personaId: string;
      readonly gameId: string;
      readonly invited: string;
    }
  | {
      readonly action: "game-join";
      readonly personaId: string;
      readonly gameId: string;
      readonly begins: boolean;
    }
  | { readonly action: "game-give-up"; readonly personaId: string; readonly gameId: string }
  | { readonly action: "game-agree"; readonly personaId: string; readonly gameId: string }
  | {
      readonly action: "game-points";
      readonly personaId: string;
      readonly gameId: string;
      readonly points: string;
      readonly worth: number;
    }
  | (EndedGame & {
      readonly action: "game-ended";
      /** Where it is perceived. */
      readonly spaces: readonly string[];
      readonly stops?: true;
    });

const id = z.string().min(1);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const points = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const results = z.enum(["win", "loss", "neither"]);
const distinct = <T extends z.ZodType>(entry: T, max: number, key: (value: z.infer<T>) => string) =>
  z
    .array(entry)
    .max(max)
    .refine((values) => new Set(values.map(key)).size === values.length, "must be distinct");
const people = (max: number) => distinct(id, max, String);
const scores = distinct(
  z.strictObject({ personaId: id, score: points }),
  MAX_GAME_PLAYERS,
  (value) => value.personaId,
);
const tableFields = { games: count.min(1), scores, complete: z.boolean() };
const endedFields = {
  gameId: id,
  game: id,
  ending: id,
  name: id,
  says: id,
  players: distinct(
    z.strictObject({ personaId: id, score: points, result: results }),
    MAX_GAME_PLAYERS,
    (value) => value.personaId,
  ),
  table: z.strictObject(tableFields).optional(),
};
const gamesSchema = z.strictObject({
  started: distinct(
    z.strictObject({ game: id, count: count.min(1) }),
    // One for each game this world's packs ever declared.
    Number.MAX_SAFE_INTEGER,
    ({ game }) => game,
  ),
  open: distinct(
    z.strictObject({
      gameId: id,
      game: id,
      since: z.bigint().min(0n).optional(),
      players: distinct(
        z.strictObject({
          personaId: id,
          status: z.enum(["playing", "gave-up"]),
          agrees: z.boolean(),
          score: points,
          awarded: people(MAX_GAME_POINTS),
        }),
        MAX_GAME_PLAYERS,
        (value) => value.personaId,
      ),
      invited: people(MAX_GAME_INVITED),
    }),
    // One more of a game may start before the abandoned one it replaces is ended.
    MAX_GAMES * (MAX_GAMES_AT_ONCE + 1),
    ({ gameId }) => gameId,
  ),
  ended: distinct(
    z.strictObject({ ...endedFields, at: z.bigint().min(0n) }),
    GAME_ENDINGS_KEPT,
    ({ gameId }) => gameId,
  ),
  tables: distinct(z.strictObject({ ...tableFields, game: id }), GAME_TABLES_KEPT, tableKey),
  over: id.optional(),
});

const person = { personaId: id, gameId: id };
const factSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("game-start"),
    gameId: id,
    game: id,
    players: people(MAX_GAME_PLAYERS).min(1),
    begins: z.boolean(),
  }),
  z.strictObject({ action: z.literal("game-invite"), ...person, invited: id }),
  z.strictObject({ action: z.literal("game-join"), ...person, begins: z.boolean() }),
  z.strictObject({ action: z.literal("game-give-up"), ...person }),
  z.strictObject({ action: z.literal("game-agree"), ...person }),
  z.strictObject({ action: z.literal("game-points"), ...person, points: id, worth: points }),
  z.strictObject({
    action: z.literal("game-ended"),
    ...endedFields,
    spaces: people(MAX_GAME_PLAYERS),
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

/** Tables are one for each declaration and set of players. */
function tableKey(table: { readonly game: string; readonly scores: readonly GameScore[] }): string {
  return JSON.stringify([table.game, ...table.scores.map(({ personaId }) => personaId).sort()]);
}

/** The running table a game between exactly these players adds to, if they have one. */
export function gameTable(
  games: GamesState | undefined,
  game: string,
  players: readonly string[],
): GameTable | undefined {
  const key = tableKey({ game, scores: players.map((personaId) => ({ personaId, score: 0 })) });
  return games?.tables.find((table) => !table.complete && tableKey(table) === key);
}

const NO_GAMES: GamesState = Object.freeze({ started: [], open: [], ended: [], tables: [] });

function player(personaId: string): GamePlayer {
  return { personaId, status: "playing", agrees: false, score: 0, awarded: [] };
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
    const before = games.started.find(({ game }) => game === fact.game)?.count ?? 0;
    return {
      ...games,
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
          players: fact.players.map(player),
          invited: [],
        },
      ],
    };
  }
  const open = games.open.find(({ gameId }) => gameId === fact.gameId);
  if (!open) return refuse("gameId", "no such open game");
  if (fact.action === "game-ended") {
    const { action: _action, spaces: _spaces, stops, ...ended } = fact;
    const table = fact.table && { ...fact.table, game: fact.game };
    return {
      ...games,
      open: games.open.filter((one) => one !== open),
      ended: [...games.ended, { ...ended, at: time }].slice(-GAME_ENDINGS_KEPT),
      tables: table
        ? [...games.tables.filter((one) => tableKey(one) !== tableKey(table)), table].slice(
            -GAME_TABLES_KEPT,
          )
        : games.tables,
      ...(stops && { over: fact.gameId }),
    };
  }
  const changed = (next: Partial<OpenGame>): GamesState => ({
    ...games,
    open: games.open.map((one) => (one === open ? { ...open, ...next } : one)),
  });
  if (fact.action === "game-join") {
    if (open.players.some(({ personaId }) => personaId === fact.personaId))
      refuse("personaId", "already in the game");
    return changed({
      players: [...open.players, player(fact.personaId)],
      invited: open.invited.filter((personaId) => personaId !== fact.personaId),
      ...(fact.begins && { since: time }),
    });
  }
  const playing = open.players.find(
    ({ personaId, status }) => personaId === fact.personaId && status === "playing",
  );
  if (!playing) return refuse("personaId", "not playing the game");
  const became = (next: Partial<GamePlayer>) =>
    changed({
      players: open.players.map((one) => (one === playing ? { ...playing, ...next } : one)),
    });
  switch (fact.action) {
    case "game-invite":
      return changed({ invited: [...new Set([...open.invited, fact.invited])] });
    case "game-give-up":
      return became({ status: "gave-up", agrees: false });
    case "game-agree":
      return became({ agrees: true });
    case "game-points":
      return became({
        score: playing.score + fact.worth,
        awarded: [...playing.awarded, fact.points],
      });
  }
}
