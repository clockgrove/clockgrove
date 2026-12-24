import type { InstalledVisitorPolicy, RuntimeAuthorizationScope } from "@clockgrove/application";
import { type PlaceSeeds, perceptionNames } from "@clockgrove/application";

import {
  type GlancedPlace,
  type HydratedWorldOwner,
  type InstalledWorldResources,
  LookedPlace,
  type PlaceGlance,
} from "@clockgrove/persistence";
import { installedPerceptionPolicy } from "./scene-perceptions.js";
import { installedVisitors } from "./visitors.js";

/** An installed pack as looks read it. */
export interface LookedPack {
  readonly resources: InstalledWorldResources;
  readonly installed: InstalledVisitorPolicy;
  /** The things a look must be able to name, wherever they are: what sounds, and who perceives. */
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
    personaId: string,
    seeds: PlaceSeeds,
  ): PlaceGlance | undefined {
    const glanceOf = (place: GlancedPlace | undefined) => {
      const glance = place?.glance(scope, personaId, seeds);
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
    held: Pick<PlaceGlance, "possessions" | "brought">,
  ): void {
    this.#looked = new LookedPlace(scope, read, held.possessions, held.brought);
  }

  async pack(
    contentHash: string,
    read: () => Promise<InstalledWorldResources>,
  ): Promise<LookedPack> {
    const kept = this.#pack;
    if (kept?.resources.contentHash === contentHash) return kept;
    const resources = await read();
    const installed = installedVisitors(resources);
    const perception = installedPerceptionPolicy(resources);
    const named = [
      ...(installed.policy.standingSounds ?? []).flatMap(({ entityId }) => entityId ?? []),
      ...(perception === undefined ? [] : perceptionNames(perception)),
    ];
    this.#pack = { resources, installed, named };
    return this.#pack;
  }
}

const isNewer = (one: PlaceGlance, other: PlaceGlance) =>
  one.headSequence === other.headSequence
    ? one.revision > other.revision
    : one.headSequence > other.headSequence;
