// package-export: *

import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { sha256Hex } from "./sha256.js";

/** What an ending is for one player. */
export type GameResult = "win" | "loss" | "neither";

/** How a test of skill went, as the player's own client says. No other result can be claimed. */
export const TRY_RESULTS = ["good", "fair", "poor"] as const;
export type TryResult = (typeof TRY_RESULTS)[number];

/** A visitor's own act a test of skill can cover, and one they did, in the same words. */
export type TestedAct =
  | { readonly kind: "moved"; readonly spaceId: string }
  | { readonly kind: "pickup" | "drop"; readonly objectId: string }
  | { readonly kind: "put"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "use"; readonly use: string; readonly targetId: string }
  | { readonly kind: "sensed"; readonly sense: string };

/** What a claimed result may cause: whether the act happens, and the words the player is told. */
export interface TryOutcome {
  readonly happens: boolean;
  readonly words: string;
}

/** A test of skill: the act it covers, what the player does, and the range of what a claim causes. */
export type GameTest = Readonly<Record<TryResult, TryOutcome>> & {
  readonly id: string;
  readonly act: TestedAct;
  readonly does: string;
};

/** Something true or false of the world, or of the world and one player of the game. */
export type GameCondition =
  | { readonly is: "account-held" }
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
  /** They hold this declared piece ([private holdings](../docs/private-holdings.md)). */
  | { readonly is: "player-holds-piece"; readonly piece: string }
  | { readonly is: "score"; readonly atLeast: number }
  | { readonly is: "elapsed"; readonly ms: number }
  /** Of the act just done alone: the player's client claimed this result of the test for it. */
  | { readonly is: "tried"; readonly test: string; readonly result: TryResult }
  | { readonly is: "all" | "any"; readonly of: readonly GameCondition[] }
  | { readonly is: "not"; readonly of: GameCondition };

/** How an ending is named and told, and what it is for the players it names and for the others. */
export interface GameOutcome {
  readonly name: string;
  readonly says: string;
  readonly result: GameResult;
  readonly others: GameResult;
  /** The world stops with the game, where a world may stop: never in a town. */
  readonly world?: "stops";
}

export interface GameEnding extends GameOutcome {
  /** Optional player writing for later worlds born from the same pack. */
  readonly carryover?: {
    readonly kind: "writing";
    /** Visitor space where the writing appears. */
    readonly space: string;
    /** Unicode code points per writing. */
    readonly maxLength: number;
    /** Most recent writings from this ending to show at birth. */
    readonly keep: number;
  };
  readonly id: string;
  /** What brings it about, in words for its players. */
  readonly how: string;
  readonly when: GameCondition;
  /** Whether one player the condition holds for is enough, or it must hold for every player. */
  readonly who: "any" | "all";
  /** Points for the players it names. */
  readonly points?: number;
}

/** A group of players with a common holding in one game. */
export interface GameSide {
  readonly id: string;
  readonly name: string;
  /** One for an individual player, more for a group. */
  readonly capacity: number;
  readonly holds: {
    readonly things?: readonly string[];
    readonly places?: readonly string[];
    readonly people?: readonly string[];
  };
  /** The rule when the last member leaves. */
  readonly onAbandon:
    | { readonly kind: "hold" | "invite" }
    | { readonly kind: "dissolve"; readonly property: "release" };
}

/** One ordered question per game. Bound both the confirmation and its notebook lookups. */
export const MAX_ACCOUNT_CLAIMS = 8;
export interface AccountClaim {
  readonly ask: string;
  readonly event: string;
  readonly answer: "person" | "thing" | "place";
  readonly role?: "actor" | "target";
}

export interface AccountAnswer {
  readonly answer: string;
  readonly citation: string;
}

/** Prepared by the command owner from the visitor's notebook and the record in play. */
export interface AccountEvidence {
  readonly head: bigint;
  readonly claims: readonly AccountClaim[];
  readonly learned: readonly string[];
  readonly record: readonly {
    readonly answer: string | null;
    readonly causes: readonly string[];
  }[];
}

interface AccountProposal {
  readonly proposal: string;
  /** Citations to cover together, or null if the account as a whole misses the record. */
  readonly required: readonly string[] | null;
}
interface Confirmation extends GamePerson {
  readonly learned: readonly string[];
}

export interface GameDeclaration {
  readonly question?: readonly AccountClaim[];
  readonly sides?: readonly GameSide[];
  readonly abandonAfterMs?: number;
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
  /** What its players' clients may settle; only in a game that players start and invite others to. */
  readonly tests?: readonly GameTest[];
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
/** A decision of issue 2185: as many as the points that may name them. */
export const MAX_GAME_TESTS = MAX_GAME_POINTS;
/** The most conditions one game may nest and list in all its points and endings. */
export const MAX_GAME_CONDITIONS = 128;
/** The most points one award, ending or carried score may be worth. */
export const MAX_GAME_WORTH = 1_000_000;
/** How many people a game's players may have invited who have not joined yet. */
export const MAX_GAME_INVITED = 32;
/**
 * The latest endings and carried tables a world's state keeps. Older ones stay in the journal, where a
 * table that is still running is found again by its key.
 */
export const GAME_ENDINGS_KEPT = 32;
export const GAME_TABLES_KEPT = 64;

/** One person as the world authenticated them: a persona alone may be several people's. */
export interface GamePerson {
  readonly principalId: string;
  readonly worldMembershipId: string;
  readonly personaId: string;
}

export const samePerson = (one: GamePerson, two: GamePerson): boolean =>
  one.personaId === two.personaId &&
  one.worldMembershipId === two.worldMembershipId &&
  one.principalId === two.principalId;

/** The three ids alone, of anything that names a person. */
export const personOf = ({
  principalId,
  worldMembershipId,
  personaId,
}: GamePerson): GamePerson => ({
  principalId,
  worldMembershipId,
  personaId,
});

const personKey = ({ principalId, worldMembershipId, personaId }: GamePerson): string =>
  JSON.stringify([personaId, worldMembershipId, principalId]);

export interface GameSeat extends GamePerson {
  readonly sideId?: string;
}

export interface PlayingSide extends GameSide {
  readonly departure?: {
    readonly personaId: string;
    readonly effect: "remaining" | "invite" | "hold" | "dissolve";
  };
}

/** A held place or entity has one side title until dissolution or the game's end. */
export function sideHolding(games: GamesState | undefined, kind: "place" | "entity", id: string) {
  if (!games) return undefined;
  for (const game of games.open) {
    const side = game.sides?.find(
      ({ holds, departure }) =>
        departure?.effect !== "dissolve" &&
        (kind === "place"
          ? holds.places?.includes(id)
          : holds.things?.includes(id) || holds.people?.includes(id)),
    );
    if (side) return { kind: "side", gameId: game.gameId, sideId: side.id } as const;
  }
  return undefined;
}

/** A command names a particular user of a persona. Physical holders alone can only name the persona. */
export function onGameSide(
  games: GamesState | undefined,
  title: NonNullable<ReturnType<typeof sideHolding>>,
  personaId: string,
  actor?: Partial<GamePerson>,
) {
  return (
    games?.open
      .find((game) => game.gameId === title.gameId)
      ?.players.some(
        (player) =>
          player.status === "playing" &&
          player.sideId === title.sideId &&
          player.personaId === personaId &&
          (actor?.personaId !== personaId ||
            (player.principalId === actor.principalId &&
              player.worldMembershipId === actor.worldMembershipId)),
      ) === true
  );
}

export interface GamePlayer extends GameSeat {
  readonly activeAt?: bigint;
  readonly status: "playing" | "gave-up";
  /** They agree to stop. */
  readonly agrees: boolean;
  readonly score: number;
  /** The points they already have in this game. */
  readonly awarded: readonly string[];
}

/** A departure can leave everyone in agreement, but takes that player's evidence away. */
export function accountVerdict(
  players: readonly GamePlayer[],
  confirmations: readonly Confirmation[],
  required: readonly string[] | null,
): boolean | undefined {
  const active = players
    .filter((player) => player.status === "playing")
    .map((player) => confirmations.find((one) => samePerson(one, player)));
  if (!active.length || active.some((one) => !one)) return undefined;
  return required?.every((id) => active.some((one) => one?.learned.includes(id))) ?? false;
}

export interface OpenGame {
  readonly accountHeld?: boolean;
  readonly pending?: (AccountProposal & { readonly confirmations: readonly Confirmation[] }) | null;
  readonly sides?: readonly PlayingSide[];
  readonly gameId: string;
  readonly game: string;
  /** When its play began; absent while it still waits for its fewest players. */
  readonly since?: bigint;
  /** When its time began, for a game that starts with the world, whoever has come since. */
  readonly from?: bigint;
  readonly players: readonly GamePlayer[];
  readonly invited: readonly GameSeat[];
}

export interface GameScore extends GamePerson {
  readonly score: number;
}

/** The score several games between the same players have come to. */
export interface GameTable {
  /** The game and the players it is between (`gameTableKey`). */
  readonly key: string;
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
  readonly players: readonly (GameScore & {
    readonly sideId?: string;
    readonly result: GameResult;
  })[];
  readonly table?: GameTable;
}

export interface GamesState {
  /** How many games of each declaration have started. */
  readonly started: readonly { readonly game: string; readonly count: number }[];
  readonly open: readonly OpenGame[];
  /** Latest last. */
  readonly ended: readonly (EndedGame & { readonly at: bigint })[];
  /** Latest last. */
  readonly tables: readonly GameTable[];
  /** A table still running was dropped from `tables`: one that is not there may be in the journal. */
  readonly forgotten?: true;
  /** The game whose ending stopped this world. */
  readonly over?: string;
}

/** `ending` of a game that ended without one its pack lists. */
export const GAVE_UP = "gave-up";
export const AGREED = "agreed";
export const ABANDONED = "abandoned";

export type GameFact =
  | (Confirmation &
      AccountProposal & {
        readonly action: "game-account";
        readonly gameId: string;
        readonly held?: boolean;
      })
  | {
      readonly action: "game-start";
      readonly gameId: string;
      readonly game: string;
      /** Nobody yet, when it starts with the world. */
      readonly sides?: readonly GameSide[];
      readonly players: readonly GameSeat[];
      /** Whether that is enough of them for play to begin. */
      readonly begins: boolean;
      /** The world time a game that starts with the world runs from. */
      readonly from?: string;
    }
  | (GamePerson & {
      readonly action: "game-invite";
      readonly gameId: string;
      /** Everyone here who uses the persona invited; each of them may join. */
      readonly invited: readonly GameSeat[];
    })
  | (GamePerson & {
      readonly action: "game-join";
      readonly sideId?: string;
      readonly gameId: string;
      readonly begins: boolean;
    })
  | (GamePerson & {
      readonly action: "game-give-up" | "game-agree" | "game-active" | "game-inactive";
      readonly gameId: string;
    })
  /** A claim by this player's client: it says how their try went, and the pack what that causes. */
  | (GamePerson & {
      readonly action: "game-try";
      readonly gameId: string;
      readonly test: string;
      readonly result: TryResult;
      /** Whether the act took place, as the pack has it for this result. */
      readonly happens: boolean;
      readonly source: "client";
    })
  | (GamePerson & {
      readonly action: "game-points";
      readonly gameId: string;
      readonly points: string;
      readonly worth: number;
    })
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
const ids = (max: number) => distinct(id, max, String);
const personFields = { principalId: id, worldMembershipId: id, personaId: id };
// Decision: bound ids as for notebook subjects, leaving room for an event suffix.
const accountId = id.max(512);
export const accountAction = z.strictObject({
  kind: z.literal("game-account"),
  gameId: accountId,
  answers: z
    .array(z.strictObject({ answer: accountId, citation: accountId }))
    .min(1)
    .max(MAX_ACCOUNT_CLAIMS),
});
const learned = ids(MAX_ACCOUNT_CLAIMS);
const seatFields = { ...personFields, sideId: id.optional() };
const sideFields = {
  id,
  name: id,
  capacity: count.min(1).max(MAX_GAME_PLAYERS),
  holds: z.strictObject({
    things: ids(Number.MAX_SAFE_INTEGER).optional(),
    people: ids(Number.MAX_SAFE_INTEGER).optional(),
    places: ids(Number.MAX_SAFE_INTEGER).optional(),
  }),
  onAbandon: z.union([
    z.strictObject({ kind: z.enum(["hold", "invite"]) }),
    z.strictObject({ kind: z.literal("dissolve"), property: z.literal("release") }),
  ]),
};
const sides = z.strictObject(sideFields);
const playingSides = sides.extend({
  departure: z
    .strictObject({ personaId: id, effect: z.enum(["remaining", "invite", "hold", "dissolve"]) })
    .optional(),
});
type SeatAssignment = { readonly sideId?: string | undefined };
function validSeats(game: {
  sides?:
    | readonly Pick<z.infer<typeof playingSides>, "id" | "capacity" | "departure">[]
    | undefined;
  players: readonly SeatAssignment[];
  invited?: readonly SeatAssignment[];
}) {
  const { sides, players, invited = [] } = game;
  const seats = [...players, ...invited];
  if (!sides) return seats.every((seat) => seat.sideId === undefined);
  return (
    sides.length > 0 &&
    seats.every((seat) =>
      sides.some(
        (side) =>
          side.id === seat.sideId &&
          side.departure?.effect !== "hold" &&
          side.departure?.effect !== "dissolve",
      ),
    ) &&
    sides.every(
      (side) => players.filter((player) => player.sideId === side.id).length <= side.capacity,
    )
  );
}
const people = (max: number) => distinct(z.strictObject(seatFields), max, personKey);
const tableSchema = z.strictObject({
  key: id,
  games: count.min(1),
  scores: distinct(z.strictObject({ ...personFields, score: points }), MAX_GAME_PLAYERS, personKey),
  complete: z.boolean(),
});
const endedFields = {
  gameId: id,
  game: id,
  ending: id,
  name: id,
  says: id,
  players: distinct(
    z.strictObject({ ...seatFields, score: points, result: results }),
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
        accountHeld: z.boolean().optional(),
        pending: z
          .strictObject({
            proposal: id,
            required: learned.nullable(),
            confirmations: distinct(
              z.strictObject({ ...personFields, learned }),
              MAX_GAME_PLAYERS,
              personKey,
            ),
          })
          .nullish(),
        since: z.bigint().min(0n).optional(),
        from: z.bigint().min(0n).optional(),
        players: distinct(
          z.strictObject({
            ...seatFields,
            activeAt: z.bigint().min(0n).optional(),
            status: z.enum(["playing", "gave-up"]),
            agrees: z.boolean(),
            score: points,
            awarded: ids(MAX_GAME_POINTS),
          }),
          MAX_GAME_PLAYERS,
          personKey,
        ),
        sides: distinct(playingSides, MAX_GAME_PLAYERS, (side) => side.id).optional(),
        invited: people(MAX_GAME_INVITED),
      })
      .refine(validSeats, "invalid game seats"),
    // One more of a game may start before the abandoned one it replaces is ended.
    MAX_GAMES * (MAX_GAMES_AT_ONCE + 1),
    ({ gameId }) => gameId,
  ),
  ended: distinct(
    z.strictObject({ ...endedFields, at: z.bigint().min(0n) }),
    GAME_ENDINGS_KEPT,
    ({ gameId }) => gameId,
  ),
  tables: distinct(tableSchema, GAME_TABLES_KEPT, ({ key }) => key),
  forgotten: z.literal(true).optional(),
  over: id.optional(),
});

const person = { ...personFields, gameId: id };
const factSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("game-start"),
    gameId: id,
    game: id,
    sides: distinct(sides, MAX_GAME_PLAYERS, (side) => side.id).optional(),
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
    ...person,
    sideId: id.optional(),
    begins: z.boolean(),
  }),
  z.strictObject({ action: z.literal("game-active"), ...person }),
  z.strictObject({ action: z.literal("game-inactive"), ...person }),
  z.strictObject({ action: z.literal("game-give-up"), ...person }),
  z.strictObject({
    action: z.literal("game-account"),
    ...person,
    proposal: id,
    required: learned.nullable(),
    learned,
    held: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("game-agree"), ...person }),
  z.strictObject({
    action: z.literal("game-try"),
    ...person,
    test: id,
    result: z.enum(TRY_RESULTS),
    happens: z.boolean(),
    source: z.literal("client"),
  }),
  z.strictObject({ action: z.literal("game-points"), ...person, points: id, worth: points }),
  z.strictObject({
    action: z.literal("game-ended"),
    ...endedFields,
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

function player(person: GameSeat, time: bigint): GamePlayer {
  return {
    ...personOf(person),
    ...(person.sideId && { sideId: person.sideId, activeAt: time }),
    status: "playing",
    agrees: false,
    score: 0,
    awarded: [],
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
          ...(fact.from !== undefined && { from: BigInt(fact.from) }),
          ...(fact.sides && { sides: fact.sides }),
          players: fact.players.map((seat) => player(seat, time)),
          invited: [],
        },
      ],
    };
  }
  const open = games.open.find(({ gameId }) => gameId === fact.gameId);
  if (!open) return refuse("gameId", "no such open game");
  if (fact.action === "game-ended") {
    const { action: _action, spaces: _spaces, stops, ...ended } = fact;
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
      ended: [...games.ended, { ...ended, at: time }].slice(-GAME_ENDINGS_KEPT),
      tables: tables.filter((table) => table !== dropped),
      ...(dropped && !dropped.complete && { forgotten: true as const }),
      ...(stops && { over: fact.gameId }),
    };
  }
  const changed = (next: Partial<OpenGame>): GamesState => ({
    ...games,
    open: games.open.map((one) => (one === open ? { ...open, ...next } : one)),
  });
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
    return changed({
      players: [...open.players, player(fact, time)],
      invited: open.invited.filter(
        (one) =>
          !samePerson(one, fact) &&
          !(side && count + 1 === side.capacity && one.sideId === side.id),
      ),
      ...(fact.begins && { since: time }),
    });
  }
  const playing = open.players.find((one) => samePerson(one, fact) && one.status === "playing");
  if (!playing) return refuse("personaId", "not playing the game");
  const became = (next: Partial<GamePlayer>) =>
    changed({
      players: open.players.map((one) => (one === playing ? { ...playing, ...next } : one)),
    });
  switch (fact.action) {
    case "game-invite":
      return changed({
        invited: [
          ...open.invited.filter((one) => !fact.invited.some((also) => samePerson(one, also))),
          ...fact.invited,
        ],
      });
    case "game-account": {
      if (fact.held !== undefined) return changed({ pending: null, accountHeld: fact.held });
      const previous = open.pending?.proposal === fact.proposal ? open.pending.confirmations : [];
      return changed({
        pending: {
          proposal: fact.proposal,
          required: fact.required,
          confirmations: [
            ...previous.filter((one) => !samePerson(one, fact)),
            { ...personOf(fact), learned: fact.learned },
          ],
        },
      });
    }
    case "game-active":
      return became({ activeAt: time });
    case "game-inactive":
    case "game-give-up": {
      const remainingPlayers = open.players.filter((one) => one !== playing);
      const departureAccount = () => {
        if (!open.pending) return {};
        const confirmations = open.pending.confirmations.filter((one) => !samePerson(one, fact));
        const held = accountVerdict(remainingPlayers, confirmations, open.pending.required);
        return held === undefined
          ? { pending: { ...open.pending, confirmations } }
          : { pending: null, accountHeld: held };
      };
      if (open.sides) {
        const players = remainingPlayers;
        const remaining = players.some((one) => one.sideId === playing.sideId);
        const side = open.sides.find((one) => one.id === playing.sideId);
        if (!side) return refuse("sideId", "no such side");
        const effect = remaining ? ("remaining" as const) : side.onAbandon.kind;
        const departure = { personaId: playing.personaId, effect };
        const sides = open.sides.map((one) => (one === side ? { ...side, departure } : one));
        return changed({
          players,
          ...departureAccount(),
          sides,
          invited:
            effect === "hold" || effect === "dissolve"
              ? open.invited.filter((one) => one.sideId !== side.id)
              : open.invited,
        });
      }
      // Nothing is given up before play begins: whoever leaves makes room, unless nobody else is left.
      if (open.since === undefined && open.players.length > 1)
        return changed({ players: open.players.filter((one) => one !== playing) });
      return changed({
        ...departureAccount(),
        players: open.players.map((one) =>
          one === playing ? { ...playing, status: "gave-up", agrees: false } : one,
        ),
      });
    }
    case "game-agree":
      return became({ agrees: true });
    case "game-try":
      // A claim is kept by the journal alone: what it caused are the events beside it.
      return games;
    case "game-points":
      return became({
        score: playing.score + fact.worth,
        awarded: [...playing.awarded, fact.points],
      });
  }
}
