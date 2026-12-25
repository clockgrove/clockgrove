import {
  KeptState,
  type LivePartition,
  type LockedPartitionState,
  type PlaceSeeds,
  type RuntimeAuthorizationScope,
  type TimelineClockPolicy,
} from "@clockgrove/application";
import { PlaceVisitors } from "./postgres-place-visitors.js";
import type { HydratedWorldOwner } from "./postgres-world-owner.js";

type Holdings = NonNullable<LockedPartitionState["holdings"]>;
type Brought = NonNullable<LockedPartitionState["brought"]>;

/** What a visitor's look reads of a place its owner keeps in memory, at one partition head. */
export interface PlaceGlance {
  readonly headSequence: bigint;
  readonly revision: bigint;
  readonly packContentHash: string | undefined;
  /** The things the look's seeds reach, as a state of their own. */
  readonly state: LockedPartitionState["document"]["state"];
  /** Who holds those things, and what the visitor holds. */
  readonly possessions: Holdings["possessions"];
  readonly brought: Brought;
  /** The clock policy the place runs by, its own pace with it. */
  readonly clockPolicy: TimelineClockPolicy | undefined;
}

/** A place an owner keeps in memory, for the looks between its acts (issue 1964). */
export interface GlancedPlace {
  /** `undefined` when the memory does not hold the place now. Reads no row of PostgreSQL. */
  glance(
    scope: RuntimeAuthorizationScope,
    personaId: string,
    seeds: PlaceSeeds,
  ): PlaceGlance | undefined;
  /**
   * Waits until every act the glance shows is committed: only then may anyone be shown it. `false`
   * when their write failed.
   */
  committed(glance: PlaceGlance): Promise<boolean>;
}

export function glanceAt(
  live: Pick<LivePartition, "glance">,
  visitors: PlaceVisitors,
  at: Pick<PlaceGlance, "headSequence" | "revision" | "packContentHash" | "clockPolicy">,
  personaId: string,
  seeds: PlaceSeeds,
): PlaceGlance | undefined {
  const state = live.glance(seeds);
  return (
    state && {
      headSequence: at.headSequence,
      revision: at.revision,
      packContentHash: at.packContentHash,
      clockPolicy: at.clockPolicy,
      state,
      possessions: visitors.held(
        state.entities.map(({ objectId }) => objectId),
        personaId,
      ),
      brought: visitors.brought,
    }
  );
}

/**
 * The place a look read whole from PostgreSQL, kept for the looks after it: for an owner no act has
 * loaded yet, or whose memory an act that ran alone threw away. Once anything commits, its head is no
 * longer PostgreSQL's, and the look that finds so reads the place again.
 */
export class LookedPlace implements GlancedPlace {
  readonly #key: string;
  readonly #visitors: PlaceVisitors;
  readonly #state: KeptState;

  constructor(
    scope: RuntimeAuthorizationScope,
    private readonly read: Pick<
      HydratedWorldOwner,
      "coveredHeadSequence" | "revision" | "packContentHash" | "document" | "clockPolicy"
    >,
    possessions: Holdings["possessions"],
    brought: Brought,
  ) {
    this.#key = keyOf(scope);
    this.#state = new KeptState(read.document.state);
    this.#visitors = new PlaceVisitors(possessions, brought);
  }

  glance(
    scope: RuntimeAuthorizationScope,
    personaId: string,
    seeds: PlaceSeeds,
  ): PlaceGlance | undefined {
    if (keyOf(scope) !== this.#key) return undefined;
    const { coveredHeadSequence, revision, packContentHash, clockPolicy } = this.read;
    const at = { headSequence: coveredHeadSequence, revision, packContentHash, clockPolicy };
    return glanceAt(this.#state, this.#visitors, at, personaId, seeds);
  }

  committed(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

const keyOf = ({ tenantId, worldId, timelineId, spaceId }: RuntimeAuthorizationScope) =>
  JSON.stringify([tenantId, worldId, timelineId, spaceId]);
