import type {
  InstalledVisitorPolicy,
  RuntimeAuthorizationScope,
  VisitorLooker,
} from "@clockgrove/application";

import {
  type GlancedPlace,
  type HydratedWorldOwner,
  type InstalledWorldResources,
  LookedPlace,
  type LookSeeds,
  type PlaceGlance,
} from "@clockgrove/persistence";

import { installedVisitors } from "./visitors.js";

/** An installed pack as looks read it. */
export interface LookedPack {
  readonly resources: InstalledWorldResources;
  readonly installed: InstalledVisitorPolicy;
  /** The things a look must be able to name, wherever they are: what sounds. */
  readonly named: readonly string[];
}

/**
 * What a space's owner keeps for visitors' looks, so a look reads the things in view and not every
 * row of its partition (issue 1964): the newer of the place its acts keep in memory and the place its
 * last look read whole, and the installed pack, which its content hash names for good.
 */
export class KeptLooks implements GlancedPlace {
  #pack: LookedPack | undefined;
  #looked: LookedPlace | undefined;
  /** Which memory each glance was taken of, to ask whether what it shows is committed. */
  readonly #sources = new WeakMap<PlaceGlance, GlancedPlace>();

  /** `acts` gives the journal that keeps the place for its acts, once this owner has one. */
  constructor(private readonly acts: () => GlancedPlace | undefined) {}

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
    if (looked !== undefined && isNewer(looked, stepped)) return looked;
    this.#looked = undefined;
    return stepped;
  }

  async committed(glance: PlaceGlance): Promise<boolean> {
    return (await this.#sources.get(glance)?.committed(glance)) === true;
  }

  /** Keeps the place a look read whole, until the acts' memory has caught up with it. */
  looked(
    scope: RuntimeAuthorizationScope,
    read: HydratedWorldOwner,
    brought: PlaceGlance["brought"],
  ): void {
    this.#looked = new LookedPlace(scope, read, brought);
  }

  async pack(
    contentHash: string,
    read: () => Promise<{
      readonly resources: InstalledWorldResources;
      readonly facts: Parameters<typeof installedVisitors>[1];
    }>,
  ): Promise<LookedPack> {
    const kept = this.#pack;
    if (kept?.resources.contentHash === contentHash) return kept;
    const { resources, facts } = await read();
    const installed = installedVisitors(resources, facts);

    const named = [
      // A fee pile may be in another room, outside the visitor's ordinary view.
      ...(installed.policy.shops?.stallFees ?? []).map(({ tillId }) => tillId),
      ...installed.policy.spaces.flatMap(
        (room) => room.darkWhen?.flatMap((when) => ("thing" in when ? [when.thing] : [])) ?? [],
      ),
      ...(installed.policy.standingSounds ?? []).flatMap(({ entityId }) => entityId ?? []),
    ];
    this.#pack = { resources, installed, named };
    return this.#pack;
  }
}

const isNewer = (one: PlaceGlance, other: PlaceGlance) =>
  one.headSequence === other.headSequence
    ? one.revision > other.revision
    : one.headSequence > other.headSequence;
