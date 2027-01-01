import {
  type RuntimeAuthorizationScope,
  type VisitorLooker,
  visitorView,
} from "@clockgrove/application";
import {
  type GlancedPlace,
  type HydratedWorldOwner,
  LookedPlace,
  type LookSeeds,
  type PlaceGlance,
} from "@clockgrove/persistence";
import { lookMemory, placeLoaded } from "./play-metrics.js";
import { installedVisitors } from "./visitors.js";

/**
 * What a space's owner keeps for visitors' looks, so a look reads the things in view and not every
 * row of its partition (issue 1964): the newer of the place its acts keep in memory and the place its
 * last look read whole.
 */
export class KeptLooks implements GlancedPlace {
  #looked: LookedPlace | undefined;
  /** Which memory each glance was taken of, to ask whether what it shows is committed. */
  readonly #sources = new WeakMap<PlaceGlance, GlancedPlace>();

  /** `acts` gives the journal that keeps the place for its acts, once this owner has one. */
  constructor(private readonly acts: () => GlancedPlace | undefined) {}

  static used(placeInMemory: boolean) {
    lookMemory({ placeInMemory });
  }

  static pack(packInMemory: boolean) {
    lookMemory({ packInMemory });
  }

  /** The journal can reuse a look's physical rows after validating its own route and head. */
  get lookedPlace() {
    return this.#looked;
  }

  /** Derive the seeds from this look's installation without retaining its salt. */
  static forGlance(...[resources, facts]: Parameters<typeof installedVisitors>) {
    const installed = installedVisitors(resources, facts);
    const named = [
      // A fee pile may be in another room, outside the visitor's ordinary view.
      ...(installed.policy.shops?.stallFees ?? []).map(({ tillId }) => tillId),
      ...installed.policy.spaces.flatMap(
        (room) => room.darkWhen?.flatMap((when) => ("thing" in when ? [when.thing] : [])) ?? [],
      ),
      ...(installed.policy.standingSounds ?? []).flatMap(({ entityId }) => entityId ?? []),
    ];
    return { installed, named };
  }

  holds(scope: RuntimeAuthorizationScope) {
    return !!(this.#looked?.holds(scope) || this.acts()?.holds?.(scope));
  }

  glance(
    scope: RuntimeAuthorizationScope,
    visitor: VisitorLooker,
    seeds: LookSeeds,
  ): PlaceGlance | undefined {
    const glanceOf = (place: GlancedPlace | undefined) => {
      const glance = place?.glance(scope, visitor, seeds);
      if (place !== undefined && glance !== undefined) this.#sources.set(glance, place);
      return glance;
    };
    const stepped = glanceOf(this.acts());
    const looked = glanceOf(this.#looked);
    if (stepped === undefined) return looked;
    // Another writer moved the place on: the acts' memory is behind until an act reloads it.
    if (
      looked !== undefined &&
      (isNewer(looked, stepped) ||
        (looked.fence &&
          stepped.fence &&
          (looked.fence.ownerGeneration > stepped.fence.ownerGeneration ||
            looked.fence.routingEpoch > stepped.fence.routingEpoch)))
    )
      return looked;
    this.#looked = undefined;
    return stepped;
  }

  async committed(glance: PlaceGlance): Promise<boolean> {
    return (await this.#sources.get(glance)?.committed(glance)) === true;
  }

  /** Seed the next glance and build this visitor's view from the same loaded rows. */
  loaded(
    scope: RuntimeAuthorizationScope,
    read: HydratedWorldOwner,
    brought: PlaceGlance["brought"],
    visitor: VisitorLooker,
  ) {
    placeLoaded();
    const view = visitorView(read.document.state, visitor, brought);
    this.looked(scope, read, brought);
    return view;
  }

  /** Keeps the place a look read whole, until the acts' memory has caught up with it. */
  looked(
    scope: RuntimeAuthorizationScope,
    read: HydratedWorldOwner,
    brought: PlaceGlance["brought"],
  ): void {
    this.#looked = new LookedPlace(scope, read, brought);
  }
}

const isNewer = (one: PlaceGlance, other: PlaceGlance) =>
  one.headSequence === other.headSequence
    ? one.revision > other.revision
    : one.headSequence > other.headSequence;
