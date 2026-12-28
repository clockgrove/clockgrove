import type { RefereeScript } from "../local/referee-decisions.js";
import type { World } from "./guest-shared-world.js";

export interface Case {
  readonly words: string;
  /** What the stub picks: an act of the list, or the step's own strike. */
  readonly picks: Extract<RefereeScript[string], { readonly kind: string }>;
  /** The act with what it took from the words, when it took any. */
  readonly became?: object;
  /** Every event the act records, and what of each payload tells it from another act's. */
  readonly records: readonly { readonly type: string; readonly payload: object }[];
  /** What time the act passes, and no more: the world's own events stand among what it records. */
  readonly passesTime?: number;
  /** What the guest does by name first, so that the words can become the act. */
  readonly before?: (world: World, token: string) => Promise<void>;
  /** The words go on a thing, so no record of the attempt or its act may hold them. */
  readonly apart?: true;
  /** Repeat a destructive choice by name with its warning receipt. */
  readonly confirm?: { tool: string; fields: object };
}

/** One family's part of `guest-shared-words.journey.postgres.test.ts`: `guest-shared-words/<id>.ts`. */
export type FamilyWords =
  | {
      /**
       * Where its case is said: the lighthouse, alone or once someone else has joined (`company`), one
       * whose time moves with play (`paced`), one where residents tell of deeds (`witnesses`), Tallowmere's town or Wickerfold's farm.
       */
      readonly world: "lighthouse" | "company" | "paced" | "witnesses" | "town" | "farm";
      /** Its place in that world's one guest's day, lowest first; the same place goes by id. */
      readonly order: number;
      readonly says: Case;
      /** What the lighthouse must hold for it, by entity; two families may add to one thing or list. */
      readonly things?: Readonly<Record<string, object>>;
      /** What else the lighthouse's policy must say for it. */
      readonly policy?: object;
      readonly behavior?: object;
      readonly stacks?: Readonly<Record<string, readonly [string, number]>>;
      readonly facts?: readonly object[];
      /** Other words of its own the journey says, and what the stub picks for them. */
      readonly script?: RefereeScript;
    }
  /** Why a player's own words never reach the family's acts, so it offers none. */
  | { readonly unreached: string };

/** What the stub picks for some cases' words. */
export const picksOf = (cases: Readonly<Record<string, Case>>): RefereeScript =>
  Object.fromEntries(Object.values(cases).map(({ words, picks }) => [words, picks]));

/** An act of the list, and what it takes from the words. */
export const act = (
  kind: string,
  operands: object = {},
  answers?: Readonly<Record<string, string>>,
) => ({
  kind: "act" as const,
  act: { kind, ...operands },
  ...(answers && { answers }),
});
/** The digits of an amount, lowest first, as the questions about the act's `field`th blank ask. */
export const digits = (field: number, amount: number, places: number) =>
  Object.fromEntries(
    Array.from({ length: places }, (_, place) => [
      `a${field}_${place}`,
      String(Math.floor(amount / 10 ** place) % 10),
    ]),
  );
/** The first question's answer is told apart, as the gateway asks it apart. */
export const blanks = (answers: Readonly<Record<string, string>>) => {
  const [[_name, first], ...rest] = Object.entries(answers) as [
    [string, string],
    ...[string, string][],
  ];
  return { first, ...Object.fromEntries(rest) };
};
/** The photo the lighthouse's guest passed at the media desk. */
export const PHOTO = "0b1f3c52-6a4e-4f0e-9d0a-5f4c1f6f2a11";
