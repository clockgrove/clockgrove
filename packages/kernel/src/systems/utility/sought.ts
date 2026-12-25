import type { WorldEntity } from "@clockgrove/domain";

/** Whether someone may ever seek a thing out: food, water or shelter, now or once it is refilled. */
export function isSought(thing: Pick<WorldEntity, "resource" | "shelter">): boolean {
  const kind = thing.resource?.kind;
  return thing.shelter !== undefined || kind === "food" || kind === "water";
}
