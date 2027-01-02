import {
  type EffectiveOwner,
  type OwnershipPolicy,
  owns,
  sameOwner,
  type WorldState,
} from "@clockgrove/domain";

/** A return can go to the owner directly, to their household, or to a member of the owning household. */
// package-export
export function goesBack(
  state: WorldState,
  policy: OwnershipPolicy | undefined,
  owner: EffectiveOwner | null | undefined,
  to: EffectiveOwner | null | undefined,
): boolean {
  if (!to || !owner) return false;
  return (
    sameOwner(owner, to) ||
    (owner.kind !== "household" && owner.kind !== "side" && owns(state, policy, to, owner)) ||
    (to.kind !== "household" && to.kind !== "side" && owns(state, policy, owner, to))
  );
}
