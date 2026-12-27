import {
  KeptState,
  type LivePartition,
  type LockedPartitionState,
  type PlaceSeeds,
  type RuntimeAuthorizationScope,
  type TimelineClockPolicy,
  type VisitorLooker,
  type VisitorView,
  visitorView,
  type WorldVisitors,
} from "@clockgrove/application";
import type { HydratedWorldOwner } from "./postgres-world-owner.js";

type Brought = NonNullable<LockedPartitionState["brought"]>;

/** What a visitor's look reads of a place its owner keeps in memory, at one partition head. */
export interface PlaceGlance {
  readonly headSequence: bigint;
  readonly revision: bigint;
  readonly packContentHash: string | undefined;
  /** The things the look's seeds reach, as a state of their own. */
  readonly state: LockedPartitionState["document"]["state"];
  /** The visitor who looks, at that head. */
  readonly view: VisitorView;
  /** A vote may name a player outside the look's room. Only for resolving perceived ids. */
  readonly playerNames?: ReadonlyMap<string, string>;
  readonly brought: Brought;
  /** The clock policy the place runs by, its own pace with it. */
  readonly clockPolicy: TimelineClockPolicy | undefined;
}

/** The things a look reads, by where its visitor is and what burns when it is taken. */
export type LookSeeds = (visitors: WorldVisitors) => PlaceSeeds;

/** A place an owner keeps in memory, for the looks between its acts (issue 1964). */
export interface GlancedPlace {
  /** `undefined` when the memory does not hold the place now. Reads no row of PostgreSQL. */
  glance(
    scope: RuntimeAuthorizationScope,
    visitor: VisitorLooker,
    seeds: LookSeeds,
  ): PlaceGlance | undefined;
  /**
   * Waits until every act the glance shows is committed: only then may anyone be shown it. `false`
   * when their write failed.
   */
  committed(glance: PlaceGlance): Promise<boolean>;
}

export function glanceAt(
  live: Pick<LivePartition, "glance" | "visitors">,
  at: Pick<
    PlaceGlance,
    "headSequence" | "revision" | "packContentHash" | "clockPolicy" | "brought"
  >,
  visitor: VisitorLooker,
  seeds: LookSeeds,
): PlaceGlance | undefined {
  const { visitors } = live;
  const state = live.glance(seeds(visitors));
  return (
    state && {
      ...at,
      state,
      playerNames: new Map(
        visitors
          .all()
          .flatMap(({ personaId, playerName }) =>
            playerName ? [[personaId, playerName] as const] : [],
          ),
      ),
      view: visitorView(state, visitor, at.brought, visitors),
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
  readonly #state: KeptState;

  constructor(
    scope: RuntimeAuthorizationScope,
    private readonly read: Pick<
      HydratedWorldOwner,
      "coveredHeadSequence" | "revision" | "packContentHash" | "document" | "clockPolicy"
    >,
    private readonly brought: Brought,
  ) {
    this.#key = keyOf(scope);
    this.#state = new KeptState(read.document.state);
  }

  glance(
    scope: RuntimeAuthorizationScope,
    visitor: VisitorLooker,
    seeds: LookSeeds,
  ): PlaceGlance | undefined {
    if (keyOf(scope) !== this.#key) return undefined;
    const { coveredHeadSequence, revision, packContentHash, clockPolicy } = this.read;
    const { brought } = this;
    const at = {
      headSequence: coveredHeadSequence,
      revision,
      packContentHash,
      clockPolicy,
      brought,
    };
    return glanceAt(this.#state, at, visitor, seeds);
  }

  committed(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

const keyOf = ({ tenantId, worldId, timelineId, spaceId }: RuntimeAuthorizationScope) =>
  JSON.stringify([tenantId, worldId, timelineId, spaceId]);
