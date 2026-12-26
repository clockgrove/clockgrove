import {
  type PlaceDeclaration,
  placeOfSpace,
  splitIntoPlaces,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import {
  canonicalBytes,
  initializeNamedRandomStreams,
  type OtherRoom,
  restoreNamedRandomState,
  type ScheduleQueue,
  schedulesOfPlace,
  serializeNamedRandomState,
  sha256Hex,
  type WorldScheduledPayload,
} from "@clockgrove/kernel";
import { encodePartitionCognition, encodePartitionState } from "./partition-state.js";
import type { BirthPartition, DecodeResource } from "./world-birth.js";
import type { LiveHandoff, ProvisioningResource } from "./world-provisioning-ports.js";

// A world of many places ([places](../../../docs/protocols/places.md)): each place is one partition,
// that of its first space, with its own part of the birth.

/** The installed behavior policy when it declares places; `undefined` for a world that is one. */
export function placesPolicyOf(
  resources: readonly Pick<ProvisioningResource, "bytes" | "path">[],
  decode: DecodeResource,
): WorldBehaviorPolicy | undefined {
  for (const { bytes, path } of resources) {
    const value = decode(bytes, path) as { type?: unknown; policy?: WorldBehaviorPolicy } | null;
    if (value?.type === "clockgrove.world-behavior-policy" && value.policy?.places !== undefined)
      return value.policy;
  }
  return undefined;
}

/** The space whose partition a place runs on, which its owner is named by. */
export const homeOf = ({ spaces }: PlaceDeclaration): string => spaces[0]!;

/** The space whose owner answers for `spaceId`: that of its place, or of the whole world as one. */
export function ownerSpaceOf(
  policy: Pick<WorldBehaviorPolicy, "places"> | undefined,
  spaceId: string,
): string {
  const place = policy && placeOfSpace(policy, spaceId);
  return place === undefined ? spaceId : homeOf(place);
}

/** The rooms of every place but `placeId`, as someone who leaves it may name them. */
export function roomsElsewhere(
  policy: Pick<WorldBehaviorPolicy, "places">,
  placeId: string,
  installed: readonly { readonly id: string; readonly frame: { readonly frameId: string } }[],
): readonly OtherRoom[] {
  return installed.flatMap(({ id, frame }) => {
    const place = placeOfSpace(policy, id);
    return place === undefined || place.placeId === placeId
      ? []
      : [
          {
            spaceId: id as OtherRoom["spaceId"],
            frameId: frame.frameId as OtherRoom["frameId"],
            placeId: place.placeId,
          },
        ];
  });
}

/** What one partition starts from. */
export interface PlaceBirth<P extends Pick<BirthPartition, "spaceId" | "frameId" | "partitionId">> {
  readonly partition: P;
  readonly state: WorldState;
  readonly schedules: ScheduleQueue<WorldScheduledPayload>;
  readonly randomState: string;
}

/**
 * A seeded world as the partitions that run it: the first alone for a world that is one place, else
 * one for each. The first place draws the pack's own random streams, and each other place streams
 * that follow from those and its name, so none repeats another's draws.
 */
export function birthPlaces<P extends Pick<BirthPartition, "spaceId" | "frameId" | "partitionId">>(
  policy: WorldBehaviorPolicy | undefined,
  whole: Pick<PlaceBirth<P>, "state" | "randomState"> & { readonly schedules: readonly unknown[] },
  partitions: readonly P[],
): readonly [PlaceBirth<P>, ...PlaceBirth<P>[]] {
  const schedules = whole.schedules as ScheduleQueue<WorldScheduledPayload>;
  const [first] = partitions;
  if (first === undefined) throw new TypeError("a world has a space");
  if (policy === undefined)
    return [{ partition: first, state: whole.state, schedules, randomState: whole.randomState }];
  const parts = splitIntoPlaces(policy, whole.state, partitions).map(
    ({ declaration, state }, index): PlaceBirth<P> => {
      const partition = partitions.find(({ spaceId }) => spaceId === homeOf(declaration))!;
      const own = {
        ...state,
        partitionId: partition.partitionId as WorldState["partitionId"],
      };
      const streams = Object.keys(restoreNamedRandomState(whole.randomState));
      return {
        partition,
        state: own,
        schedules: schedulesOfPlace(schedules, own),
        randomState:
          index === 0
            ? whole.randomState
            : serializeNamedRandomState(
                initializeNamedRandomStreams(
                  {
                    version: 1,
                    seed: sha256Hex(canonicalBytes([whole.randomState, declaration.placeId])),
                  },
                  streams,
                ),
              ),
      };
    },
  );
  return parts as unknown as readonly [PlaceBirth<P>, ...PlaceBirth<P>[]];
}

/** What a birth hands over for each partition that runs it. */
export function liveHandoffs(
  ...birth: Parameters<typeof birthPlaces<BirthPartition>>
): readonly LiveHandoff[] {
  const places = birthPlaces(...birth);
  if (places[0].partition !== birth[2][0])
    throw new TypeError("the first place of a world begins with the pack's first space");
  return places.map(({ partition, ...document }) => {
    const cognition = encodePartitionCognition(document.state);
    return {
      partition,
      state: encodePartitionState(document),
      ...(cognition === undefined ? {} : { cognition }),
    };
  });
}
