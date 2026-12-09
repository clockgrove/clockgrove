import {
  CONTAINMENT_PAYLOAD_SCHEMAS,
  type ContainmentPayload,
  type NormalizedOperation,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";

type Seed = Extract<NormalizedOperation, { action: "seed"; kind: "resource" }>;
export type LiveStockTransfer = ContainmentPayload<"resource.transfer">;

function stockPosition(
  state: WorldState,
  targetId: string,
  policy: Pick<WorldBehaviorPolicy, "previewSeedStock" | "ecology">,
  balances: Map<string, number>,
) {
  const holder = (id: string | undefined) => {
    const e = state.entities.find((entity) => entity.objectId === id);
    if (!e || !e.resource) return null;
    return {
      id: e.objectId,
      kind: e.resource.kind,
      quantity: e.resource.quantity,
      available: balances.get(e.objectId) ?? e.resource.quantity,
      active: e.lifecycle === undefined || e.lifecycle.status === "active",
      spaceId: e.spaceId,
      locationId: e.locationId ?? null,
    };
  };
  const target = holder(targetId);
  const donorId = target ? (policy.previewSeedStock?.[target.kind] ?? null) : null;
  const targetCapacity =
    policy.ecology?.waterHolders?.find((holder) => holder.objectId === targetId)?.capacity ??
    Number.MAX_SAFE_INTEGER;
  return { targetId, target, targetCapacity, donorId, donor: holder(donorId ?? undefined) };
}

/** Both budgets follow the validated operation order; no proposed transfer touches a world. */
export function reviewPromotionStock(
  op: Seed,
  fork: WorldState,
  live: WorldState,
  policy: Pick<WorldBehaviorPolicy, "previewSeedStock" | "ecology">,
  forkBalances: Map<string, number>,
  liveBalances: Map<string, number>,
) {
  if (!("id" in op.entityId)) throw new Error("a resolved seed target is required");
  const targetId = op.entityId.id;
  const position = (world: WorldState, balances: Map<string, number>) => {
    const current = stockPosition(world, targetId, policy, balances);
    const { target, donor } = current;
    const quantity = Number(op.quantity);
    const affordable = !!(
      target?.active &&
      donor?.active &&
      donor.id !== target.id &&
      donor.kind === target.kind &&
      Number.isSafeInteger(quantity) &&
      donor.available >= quantity &&
      target.available <= current.targetCapacity - quantity
    );
    let transfer: LiveStockTransfer | undefined;
    if (affordable && target && donor) {
      transfer = CONTAINMENT_PAYLOAD_SCHEMAS["resource.transfer"].parse({
        schemaVersion: 1,
        fromObjectId: donor.id,
        toObjectId: target.id,
        kind: target.kind,
        quantity,
      });
      balances.set(donor.id, donor.available - quantity);
      balances.set(target.id, target.available + quantity);
    }
    return { evidence: { ...current, requested: op.quantity, affordable }, transfer };
  };
  const before = position(fork, forkBalances);
  const current = position(live, liveBalances);
  return { before: before.evidence, current: current.evidence, transfer: current.transfer };
}
