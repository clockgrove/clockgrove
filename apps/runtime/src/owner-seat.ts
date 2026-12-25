import {
  type RuntimeAuthorizationContext,
  type RuntimeLogger,
  type RuntimeMetrics,
  recordMetric,
  runtimeLogRecord,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type OwnerMeasurement,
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
import { runtimeFailureClass } from "./world-commands.js";

type Connect = <T>(work: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;
type OwnedScope = PlacedOwner["scope"];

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
/** Decision: an hour after a failed measurement, so that an outage isn't met with more statements. */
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
  readonly keepAlive: (work: Promise<unknown>) => void;
  /** Whether this owner measures itself: a deployed one does, and a test's that says so. */
  readonly measures: () => boolean;
  /** The data center this object runs in, and its median round trip to PostgreSQL. */
  readonly colo: () => Promise<string>;
  readonly roundTrip: () => Promise<number>;
  /** Passes what this object still holds on to the owner in `seat`; it may run again. */
  readonly passOn: (scope: OwnedScope, seat: string) => Promise<void>;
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
    if (move.state === "asked") {
      const seat = await this.current(move.scope);
      if (seat === this.seat) {
        // The transaction never committed.
        this.#move = null;
        await this.host.storage.delete(MOVE_KEY);
        return;
      }
      move = { ...move, seat: seat ?? move.seat, state: "given" };
      await this.remember(move);
    }
    // A failure is logged and tried again; the route's new owner answers either way.
    if (move.state === "given" && this.#passing === undefined)
      await this.passOn(move).catch(() => undefined);
    throw await this.moved(move);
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

  /** The seat may have been given on since: PostgreSQL is asked, and this storage if it can't say. */
  private async moved(move: OwnerMove): Promise<OwnerMovedError> {
    const seat = await this.current(move.scope).catch(() => null);
    return new OwnerMovedError(this.route ?? "", seat ?? move.seat);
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
   * Gives the seat to `next` in the transaction `give` runs, then passes this object's work on.
   * From here on every other call waits until the seat's owner is known, and then goes to it.
   * `free` is asked once those calls wait: with it false nothing is given.
   */
  async give(
    scope: OwnedScope,
    next: string,
    give: (
      placements: PostgreSqlOwnerPlacements,
      owner: RuntimeAuthorizationContext,
    ) => Promise<void>,
    free: () => boolean = () => true,
  ): Promise<"replaced" | "busy"> {
    await this.held();
    const known = Promise.withResolvers<void>();
    this.#asking = known.promise;
    try {
      if (!free()) return "busy";
      const move = { scope: identity(scope), seat: next } as const;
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

  /** Where this object runs, and its median round trip to PostgreSQL. Stores nothing. */
  async measure(): Promise<OwnerMeasurement> {
    const [colo, roundTripMs] = await Promise.all([
      this.host.colo().catch(() => null),
      this.host.roundTrip(),
    ]);
    return { colo, roundTripMs };
  }

  /** Measures this owner once a day, beside whatever it is doing: never waited for, never thrown. */
  watch(scope: RuntimeScope | OwnedScope, subjectId: string | null): void {
    if (clockNow() < this.#measureAt || !this.host.measures()) return;
    this.#measureAt = clockNow() + MEASURE_EVERY_MS;
    this.host.keepAlive(
      this.record(identity(scope), subjectId).catch((error: unknown) => {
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
      }),
    );
  }

  private async record(scope: OwnedScope, subjectId: string | null): Promise<void> {
    const last = await this.host.storage.get<number>(MEASURED_KEY);
    if (last !== undefined && clockNow() - last < MEASURE_EVERY_MS) {
      this.#measureAt = last + MEASURE_EVERY_MS;
      return;
    }
    const measurement = await this.measure();
    try {
      await this.placements((placements) =>
        placements.measured(ownerAuthorization(scope), this.owner(scope, subjectId), measurement),
      );
    } catch (error) {
      if (error instanceof OwnerSeatTakenError) await this.lost(scope, error);
      throw error;
    }
    await this.host.storage.put(MEASURED_KEY, clockNow());
    recordMetric(this.host.metrics(), {
      name: "owner_db_round_trip_ms",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      label: this.host.kind,
      value: measurement.roundTripMs,
    });
    if (databaseDistance(measurement.roundTripMs) === "near") runsBesideDatabase();
    else
      this.log("warn", "owner_far_from_database", scope, {
        colo: measurement.colo ?? undefined,
        roundTripMs: measurement.roundTripMs,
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
