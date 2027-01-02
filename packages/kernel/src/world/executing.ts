import type { CommandId, SimTimeMs } from "@clockgrove/contracts";
import type { Elsewhere, WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import type { Refusal } from "../execute/refusal.js";
import type { RowAccessReport } from "../live-world/rows.js";
import type { WorldSemanticEvent } from "./input.js";

export interface ValidatedProcessVerdict {
  readonly scope: string;
  readonly revision: bigint;
  readonly at: SimTimeMs;
  readonly payload: string;
  readonly refusal: Refusal | undefined;
  /** What the command did, when it was not refused. */
  readonly done: Pick<WorldSemanticEvent, "type" | "payload"> | undefined;
}

/** The report of an act refused before it read any row. */
export const NOTHING_READ: RowAccessReport = Object.freeze({
  reads: Object.freeze([]),
  writes: Object.freeze([]),
});

/** A space an act came to, and what of it the act's place did not hold. */
export interface NeededRoom {
  readonly spaceId: string;
  /** Whether the place held the space, and so lacked only what a decision's trace lists. */
  readonly held: boolean;
  /** Whether someone decides there, which reads what a decision's trace lists too. */
  readonly deciding: boolean;
}

/** The part of the live world an act runs on. */
export interface ActivePlace {
  /** The spaces the place holds all of. */
  readonly rooms: ReadonlySet<string>;
  /** Whether it holds what a decision's trace lists. */
  readonly sought: boolean;
  readonly elsewhere: Elsewhere;
  /** What the act turned out to need, which it is run again with. */
  needed?: NeededRoom;
}

/** What the checks and handlers of the call being executed read of it. */
export const executing: {
  /**
   * Invariant subjects carry no pack, so the policy of the call being executed is held here for the
   * synchronous duration of that call only (set and restored by `withActivePolicy`).
   */
  policy: WorldBehaviorPolicy | undefined;
  processVerdicts: Map<CommandId, ValidatedProcessVerdict> | undefined;
  /**
   * The working state before each surface-checked event the call being executed emitted, by its
   * revision, so `surface.journaled` need not replay the command's events again (each replayed
   * event validates the whole state twice). Like the process verdicts it lives for one
   * `executeWorldKernel` call only; standalone verification has none and replays every event.
   */
  surfaceStates: Map<bigint, WorldState> | undefined;
  /**
   * The place the act being executed runs on, part of the live world, or `undefined` on the whole
   * state. On a place, a check that would compare a whole declared list with the state compares only what the
   * place holds; the whole comparison runs when a world is born or restarted (`checkWholeWorld`).
   */
  place: ActivePlace | undefined;
  /**
   * Whether the state checks are running over a world with no behaviour policy (`checkWholeWorld` with
   * a `PolicyFreePack`). Such a world runs no acts, so nothing will integrate its actors' needs later:
   * they must already be integrated through its clock. An act's checks keep lazy integration.
   */
  actless: boolean;
  /**
   * Whether the act is in a world of many places that two players have been in, which the place it runs
   * on may not know from its own visitors (`withSharedWorld`).
   */
  sharedWorld: boolean;
} = {
  policy: undefined,
  processVerdicts: undefined,
  surfaceStates: undefined,
  place: undefined,
  actless: false,
  sharedWorld: false,
};

/**
 * Says the act is about to read everything in a space, such as which shelter stands at a point. On
 * a place that does not hold the space, the act stops here and runs again on one that does. With
 * `deciding`, the place must also hold what a decision's trace lists.
 */
export function needRoom(spaceId: string, deciding = false): void {
  const { place } = executing;
  if (place === undefined) return;
  const held = place.rooms.has(spaceId);
  if (held && (!deciding || place.sought)) return;
  place.needed ??= { spaceId, held, deciding };
  throw new RangeError("the place does not hold a room the act reads");
}

/** How many things the world holds, those outside the act's place too. */
export const thingsInWorld = (state: WorldState): number =>
  state.entities.length + (executing.place?.elsewhere.things ?? 0);

export function withProcessVerdicts<T>(
  verdicts: Map<CommandId, ValidatedProcessVerdict> | undefined,
  run: () => T,
): T {
  const previous = executing.processVerdicts;
  executing.processVerdicts = verdicts;
  try {
    return run();
  } finally {
    executing.processVerdicts = previous;
  }
}

/** Runs an act of one place, told whether two players have been in its world at all. */
// package-export
export function withSharedWorld<T>(shared: boolean, run: () => T): T {
  const previous = executing.sharedWorld;
  executing.sharedWorld = shared;
  try {
    return run();
  } finally {
    executing.sharedWorld = previous;
  }
}

export function withActivePolicy<T>(policy: WorldBehaviorPolicy | undefined, run: () => T): T {
  const previous = executing.policy;
  executing.policy = policy;
  try {
    return run();
  } finally {
    executing.policy = previous;
  }
}
