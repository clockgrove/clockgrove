import type { ObjectId, SimTimeMs, SpaceId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { deliverObject } from "../deliveries.js";
import { placedMaterials } from "../elements.js";
import { declare } from "../events/declaration.js";
import { bracesAfter } from "../fastenings.js";
import { applyOwnershipPass, holderKey, type OwnershipPass } from "../ownership.js";
import { characterHolder, fitPart } from "../people.js";
import { type PhysicalDamage, replayPhysicalDamage } from "../physical-damage.js";
import { withContents } from "../relocation.js";
import type { WorldSection } from "../section.js";
import { SPATIAL_MAX_TIME } from "../spatial/parse.js";
import { compareNames, validateOwnedPart } from "../state-checks.js";
import { carriedFrom } from "../visitor-body.js";

import type { WorldEvent } from "../world.js";

/** A round that applied harm needs elapsed vitals settled before its damage is replayed. */
export function isResidentContact(event: WorldEvent): boolean {
  return (
    (event.type === "resident.stepped" ||
      event.type === "resident.took" ||
      event.type === "resident.dropped") &&
    event.payload.damage?.harm !== undefined
  );
}

// package-export
export interface ResidentRoundCursor {
  readonly actorId: ObjectId;
  readonly index: number;
  readonly steppedAt?: SimTimeMs;
  readonly rejoining?: true;
  readonly completedLap?: true;
  /** Retry cadence without a due job keeping the place awake. */
  readonly retryAt?: SimTimeMs;
  /** A returned walker waits for traffic from the refusing place. */
  readonly waitForPlaceId?: string;
  readonly nextAt: SimTimeMs | null;
}
interface Transfer {
  readonly damage?: PhysicalDamage;
  readonly actorId: ObjectId;
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
}
type RoundEvent =
  | {
      readonly type: "resident.stepped";
      readonly payload: ResidentRoundCursor & {
        readonly damage?: PhysicalDamage;
        readonly refusal?: string;
        readonly gesture?: "inspect" | "habit" | "swap" | "reserved" | "cannot-lift" | "no-offer";
      };
    }
  | { readonly type: "resident.took"; readonly payload: Transfer }
  | { readonly type: "resident.dropped"; readonly payload: Transfer }
  | {
      readonly type: "resident.gave";
      readonly payload: Transfer & {
        readonly recipientId: ObjectId;
        readonly passes: readonly OwnershipPass[];
      };
    };

declare module "../section.js" {
  interface WorldSections {
    residentRounds: {
      state: "residentRounds";
      thing: "dropSite";
      command: "residentRounds";
      events: RoundEvent;
    };
  }
}
declare module "../world.js" {
  interface WorldEntity {
    /** Count sightings at the declared site until the habit is learned. */
    readonly dropSite?: {
      readonly spaceId: SpaceId;
      readonly sightings: number;
      readonly learnedAt?: string;
    };
  }
  interface WorldState {
    readonly residentRounds?: readonly ResidentRoundCursor[];
  }
}
const site = z.strictObject({
  spaceId: z.string().min(1),
  sightings: z.number().int().positive(),
  learnedAt: z
    .string()
    .regex(/^\d+$/)
    .refine((time) => BigInt(time) <= SPATIAL_MAX_TIME)
    .optional(),
});
const cursors = z
  .array(
    z.strictObject({
      actorId: z.string().min(1),
      completedLap: z.literal(true).optional(),
      waitForPlaceId: z.string().min(1).optional(),
      retryAt: z.bigint().min(0n).max(SPATIAL_MAX_TIME).optional(),
      rejoining: z.literal(true).optional(),
      steppedAt: z.bigint().min(0n).max(SPATIAL_MAX_TIME).optional(),
      index: z.number().int().nonnegative(),
      nextAt: z.bigint().min(0n).max(SPATIAL_MAX_TIME).nullable(),
    }),
  )
  .refine((rows) =>
    rows.every((row, i) => !i || compareNames(rows[i - 1]!.actorId, row.actorId) < 0),
  );
const handling = declare(1, ["payload", "actorId"], ["payload", "objectId"], null);
export const residentRoundsSection: WorldSection<"residentRounds"> = {
  id: "residentRounds",
  state: {
    residentRounds: {
      check(state) {
        validateOwnedPart(state.residentRounds, cursors.parse);
      },
      change(before, next) {
        if (next.residentRounds !== before.residentRounds)
          validateOwnedPart(next.residentRounds, cursors.parse);
      },
    },
  },
  thing: {
    dropSite: {
      check: (thing) => validateOwnedPart(thing.dropSite, site.parse),
      kept: () => true,
    },
  },
  events: {
    "resident.stepped": declare(1, ["payload", "actorId"], null, null),
    "resident.took": handling,
    "resident.dropped": handling,
    "resident.gave": handling,
  },
  reduce(state, event, advanced) {
    if (event.type === "resident.stepped") {
      const { damage, refusal: _, gesture: _gesture, ...cursor } = event.payload;
      const others = (state.residentRounds ?? []).filter(
        (row) => row.actorId !== event.payload.actorId,
      );
      return {
        ...(damage ? replayPhysicalDamage(state, advanced, damage) : advanced),
        residentRounds: [...others, cursor].sort((a, b) => compareNames(a.actorId, b.actorId)),
      };
    }
    const { actorId, objectId, spaceId } = event.payload;
    const thing = state.entities.find((e) => e.objectId === objectId);
    const here = (id: ObjectId) =>
      state.entities.some((e) => e.objectId === id && e.spaceId === spaceId);
    if (
      !thing ||
      thing.spaceId !== spaceId ||
      !here(actorId) ||
      thing.containment?.containerId ||
      (event.type === "resident.took"
        ? thing.heldBy !== undefined
        : thing.heldBy?.kind !== "character" || thing.heldBy.objectId !== actorId) ||
      (event.type === "resident.gave" && !here(event.payload.recipientId))
    )
      throw new DomainValidationError("event.payload.objectId", "invalid resident transfer");
    const { heldBy: _, ...loose } = thing;
    const carrier = characterHolder(
      event.type === "resident.gave" ? event.payload.recipientId : actorId,
    );
    const moved =
      event.type === "resident.dropped"
        ? loose
        : { ...loose, heldBy: carrier, carriage: carriedFrom(thing, carrier) };
    const moving = withContents(state.entities, [objectId]);
    const fitted = fitPart(
      bracesAfter(state, {
        ...advanced,
        entities: state.entities.map((e) =>
          e === thing
            ? moved
            : moving.has(e.objectId) && !e.carriage
              ? { ...e, carriage: carriedFrom(e, undefined, e.containment?.containerId) }
              : e,
        ),
      }),
      objectId,
      event.type === "resident.dropped",
    );
    const after = fitted.elements ? placedMaterials(fitted, moving, holderKey(carrier)) : fitted;
    return event.type === "resident.gave"
      ? event.payload.passes.reduce(
          applyOwnershipPass,
          deliverObject(after, characterHolder(actorId), carrier, objectId),
        )
      : event.payload.damage
        ? replayPhysicalDamage(state, after, event.payload.damage)
        : after;
  },
};
