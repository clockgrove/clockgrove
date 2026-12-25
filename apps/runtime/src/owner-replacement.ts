import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type {
  OwnerMeasurement,
  OwnerPlacementRow,
  OwnerReplacementPlan,
  PlacedOwnerKind,
} from "@clockgrove/persistence";

import { databaseDistance } from "./database-distance.js";
import type { SeatMeasurement } from "./owner-seat.js";
import { ownerObjectName, runtimeRouteName } from "./routing.js";
import type { RuntimeScope } from "./types.js";

/** What every owner that talks to the database can be asked, by an operator (issue 2072). */
export interface ReplaceableOwner {
  /** Where this object runs and its median round trip. It stores nothing. */
  measureOwner(scope: RuntimeScope, context: TrustedExecutionContext): Promise<SeatMeasurement>;
  /**
   * Gives the route to the new object in `next`, or answers that it is in the middle of something.
   * `from` is the seat that was measured: an owner in another one answers `busy`, since the move was
   * planned for an object that has been replaced since.
   */
  handOver(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    from: string | null,
    next: string,
    measurement: OwnerMeasurement,
  ): Promise<"replaced" | "busy">;
}

export interface OwnerReplacementPorts {
  /** What `owner_placements` holds of the route, in the request's timeline. */
  recorded(route: string): Promise<Pick<OwnerPlacementRow, "kind" | "seat"> | undefined>;
  /** The route's owner, whichever object that is now. */
  owner(kind: PlacedOwnerKind, route: string): Partial<ReplaceableOwner>;
  /** The object of exactly this name, created if it is new, as `OWNER_CREATION` says. */
  object(kind: PlacedOwnerKind, name: string): Partial<ReplaceableOwner>;
}

/**
 * Decision: four new objects are tried at once. Cloudflare may put each somewhere else, and one near
 * the database is enough; if none is near, the nearest of the four still wins over a farther owner.
 */
export const OWNER_CANDIDATES = 4;

/**
 * Plans the replacement of the owner whose route name is `route`: measures it and a few new objects,
 * and answers with the move to the nearest, or why the owner stays. An owner that is near its
 * database stays, however near another may be: a move is a pause for the people there.
 */
export async function planOwnerReplacement(
  ports: OwnerReplacementPorts,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  route: string,
): Promise<OwnerReplacementPlan> {
  const kind = await replaceableKind(ports, scope, route);
  if (kind === undefined) return "not-found";
  const owner = ports.owner(kind, route);
  if (owner.measureOwner === undefined || owner.handOver === undefined)
    throw new Error("owner replacement unavailable");
  const current = await owner.measureOwner(scope, context);
  if (databaseDistance(current.roundTripMs) === "near") return "already-near";
  const tried = await Promise.allSettled(
    Array.from({ length: OWNER_CANDIDATES }, async () => {
      const seat = crypto.randomUUID();
      const candidate = ports.object(kind, ownerObjectName(route, seat));
      if (candidate.measureOwner === undefined) throw new Error("owner replacement unavailable");
      return { seat, measurement: await candidate.measureOwner(scope, context) };
    }),
  );
  const measured = tried.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const failed = tried.find((result) => result.status === "rejected");
  if (measured.length === 0 && failed !== undefined) throw failed.reason;
  const nearest = measured.reduce((best, next) =>
    next.measurement.roundTripMs < best.measurement.roundTripMs ? next : best,
  );
  if (nearest.measurement.roundTripMs >= current.roundTripMs) return "none-nearer";
  const { colo, roundTripMs } = nearest.measurement;
  return {
    move: async () => {
      try {
        return await ports.owner(kind, route).handOver!(
          scope,
          context,
          current.seat,
          nearest.seat,
          { colo, roundTripMs },
        );
      } catch (error) {
        // The answer was lost, and perhaps not the move: PostgreSQL knows.
        const seat = (await ports.recorded(route).catch(() => undefined))?.seat;
        if (seat === nearest.seat) return "replaced";
        throw error;
      }
    },
  };
}

/**
 * The request's own world and space by their names, so that an owner that never measured itself can
 * be replaced too; an actor or a private game of the timeline by its record. Another space's owner is not found: it is
 * replaced by a request in that space, whose operator its own grants decide.
 */
async function replaceableKind(
  ports: OwnerReplacementPorts,
  scope: RuntimeScope,
  route: string,
): Promise<PlacedOwnerKind | undefined> {
  if (route === (await runtimeRouteName("world", scope))) return "world";
  if (route === (await runtimeRouteName("space", scope))) return "space";
  const kind = (await ports.recorded(route))?.kind;
  return kind === "actor-agent" || kind === "private-game" ? kind : undefined;
}
