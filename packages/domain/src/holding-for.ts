// package-export: *
import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { placedMaterials } from "./elements.js";
import { findEntity, withEntities } from "./entity-list.js";
import { holderKey } from "./ownership.js";
import { fitPart, personaHolder, sameHolder } from "./people.js";
import { withContents } from "./relocation.js";
import { type Holder, holderSchema, type VisitorIdentity, visitorKey } from "./visitor-body.js";
import type { WorldState } from "./world.js";

export interface HoldFor {
  readonly id: string;
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
  readonly asker: VisitorIdentity;
  readonly helper: Holder;
  readonly player?: VisitorIdentity;
  readonly agreed: boolean;
}
const id = z.string().min(1);
const player = z.strictObject({ principalId: id, worldMembershipId: id, personaId: id });
const holdSchema = z
  .strictObject({
    id,
    objectId: id,
    spaceId: id,
    asker: player,
    helper: holderSchema,
    player: player.optional(),
    agreed: z.boolean(),
  })
  .refine(({ asker, helper, player, agreed }) =>
    helper.kind === "persona"
      ? helper.personaId === player?.personaId && helper.personaId !== asker.personaId
      : agreed && !player,
  );
const holdsSchema = z.array(holdSchema).min(1);
export function validateHolds(holds: readonly HoldFor[]) {
  holdsSchema.parse(holds);
  for (const key of ["id", "objectId"] as const)
    if (new Set(holds.map((h) => h[key])).size !== holds.length)
      throw new DomainValidationError("state.holdsFor", "duplicate holding");
}
const factSchema = z.strictObject({
  kind: z.literal("holding-for"),
  action: z.enum(["asked", "accepted", "declined", "returned", "set-down", "withdrawn"]),
  hold: holdSchema,
});
export type HoldFact = {
  kind: "holding-for";
  action: z.infer<typeof factSchema>["action"];
  hold: HoldFor;
};
export function holdFact(value: unknown) {
  if (!value || typeof value !== "object" || !("kind" in value) || value.kind !== "holding-for")
    return;
  const parsed = factSchema.safeParse(value);
  return parsed.success ? (parsed.data as HoldFact) : undefined;
}

export function withHolds(state: WorldState, holds: readonly HoldFor[]): WorldState {
  const { holdsFor: _, ...rest } = state;
  return holds.length ? { ...rest, holdsFor: holds } : rest;
}
export function waitingToReturn(state: WorldState, id: string) {
  return state.holdsFor?.find(
    (h) => h.agreed && h.helper.kind === "character" && h.helper.objectId === id,
  );
}
export function heldForSomeone(state: WorldState, id: string) {
  return state.holdsFor?.some((h) => h.agreed && h.objectId === id);
}

// Partial place reads say nothing about a missing row unless it was present before.
export function remainingHolds(
  before: WorldState,
  after: WorldState,
  forbidden: readonly string[] = [],
): WorldState {
  if (!after.holdsFor) return after;
  const present = (who: VisitorIdentity, room?: SpaceId) => {
    const matches = (body: VisitorIdentity) => visitorKey(body) === visitorKey(who);
    const body = after.visitors?.find(matches);
    return body
      ? !!body.spaceId && !body.needs?.diedBy && (!room || room === body.spaceId)
      : !before.visitors?.some(matches);
  };
  let next = after;
  const left = after.holdsFor.filter(({ asker, player, objectId, spaceId, helper, agreed, id }) => {
    const thing = findEntity(after.entities, objectId);
    const expected = agreed ? helper : personaHolder(asker.personaId);
    if (
      thing
        ? !thing.heldBy || !sameHolder(thing.heldBy, expected)
        : findEntity(before.entities, objectId)
    )
      return false;
    const room = agreed ? undefined : spaceId;
    const resident = helper.kind === "character" && findEntity(after.entities, helper.objectId);
    const here = player
      ? present(player, room)
      : resident
        ? (!thing || resident.spaceId === thing.spaceId) &&
          (!resident.lifecycle || resident.lifecycle.status === "active") &&
          !resident.useCondition?.consumed
        : helper.kind === "character" && !findEntity(before.entities, helper.objectId);
    if (here && present(asker, room) && !forbidden.includes(id)) return true;
    if (agreed && thing) {
      if (next.elements)
        next = placedMaterials(next, withContents(next.entities, [objectId]), holderKey(helper));
      if (next.visitors?.some((b) => b.needs?.worn.includes(objectId))) {
        next = {
          ...next,
          visitors: next.visitors.map((b) =>
            b.needs?.worn.includes(objectId)
              ? { ...b, needs: { ...b.needs, worn: b.needs.worn.filter((id) => id !== objectId) } }
              : b,
          ),
        };
      }
      const { heldBy: _, ...down } = thing;
      next = fitPart(
        { ...next, entities: withEntities(next.entities, [[objectId, down]]) },
        objectId,
        true,
      );
    }
    return false;
  });
  return left.length === after.holdsFor.length ? after : withHolds(next, left);
}
