import type { WorldEntity } from "@clockgrove/domain";

/**
 * How many of the world's food, water and shelters a decision's trace lists wherever they are, in
 * id order: as many as any pack's world holds, and a cost that stays the same in a larger one.
 */
export const SOUGHT_LISTED = 128;

/** Whether someone may ever seek a thing out: food, water or shelter, now or once it is refilled. */
export function isSought(thing: Pick<WorldEntity, "resource" | "shelter">): boolean {
  const kind = thing.resource?.kind;
  return thing.shelter !== undefined || kind === "food" || kind === "water";
}

/**
 * Whether a decision lists a thing: what is in the actor's own space, and the first
 * `SOUGHT_LISTED` in the world. `entities` is in id order and holds at least those.
 */
export function listedFor(
  actor: Pick<WorldEntity, "spaceId">,
  entities: readonly WorldEntity[],
): (thing: WorldEntity) => boolean {
  const listed = new Set<string>();
  for (const thing of entities) {
    if (listed.size >= SOUGHT_LISTED) break;
    if (isSought(thing)) listed.add(thing.objectId);
  }
  return (thing) => thing.spaceId === actor.spaceId || listed.has(thing.objectId);
}
