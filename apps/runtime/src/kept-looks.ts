import {
  encodeScheduleItem,
  type RuntimeAuthorizationScope,
  type VisitorLooker,
  visitorView,
} from "@clockgrove/application";
import { visitorBodySenses } from "@clockgrove/kernel";
import {
  type GlancedPlace,
  type HydratedWorldOwner,
  LookedPlace,
  type LookSeeds,
  type PlaceGlance,
  type PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { lookMemory, placeLoaded } from "./play-metrics.js";
import { installedVisitors } from "./visitors.js";

/**
 * What a space's owner keeps for visitors' looks, so a look reads the things in view and not every
 * row of its partition (issue 1964): the newer of the place its acts keep in memory and the place its
 * last look read whole.
 */
export class KeptLooks implements GlancedPlace {
  known?: { pack: string; dark?: readonly string[]; shops: boolean };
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
  forGlance(...[resources, facts]: Parameters<typeof installedVisitors>) {
    const installed = installedVisitors(resources, facts);
    this.known = {
      pack: resources.contentHash,
      shops: !!installed.policy.shops?.trustTerms?.length,
      ...(visitorBodySenses({
        ...installed.policy,
        ...(installed.facts && { facts: installed.facts }),
      }).includes("sight") && {
        dark: installed.policy.spaces
          .filter((room) => room.dark || room.darkWhen)
          .map((room) => room.id),
      }),
    };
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

  whole(
    current: NonNullable<Awaited<ReturnType<PostgreSqlWorldOwnerReader["lookSnapshot"]>>>,
    glance: PlaceGlance,
  ): HydratedWorldOwner | undefined {
    // The menu can judge an act outside the visible subset. Materialize the captured
    // version only when requested, never a later version of the live partition.
    const { document, headSequence } = glance;
    const { installed: resources, partitionId, clockPolicy } = current;
    return document
      ? {
          partitionId,
          spaceId: current.spaceId,
          streamId: current.streamId,
          routingEpoch: current.routingEpoch,
          revision: current.revision,
          coveredHeadSequence: headSequence,
          clockPolicy,
          packContentHash: resources.contentHash,
          packId: resources.packId,
          packVersion: resources.packVersion,
          document,
          schedules: document.schedules.map(encodeScheduleItem),
          ...(current.continuation && { continuation: current.continuation }),
        }
      : undefined;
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
