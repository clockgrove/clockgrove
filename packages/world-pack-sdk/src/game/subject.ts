import type { VisitorPolicy } from "../visitor-policy.js";

/**
 * What a pack declares about its private game. Each file in `subjects/` adds its own field here,
 * and nothing else does.
 */
// biome-ignore lint/suspicious/noEmptyInterface: each subject's file adds its field
export interface PrivateGameRules {}

export type SubjectName = keyof PrivateGameRules;

/** `ordinary`, or the subject that is a whole game by itself: a cave or an expedition. */
export type GameKind = "ordinary" | SubjectName;

/** A game being read: what its rules may name, and the other subjects it declares. */
export interface GameReading {
  /** Where the game sits in the pack, for a refusal about another subject. */
  readonly path: string;
  readonly kind: GameKind;
  readonly spaces: ReadonlySet<string>;
  readonly entities: ReadonlySet<string>;
  readonly sounds: ReadonlySet<string>;
  readonly visitor: Pick<VisitorPolicy, "spaces" | "entities" | "entrySpaceId">;
  /** Whether the author wrote this subject, read yet or not. */
  declares(name: SubjectName): boolean;
  /** Another subject, read now if it has not been; undefined when the author left it out. */
  read<K extends SubjectName>(name: K): PrivateGameRules[K];
}

/** One subject an author can declare for a private game. */
export interface GameSubject<K extends SubjectName> {
  readonly parse: (
    value: unknown,
    path: string,
    game: GameReading,
  ) => NonNullable<PrivateGameRules[K]>;
  /** The kinds of game that may declare it; an ordinary one when left out. */
  readonly kinds?: readonly GameKind[];
  /** It is a whole game by itself: declaring it makes the game of this kind. */
  readonly whole?: true;
  /**
   * When it is read, lowest first: an author with several faults hears the first one found.
   * `before-fields` comes before the game's field names are checked. Left out, it is read after
   * every subject that has one, by name.
   */
  readonly order?: number | "before-fields";
  /** A rule about other subjects, checked at a place of its own in the same order. */
  readonly settle?: {
    readonly order: number;
    readonly check: (
      parsed: NonNullable<PrivateGameRules[K]>,
      path: string,
      game: GameReading,
    ) => void;
  };
}
