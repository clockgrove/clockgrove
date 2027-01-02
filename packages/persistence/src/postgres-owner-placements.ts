import {
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
} from "@clockgrove/application";
import {
  installAuthorization,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";

export type PlacedOwnerKind = "world" | "space" | "actor-agent" | "private-game";

/** One owner of a world: its route, and the seat (which object) that asks. */
export interface PlacedOwner {
  readonly scope: Pick<RuntimeAuthorizationScope, "tenantId" | "worldId" | "timelineId">;
  readonly kind: PlacedOwnerKind;
  readonly route: string;
  /** The space, the actor or the private game's definition; a world's own owner has none. */
  readonly subjectId: string | null;
  /** Null: the route's first owner, which the route name itself names. */
  readonly seat: string | null;
}

/** Where an object runs and the median round trip of one statement to PostgreSQL from there. */
export interface OwnerMeasurement {
  /** The data center, or null where there is none (a local run). */
  readonly colo: string | null;
  readonly roundTripMs: number;
}

/** The object a route is given to, and the operator who asked for it. */
export interface OwnerMoveTo {
  readonly next: string;
  readonly measurement: OwnerMeasurement;
  readonly operator: RuntimeAuthorizationContext;
  /** The space the operator asked in, which its audit row names. */
  readonly spaceId: string;
}

export interface OwnerPlacementRow {
  readonly route: string;
  readonly kind: PlacedOwnerKind;
  readonly subjectId: string | null;
  readonly seat: string | null;
  readonly colo: string | null;
  readonly roundTripMs: number | null;
  /** Epoch milliseconds. */
  readonly measuredAt: number | null;
  readonly movedAt: number | null;
}

/** The caller isn't this route's owner: another object has its seat. */
export class OwnerSeatTakenError extends Error {
  constructor(
    readonly route: string,
    readonly seat: string | null,
  ) {
    super("another object is this route's owner");
    this.name = "OwnerSeatTakenError";
  }
}

/** Decision: a page an operator reads at once. The farthest owners come first. */
export const OWNER_PLACEMENT_PAGE = 50;

/** The seat of `route`, inside the caller's transaction. */
export async function readOwnerSeat(
  client: PostgreSqlClient,
  tenantId: string,
  route: string,
): Promise<string | null> {
  const { rows } = await client.query(
    `SELECT seat::text AS seat FROM clockgrove.owner_placements
      WHERE tenant_id = $1 AND route_name = $2`,
    [tenantId, route],
  );
  return rows[0] === undefined ? null : (record(rows[0], "owner seat").seat as string | null);
}

/**
 * Where a world's owners run (`clockgrove.owner_placements`): written as the world's own system
 * principal, read by any member of the tenant.
 */
export class PostgreSqlOwnerPlacements {
  constructor(private readonly client: PostgreSqlClient) {}

  /** The route's seat. */
  seat(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    route: string,
  ): Promise<string | null> {
    return withClientTransaction(this.client, { authorization, begin: "BEGIN READ ONLY" }, () =>
      readOwnerSeat(this.client, tenantId, route),
    );
  }

  /**
   * Shares today's measurement within a tenant and data center. A displaced owner is refused
   * with `OwnerSeatTakenError`, by which it learns that it was replaced. An object stays in
   * its data center, so one that couldn't be asked for leaves the one already known.
   */
  measured(
    authorization: RuntimeAuthorizationContext,
    owner: PlacedOwner,
    colo: string | null,
    measure: (client: PostgreSqlClient) => Promise<number>,
  ): Promise<number> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const known = await this.client.query(
        `SELECT round_trip_ms, measured_at::text AS measured_at
           FROM clockgrove.owner_placements
          WHERE tenant_id = $1 AND colo = $2
            AND measured_at >= date_trunc('day', statement_timestamp(), 'UTC')
          ORDER BY measured_at DESC LIMIT 1`,
        [owner.scope.tenantId, colo],
      );
      const sample = known.rows.length ? record(known.rows[0], "owner distance") : undefined;
      const roundTripMs = sample ? Number(sample.round_trip_ms) : await measure(this.client);
      const { rows } = await this.client.query(
        `INSERT INTO clockgrove.owner_placements AS placed
             (tenant_id, world_id, timeline_id, route_name, kind, subject_id, colo, round_trip_ms,
              measured_at)
           SELECT $1, $2, $3, $4, $5, $6, $8, $9, coalesce($10::timestamptz, statement_timestamp())
            WHERE $7::uuid IS NULL
              OR EXISTS (SELECT 1 FROM clockgrove.owner_placements
                          WHERE tenant_id = $1 AND route_name = $4)
           ON CONFLICT (tenant_id, route_name) DO UPDATE
             SET colo = coalesce(excluded.colo, placed.colo), round_trip_ms = excluded.round_trip_ms,
                 measured_at = excluded.measured_at
             WHERE placed.seat IS NOT DISTINCT FROM $7::uuid
           RETURNING route_name`,
        [...this.identity(owner), owner.seat, colo, roundTripMs, sample?.measured_at ?? null],
      );
      if (rows.length === 0)
        throw new OwnerSeatTakenError(
          owner.route,
          await readOwnerSeat(this.client, owner.scope.tenantId, owner.route),
        );
      return roundTripMs;
    });
  }

  /**
   * Gives the seat of an owner that keeps no partition (every kind but a space's) to `to.next`. The
   * operator's audit row is written in the same transaction: a move that is made is always recorded.
   */
  replace(
    authorization: RuntimeAuthorizationContext,
    owner: PlacedOwner,
    to: OwnerMoveTo,
  ): Promise<void> {
    return withClientTransaction(this.client, { authorization }, async () => {
      if ((await readOwnerSeat(this.client, owner.scope.tenantId, owner.route)) === to.next) return;
      await this.give(owner, to);
      await this.audit(owner, to);
    });
  }

  /**
   * Gives a place's seat to `to.next` and raises its owner generation in one transaction, under the
   * partition's lock: from its commit on, the old owner's writes are refused by their generation and
   * its claims by the seat, so the two can never both write. Only the owner that holds `generation`
   * can do it. Asked again after a lost answer, it finds the seat given and changes nothing. The
   * operator's audit row is written in the same transaction, as in `replace`.
   */
  handOver(
    authorization: RuntimeAuthorizationContext,
    owner: PlacedOwner & { readonly scope: RuntimeAuthorizationScope },
    held: Readonly<{ ownerId: string; generation: bigint }>,
    to: OwnerMoveTo,
  ): Promise<void> {
    const { tenantId, worldId, timelineId, spaceId } = owner.scope;
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `SELECT partition_id, clock_owner_generation::text AS generation, clock_owner_id
           FROM clockgrove.partition_states
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4
          FOR UPDATE`,
        [tenantId, worldId, timelineId, spaceId],
      );
      if (rows.length !== 1) throw new JournalRouteNotFoundError(spaceId);
      if ((await readOwnerSeat(this.client, tenantId, owner.route)) === to.next) return;
      const row = record(rows[0], "owner generation");
      const generation = BigInt(text(row, "generation"));
      if (generation !== held.generation || row.clock_owner_id !== held.ownerId)
        throw new JournalRevisionConflictError("owner-generation", held.generation, generation);
      await this.give(owner, to);
      await this.client.query(
        `UPDATE clockgrove.partition_states
            SET clock_owner_generation = $4, clock_owner_id = NULL
          WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
        [tenantId, timelineId, text(row, "partition_id"), (generation + 1n).toString()],
      );
      await this.audit(owner, to);
    });
  }

  /** The last statement of a move: from here on the transaction has the operator's authority. */
  private async audit(
    { scope, route }: PlacedOwner,
    { operator, spaceId }: OwnerMoveTo,
  ): Promise<void> {
    await installAuthorization(this.client, operator);
    await this.client.query(
      `SELECT clockgrove.record_runtime_operator_action($1, $2, $3, 'replace-owner', $4, 'allow',
                                                        'replaced')`,
      [scope.worldId, scope.timelineId, spaceId, route],
    );
  }

  private async give(owner: PlacedOwner, { next, measurement }: OwnerMoveTo): Promise<void> {
    const { rows } = await this.client.query(
      `INSERT INTO clockgrove.owner_placements AS placed
         (tenant_id, world_id, timeline_id, route_name, kind, subject_id, seat, colo, round_trip_ms,
          measured_at, moved_at)
       SELECT $1, $2, $3, $4, $5, $6, $8::uuid, $9, $10, statement_timestamp(), statement_timestamp()
        WHERE $7::uuid IS NULL
           OR EXISTS (SELECT 1 FROM clockgrove.owner_placements
                       WHERE tenant_id = $1 AND route_name = $4)
       ON CONFLICT (tenant_id, route_name) DO UPDATE
         SET seat = excluded.seat, colo = excluded.colo, round_trip_ms = excluded.round_trip_ms,
             measured_at = excluded.measured_at, moved_at = excluded.moved_at
         WHERE placed.seat IS NOT DISTINCT FROM $7::uuid
       RETURNING route_name`,
      [...this.identity(owner), owner.seat, next, measurement.colo, measurement.roundTripMs],
    );
    if (rows.length === 0)
      throw new OwnerSeatTakenError(
        owner.route,
        await readOwnerSeat(this.client, owner.scope.tenantId, owner.route),
      );
  }

  private identity({ scope, route, kind, subjectId }: PlacedOwner): readonly unknown[] {
    return [scope.tenantId, scope.worldId, scope.timelineId, route, kind, subjectId];
  }

  /** The timeline's measured or moved owners, farthest first, at most `OWNER_PLACEMENT_PAGE`. */
  async list(
    authorization: RuntimeAuthorizationContext,
    scope: PlacedOwner["scope"],
  ): Promise<readonly OwnerPlacementRow[]> {
    return this.read(
      authorization,
      `tenant_id = $1 AND world_id = $2 AND timeline_id = $3
        ORDER BY round_trip_ms DESC NULLS LAST, route_name LIMIT ${OWNER_PLACEMENT_PAGE}`,
      [scope.tenantId, scope.worldId, scope.timelineId],
    );
  }

  /** One owner of the timeline by its route name; undefined when it was never measured or moved. */
  async find(
    authorization: RuntimeAuthorizationContext,
    scope: PlacedOwner["scope"],
    route: string,
  ): Promise<OwnerPlacementRow | undefined> {
    const rows = await this.read(
      authorization,
      "tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND route_name = $4",
      [scope.tenantId, scope.worldId, scope.timelineId, route],
    );
    return rows[0];
  }

  private async read(
    authorization: RuntimeAuthorizationContext,
    where: string,
    values: readonly unknown[],
  ): Promise<readonly OwnerPlacementRow[]> {
    const epochMs = (column: string) =>
      `(extract(epoch FROM ${column}) * 1000)::float8 AS ${column}`;
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT route_name, kind, subject_id, seat::text AS seat, colo, round_trip_ms,
                  ${epochMs("measured_at")}, ${epochMs("moved_at")}
             FROM clockgrove.owner_placements WHERE ${where}`,
          values,
        ),
    );
    return rows.map((value) => {
      const row = record(value, "owner placement");
      const ms = (key: string) => (row[key] === null ? null : Math.floor(Number(row[key])));
      return {
        route: text(row, "route_name"),
        kind: text(row, "kind") as PlacedOwnerKind,
        subjectId: row.subject_id as string | null,
        seat: row.seat as string | null,
        colo: row.colo as string | null,
        roundTripMs: row.round_trip_ms === null ? null : Number(row.round_trip_ms),
        measuredAt: ms("measured_at"),
        movedAt: ms("moved_at"),
      };
    });
  }
}
