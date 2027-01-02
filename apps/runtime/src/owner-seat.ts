import {
  type RuntimeAuthorizationContext,
  type RuntimeLogger,
  type RuntimeMetrics,
  recordMetric,
  runtimeLogRecord,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type OwnerMeasurement,
  type OwnerMoveTo,
  OwnerSeatTakenError,
  type PlacedOwner,
  type PlacedOwnerKind,
  type PostgreSqlClient,
  PostgreSqlOwnerPlacements,
} from "@clockgrove/persistence";

import { now as clockNow } from "./clock.js";
import { databaseDistance } from "./database-distance.js";
import { runsBesideDatabase } from "./owner-creation.js";
import { OwnerMovedError } from "./owner-object.js";
import { ownerObjectRoute } from "./routing.js";
import type { RuntimeScope } from "./types.js";
import { runtimeFailureClass, worldAuthorization } from "./world-commands.js";

type Connect = <T>(work: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;
type OwnedScope = PlacedOwner["scope"];

/** A measurement and the seat it was taken in: a move is planned for exactly that object. */
export interface SeatMeasurement extends OwnerMeasurement {
  readonly seat: string | null;
}

/** A seat given away, in this object's own storage. */
interface OwnerMove {
  readonly scope: OwnedScope;
  readonly seat: string;
  /**
   * `asked`: the transaction that gives it may or may not have committed; `given`: it has, and this
   * object's work isn't passed on yet; `done`: nothing is left here.
   */
  readonly state: "asked" | "given" | "done";
}
const MOVE_KEY = "owner-move";
const MEASURED_KEY = "owner-measured-at";

/**
 * Decision: once a day. An object never changes its data center while it lives, so this only has to
 * notice one that Cloudflare has moved, or a database that has.
 */
const MEASURE_EVERY_MS = 24 * 60 * 60 * 1000;
/** Decision: an hour after a failed or incomplete measurement, so that an outage isn't met with more statements. */
const MEASURE_AGAIN_MS = 60 * 60 * 1000;

export interface OwnerSeatHost {
  readonly kind: PlacedOwnerKind;
  readonly name: string | undefined;
  readonly storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<unknown>;
  };
  readonly connect: Connect;
  readonly metrics: () => RuntimeMetrics;
  readonly logger: () => RuntimeLogger;
  /** Runs work beside a turn and after it, on no connection of the turn's. */
  readonly beside: (work: () => Promise<unknown>) => void;
  /** Whether this owner measures itself: a deployed one does, and a test's that says so. */
  readonly measures: () => boolean;
  /** The data center this object runs in, and its median round trip to PostgreSQL. */
  readonly colo: () => Promise<string>;
  readonly roundTrip: (client?: PostgreSqlClient) => Promise<number>;
  /** Passes what this object still holds on to the owner in `seat`; it may run again. */
  readonly passOn: (scope: OwnedScope, seat: string) => Promise<void>;
}

/** Deployed owners measure how far they are from the database; a local one has no distance. */
export function measuresOwners(env: {
  readonly PROVIDER_ENVIRONMENT?: string | undefined;
}): boolean {
  const { PROVIDER_ENVIRONMENT: environment } = env;
  return environment !== undefined && environment !== "" && environment !== "local";
}

/** Where an owner's seat goes, and the operator who asked, for the move's audit row. */
export function moveTo(
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  next: string,
  measurement: OwnerMeasurement,
): OwnerMoveTo {
  return { next, measurement, operator: worldAuthorization(context), spaceId: scope.spaceId };
}

/** The world's own system principal, which alone writes where its owners run. */
function ownerAuthorization(scope: OwnedScope): RuntimeAuthorizationContext {
  return {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: [] },
  };
}

/**
 * One owner object's hold on its route (issue 2072): whether it still is the route's owner, how it
 * gives that up, and how far it is from the database. PostgreSQL's `owner_placements` decides who the
 * owner is; this storage only remembers what this object was told.
 */
export class OwnerSeat {
  readonly route: string | undefined;
  readonly seat: string | null;
  #move: OwnerMove | null | undefined;
  /** While this object asks PostgreSQL to give its seat away, nobody can say whose it is. */
  #asking: Promise<void> | undefined;
  #passing: Promise<void> | undefined;
  #measureAt = 0;
  /** Work that began while this object was the owner and must end here (`enter`). */
  #working = 0;
  #idle: (() => void) | undefined;

  constructor(private readonly host: OwnerSeatHost) {
    const named = host.name === undefined ? undefined : ownerObjectRoute(host.name);
    this.route = named?.route;
    this.seat = named?.seat ?? null;
  }

  private placements<T>(work: (placements: PostgreSqlOwnerPlacements) => Promise<T>): Promise<T> {
    return this.host.connect((client) => work(new PostgreSqlOwnerPlacements(client)));
  }

  private async remember(move: OwnerMove): Promise<void> {
    this.#move = move;
    await this.host.storage.put(MOVE_KEY, move);
  }

  /**
   * Returns while this object is its route's owner, and refuses with `OwnerMovedError` once it isn't,
   * before anything is read or decided. A storage read per incarnation; an owner that never moved
   * asks PostgreSQL nothing.
   */
  async held(): Promise<void> {
    await this.#asking;
    if (this.#move === undefined) {
      const stored = await this.host.storage.get<OwnerMove>(MOVE_KEY);
      if (this.#move === undefined) this.#move = stored ?? null;
    }
    let move = this.#move as OwnerMove | null;
    if (move === null) return;
    const { state } = move;
    // The seat may have been given on since: PostgreSQL is asked, and this storage if it can't say.
    const known = await this.current(move.scope).then(
      (seat) => ({ seat }),
      (error: unknown) => {
        if (state === "asked") throw error;
      },
    );
    // Either the transaction never committed, or the database was recreated since, and knows nothing
    // of the move.
    if (known?.seat === this.seat) {
      this.#move = null;
      await this.host.storage.delete(MOVE_KEY);
      return;
    }
    const seat = known?.seat ?? move.seat;
    if (state === "asked") {
      move = { ...move, seat, state: "given" };
      await this.remember(move);
    }
    // A failure is logged and tried again; the route's new owner answers either way.
    if (move.state === "given" && this.#passing === undefined)
      await this.passOn(move).catch(() => undefined);
    throw new OwnerMovedError(this.route ?? "", seat);
  }

  /**
   * Begins work that only the route's owner may do and that must end where it began, such as a turn:
   * `held`, and from here until the answer is called the seat isn't given away. No hand-over can
   * begin between the two, so none misses work that is still on its way to the database.
   */
  async enter(): Promise<() => void> {
    await this.settled();
    this.#working += 1;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.#working -= 1;
      if (this.#working === 0) this.#idle?.();
    };
  }

  /** `held`, asked again when a hand-over began while the answer was on its way. */
  private async settled(): Promise<void> {
    do await this.held();
    while (this.#asking !== undefined || this.#move !== null);
  }

  /** Whether the work begun here ends within `ms`. */
  private async idle(ms: number): Promise<boolean> {
    if (this.#working === 0) return true;
    if (ms === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.#idle = resolve;
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer);
    this.#idle = undefined;
    return this.#working === 0;
  }

  /** Whether this object has given its seat away and has nothing left to pass on. */
  get retired(): boolean {
    return this.#move?.state === "done";
  }

  private current(scope: OwnedScope): Promise<string | null> {
    return this.placements((placements) =>
      placements.seat(ownerAuthorization(scope), scope.tenantId, this.route ?? ""),
    );
  }

  /**
   * PostgreSQL refused this object as its route's owner: it was replaced and did not know, or could
   * not finish. Its work is passed on, and the call answered with where to go.
   */
  async lost(scope: OwnedScope, error: OwnerSeatTakenError): Promise<never> {
    // A seat is never given back, so an object refused in favour of the first owner is a stranger.
    if (error.seat === null) throw error;
    if (this.#move == null || this.#move.state === "asked")
      await this.remember({ scope: identity(scope), seat: error.seat, state: "given" });
    await this.held();
    throw error;
  }

  /**
   * Gives the seat to `to.next` in the transaction `give` runs, then passes this object's work on.
   * From here on every other call waits until the seat's owner is known, and then goes to it.
   * Work begun by `enter` may end within `drainMs`; if it doesn't, or `ready`, asked last, says no,
   * nothing is given.
   */
  async give(
    scope: OwnedScope,
    to: OwnerMoveTo,
    give: (
      placements: PostgreSqlOwnerPlacements,
      owner: RuntimeAuthorizationContext,
    ) => Promise<void>,
    {
      drainMs = 0,
      ready = () => true,
    }: { readonly drainMs?: number; readonly ready?: () => boolean | Promise<boolean> } = {},
  ): Promise<"replaced" | "busy"> {
    await this.settled();
    const known = Promise.withResolvers<void>();
    this.#asking = known.promise;
    try {
      if (!(await this.idle(drainMs)) || !(await ready())) return "busy";
      const move = { scope: identity(scope), seat: to.next } as const;
      await this.remember({ ...move, state: "asked" });
      await this.placements((placements) => give(placements, ownerAuthorization(scope)));
      await this.remember({ ...move, state: "given" });
    } finally {
      this.#asking = undefined;
      known.resolve();
    }
    // The seat is given: a failure to pass the work on is logged, and tried again by the object itself.
    await this.passOn(this.#move as OwnerMove).catch(() => undefined);
    return "replaced";
  }

  private passOn(move: OwnerMove): Promise<void> {
    this.#passing ??= (async () => {
      try {
        // A retry may come long after: the owner it passes its work to is whoever has the seat now.
        const seat = (await this.current(move.scope).catch(() => null)) ?? move.seat;
        await this.host.passOn(move.scope, seat);
        await this.remember({ ...move, state: "done" });
      } catch (error) {
        this.log(
          "error",
          "owner_hand_over_failed",
          move.scope,
          {
            failureClass: runtimeFailureClass(error) ?? "internal",
          },
          error,
        );
        throw error;
      } finally {
        this.#passing = undefined;
      }
    })();
    return this.#passing;
  }

  /** Ask twice for the data center. Without an answer it is null. */
  async measureColo(): Promise<string | null> {
    return this.host
      .colo()
      .catch(() => this.host.colo())
      .catch(() => null);
  }

  /** Where this object runs, and its median round trip to PostgreSQL. Stores nothing. */
  async measure(): Promise<SeatMeasurement> {
    const [colo, roundTripMs] = await Promise.all([this.measureColo(), this.host.roundTrip()]);
    return { seat: this.seat, colo, roundTripMs };
  }

  /**
   * Measures this owner once a day, beside whatever it is doing, on a connection of its own: never
   * waited for, never thrown.
   */
  watch(scope: RuntimeScope | OwnedScope, subjectId: string | null, after?: Promise<void>): void {
    if (clockNow() < this.#measureAt || !this.host.measures()) return;
    this.#measureAt = clockNow() + MEASURE_EVERY_MS;
    this.host.beside(async () => {
      try {
        await after;
        await this.record(identity(scope), subjectId);
      } catch (error) {
        if (OwnerMovedError.read(error)) return;
        this.#measureAt = clockNow() + MEASURE_AGAIN_MS;
        this.log(
          "warn",
          "owner_measurement_failed",
          scope,
          {
            failureClass: runtimeFailureClass(error) ?? "internal",
          },
          error,
        );
      }
    });
  }

  private async record(scope: OwnedScope, subjectId: string | null): Promise<void> {
    const last = await this.host.storage.get<number>(MEASURED_KEY);
    if (last !== undefined && clockNow() - last < MEASURE_EVERY_MS) {
      this.#measureAt = last + MEASURE_EVERY_MS;
      return;
    }
    const colo = await this.measureColo();
    let roundTripMs: number;
    try {
      roundTripMs = await this.placements((placements) =>
        placements.measured(
          ownerAuthorization(scope),
          this.owner(scope, subjectId),
          colo,
          this.host.roundTrip,
        ),
      );
    } catch (error) {
      if (error instanceof OwnerSeatTakenError) await this.lost(scope, error);
      throw error;
    }
    recordMetric(this.host.metrics(), {
      name: "owner_db_round_trip_ms",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      label: this.host.kind,
      value: roundTripMs,
    });
    const near = databaseDistance(roundTripMs) === "near";
    if (near) runsBesideDatabase();
    // The distance is recorded, but a report without the data center isn't one: measured again soon.
    if (colo === null) throw new Error("the owner's data center is unknown");
    await this.host.storage.put(MEASURED_KEY, clockNow());
    if (!near)
      this.log("warn", "owner_far_from_database", scope, {
        colo,
        roundTripMs,
      });
  }

  /** This object as `owner_placements` knows it. */
  owner<S extends OwnedScope>(scope: S, subjectId: string | null): PlacedOwner & { scope: S } {
    if (this.route === undefined) throw new Error("named runtime route required");
    return { scope, kind: this.host.kind, route: this.route, subjectId, seat: this.seat };
  }

  private log(
    level: "warn" | "error",
    event: "owner_far_from_database" | "owner_measurement_failed" | "owner_hand_over_failed",
    { tenantId, worldId, timelineId }: OwnedScope,
    fields: Parameters<typeof runtimeLogRecord>[2],
    error?: unknown,
  ): void {
    this.host.logger().log(
      runtimeLogRecord(
        level,
        event,
        {
          tenantId,
          worldId,
          timelineId,
          ownerKind: this.host.kind,
          ownerRoute: this.route,
          ...fields,
        },
        error,
      ),
    );
  }
}

function identity({ tenantId, worldId, timelineId }: OwnedScope): OwnedScope {
  return { tenantId, worldId, timelineId };
}
