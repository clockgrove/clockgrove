import { z } from "zod";
import type { AccountEvidence } from "./game-options/account.js";
import type { GameEnding } from "./game-options/lifecycle.js";
import type {
  GameDeclaration,
  GameFact,
  GamePlayer,
  GameSeat,
  GameStart,
  GamesState,
  KeptOfEnded,
  NamedUse,
  OpenGame,
} from "./games.js";

/** The limits below are decisions of issue 2173: they bound what one act judges and a state holds. */
// package-export
export const MAX_GAMES = 16;
// package-export
export const MAX_GAMES_AT_ONCE = 8;
// package-export
export const MAX_GAME_PLAYERS = 16;
// package-export
export const MAX_GAME_ENDINGS = 16;
// package-export
export const MAX_GAME_POINTS = 32;
/** A decision of issue 2185: as many as the points that may name them. */
// package-export
export const MAX_GAME_TESTS = MAX_GAME_POINTS;
/** The most conditions one game may nest and list in all its points and endings. */
// package-export
export const MAX_GAME_CONDITIONS = 128;
/** The most points one award, ending or carried score may be worth. */
// package-export
export const MAX_GAME_WORTH = 1_000_000;
/** How many people a game's players may have invited who have not joined yet. */
// package-export
export const MAX_GAME_INVITED = 32;
/**
 * The latest endings and carried tables a world's state keeps. Older ones stay in the journal, where a
 * table that is still running is found again by its key.
 */
// package-export
export const GAME_ENDINGS_KEPT = 32;
// package-export
export const GAME_TABLES_KEPT = 64;

/** A visitor's authenticated identity or an actor's game-only seat. A persona alone is not unique. */
// package-export
export interface GamePerson {
  readonly principalId: string;
  readonly worldMembershipId: string;
  readonly personaId: string;
}

/** A game identity only. It has no visitor body, credential or world grant. */
// package-export
export function gameCharacterSeat(actorId: string): GamePerson {
  return {
    principalId: "game-character",
    worldMembershipId: "game-character:" + actorId,
    personaId: actorId,
  };
}

// package-export
export const samePerson = (one: GamePerson, two: GamePerson): boolean =>
  one.personaId === two.personaId &&
  one.worldMembershipId === two.worldMembershipId &&
  one.principalId === two.principalId;

/** The three ids alone, of anything that names a person. */
// package-export
export const personOf = ({
  principalId,
  worldMembershipId,
  personaId,
}: GamePerson): GamePerson => ({
  principalId,
  worldMembershipId,
  personaId,
});

/** `ending` of a game that ended without one its pack lists. */
// package-export
export const GAVE_UP = "gave-up";
// package-export
export const AGREED = "agreed";
// package-export
export const ABANDONED = "abandoned";

type Rec = Record<string, unknown>;
// package-export
export interface GameReader {
  readonly endingOptions: readonly EndingOption[];
  readonly record: (value: unknown, path: string, needed: string[], optional?: string[]) => Rec;
  readonly text: (value: unknown, path: string, code: string) => string;
  /** Record a semantic conflict when the declaration is still safe to read. */
  readonly report?: (code: string, path: string, message: string) => void;
  readonly fail: (code: string, path: string, message: string) => never;
  /** Reads one part on its own: undefined once its fault is reported, so that the rest is still read. */
  readonly attempt: <T>(read: () => T) => T | undefined;
  readonly isRecord: (value: unknown) => value is Rec;
  readonly told: (value: unknown, path: string) => string;
  readonly whole: (value: unknown, path: string, least: number, most?: number) => number;
  readonly oneOf: <const T extends string>(
    value: unknown,
    path: string,
    allowed: readonly T[],
  ) => T;
  readonly each: <T>(
    value: unknown,
    path: string,
    most: number,
    parse: (item: unknown, path: string) => T,
  ) => T[];
  readonly distinct: (values: readonly string[], path: string) => void;
  readonly space: (value: unknown, path: string) => string;
  readonly thing: (value: unknown, path: string) => string;
  readonly spaces: ReadonlySet<string>;
  readonly uses?: ReadonlyMap<string, NamedUse>;
  readonly ways?: ReadonlySet<string>;
  readonly settings?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly sounds?: Pick<ReadonlySet<string>, "has">;
  readonly things: ReadonlySet<string>;
  /** The private pieces dealt to the players of a game, by the game's id. */
  readonly pieces: (game: string) => ReadonlySet<string>;
  readonly eventRefersToThings: (type: string) => boolean;
  /** Whether an event of the type names whoever or whatever had the role in it. */
  readonly eventNames: (type: string, role: "actor" | "target") => boolean;
}
// package-export
export interface GameInput extends GameReader {
  raw: Rec;
  at: string;
  name: string;
  players: GameDeclaration["players"];
}
// package-export
export type ReadingGame = Partial<GameDeclaration> &
  Pick<GameDeclaration, "players" | "name" | "start" | "atOnce">;

// biome-ignore lint/suspicious/noEmptyInterface: filled by options with visitor commons acts.
export interface GameOptionActs {}
// package-export
export type GameOptionAction = GameOptionActs[keyof GameOptionActs];
export interface OptionDecision {
  kind: GameOptionAction["kind"];
  fields: readonly string[];
  /** What the act must be, where its fields are more than texts. */
  schema?: z.ZodType;
  decide(
    game: GameDeclaration,
    open: OpenGame,
    member: GamePlayer,
    action: GameOptionAction,
    /** What the command owner read of the record for the act, never the client's word. */
    evidence?: AccountEvidence,
    perceived?: (point: string) => boolean,
  ): { ok: false; code: string; reason: string } | { ok: true; says?: string; fact: GameFact };
}

export interface OptionFact {
  schema: z.ZodObject<{ action: z.ZodLiteral<string> } & z.ZodRawShape>;
  /** The person it names may have left the game since. */
  whoever?: true;
  apply(ctx: GameChange): GamesState;
  /** Only these extra fields can appear on the acting visitor's own receipt. */
  receipt?(fact: GameFact): Readonly<Record<string, string | boolean | number>>;
}
export interface GameChange {
  games: GamesState;
  open: OpenGame;
  fact: GameFact;
  time: bigint;
  changed(next: Partial<OpenGame>): GamesState;
  became(next: Partial<GamePlayer>): GamesState;
  leave(): GamesState;
}
interface EndingOption {
  readonly key: keyof GameEnding;
  read(value: unknown, path: string, reader: GameReader): Partial<GameEnding>;
}
// package-export
export interface GameOption {
  readonly ending?: EndingOption;
  required?: readonly (keyof GameDeclaration)[];
  keys: readonly (keyof GameDeclaration)[];
  /** One reader per policy, so cross-game checks never share state across packs. */
  reader?(policy: GameReader): (input: GameInput, game: ReadingGame) => Partial<GameDeclaration>;
  finish?(input: GameInput, game: ReadingGame): Partial<GameDeclaration>;
  /** Optional fields carried by a start fact into the open game. */
  start?: Readonly<Record<string, z.ZodType>>;
  starting?(game: GameDeclaration): Partial<GameStart>;
  started?(fact: GameStart): Partial<OpenGame>;
  open?: Readonly<Record<string, z.ZodType>>;
  /** Optional fields the state keeps of a game that has ended, beside what its ending's fact says. */
  ended?: Readonly<Record<string, z.ZodType>>;
  keeps?(open: OpenGame): Partial<KeptOfEnded>;
  seat?: Readonly<Record<string, z.ZodType>>;
  player?: Readonly<Record<string, z.ZodType>>;
  /** What else changes in the open game when a player leaves it to the `remaining` ones. */
  leaving?(open: OpenGame, who: GamePerson, remaining: readonly GamePlayer[]): Partial<OpenGame>;
  join?(seat: GameSeat, time: bigint): Partial<GamePlayer>;
  facts?: readonly OptionFact[];
  acts?: readonly OptionDecision[];
  settle?(
    game: GameDeclaration,
    open: OpenGame,
    time: bigint,
    actor: GamePerson | undefined,
    record: (fact: GameFact) => void,
  ): void;
}
export const id = z.string().min(1);
export const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const distinct = <T extends z.ZodType>(
  entry: T,
  max: number,
  key: (value: z.infer<T>) => string,
) =>
  z
    .array(entry)
    .max(max)
    .refine((values) => new Set(values.map(key)).size === values.length, "must be distinct");
export const ids = (max: number) => distinct(id, max, String);
export const personFields = { principalId: id, worldMembershipId: id, personaId: id };
export const person = { ...personFields, gameId: id };
