import type { UtilityDecisionResolution } from "@clockgrove/kernel";

export class UtilityPrepared extends Error {
  constructor(
    readonly resolve: () => Promise<readonly UtilityDecisionResolution[]>,
    /** The answers were held before the step: nothing is spent, so a later try may take it over. */
    readonly held: boolean,
  ) {
    super("Utility choices prepared");
  }
}

/**
 * Environment boundaries (or an unusable probe) lie between the stored time and `runAt`: only an
 * advance emits them, so they run as their own trusted step first. Nothing is written.
 */
export class WorldTimeWorkPendingError extends Error {
  constructor(readonly runAt: bigint) {
    super(`work is pending before ${runAt}`);
    this.name = "WorldTimeWorkPendingError";
  }
}

/**
 * A place could not record what another's message means for it. Nothing is written, not even a receipt,
 * so the message is delivered again and nobody on the way is lost.
 */
export class PlaceMessageRefusedError extends Error {
  override readonly name = "PlaceMessageRefusedError";
}

/**
 * The act asks of the world's other places, which this step was not told of: it runs alone instead,
 * where they are read. Nothing is written.
 */
export class PlacesUnreadError extends Error {
  override readonly name = "PlacesUnreadError";
}

/**
 * While a player waits, this step went past `at`, where something roused them, or got only as far as
 * `at`. Nothing is written: the world steps to `at` instead.
 */
export class WorldRousedEarlierError extends Error {
  constructor(readonly at: bigint) {
    super(`a step of a wait stops at ${at}`);
    this.name = "WorldRousedEarlierError";
  }
}

/** The behavior source names a different pack than the one the world has installed. Nothing is written. */
export class WorldBehaviorMismatchError extends Error {
  constructor(
    readonly installed: string | undefined,
    readonly supplied: string,
  ) {
    super(`world behavior ${supplied} is not the installed pack ${installed ?? "(none)"}`);
    this.name = "WorldBehaviorMismatchError";
  }
}

/**
 * A client command named an ID in the trusted namespace. Only trusted code mints those IDs (due-work
 * advances, continuation chunks), so a client can never take over their receipts or event IDs.
 * Nothing is written.
 */
export class TrustedCommandIdRefusedError extends Error {
  constructor(readonly commandId: string) {
    super(`command ID ${commandId} is reserved for trusted commands`);
    this.name = "TrustedCommandIdRefusedError";
  }
}

/**
 * The partition has an open continuation and this command is not its next chunk (or a chunk found no
 * open continuation). The chain runs to completion first, as in the simulator. Nothing is written;
 * the command is retryable once the continuation completes.
 */
export class WorldContinuationPendingError extends Error {
  constructor(
    readonly commandId: string,
    readonly openCommandId: string | undefined,
  ) {
    super(
      openCommandId === undefined
        ? `continuation chunk ${commandId} has no open continuation`
        : `partition has an open continuation; its next chunk is ${openCommandId}`,
    );
    this.name = "WorldContinuationPendingError";
  }
}

/**
 * A control of the clock or the rules, or a thing's going, stepped without the world's games in a
 * world whose pack may declare some. The caller reads the pack and runs the command again. Nothing is
 * written.
 */
export class GamesUnreadError extends Error {
  constructor() {
    super("the world's games are not read");
    this.name = "GamesUnreadError";
  }
}

/**
 * A step ended a game whose carried table the world's state no longer keeps. The journal reads the
 * table by `key` from its own events and steps again with it (`LockedPartitionState.gameTables`).
 * Nothing is written.
 */
export class GameTableForgottenError extends Error {
  constructor(readonly key: string) {
    super(`the carried table ${key} is not in the state`);
    this.name = "GameTableForgottenError";
  }
}
