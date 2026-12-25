import type { CommandId, SimTimeMs } from "@clockgrove/contracts";
import type { WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import type { Refusal } from "../execute/refusal.js";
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
   * Whether the act being executed runs on a place, part of the live world, rather than on the whole
   * state. A check that would compare a whole declared list with the state then compares only what the
   * place holds; the whole comparison runs when a world is born or restarted (`checkWholeWorld`).
   */
  place: boolean;
  /**
   * Whether the state checks are running over a world with no behaviour policy (`checkWholeWorld` with
   * a `PolicyFreePack`). Such a world runs no acts, so nothing will integrate its actors' needs later:
   * they must already be integrated through its clock. An act's checks keep lazy integration.
   */
  actless: boolean;
} = {
  policy: undefined,
  processVerdicts: undefined,
  surfaceStates: undefined,
  place: false,
  actless: false,
};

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

export function withActivePolicy<T>(policy: WorldBehaviorPolicy | undefined, run: () => T): T {
  const previous = executing.policy;
  executing.policy = policy;
  try {
    return run();
  } finally {
    executing.policy = previous;
  }
}
