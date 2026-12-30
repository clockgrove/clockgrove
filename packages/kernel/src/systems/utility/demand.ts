import type { WorldNeeds } from "@clockgrove/domain";

/** Keep trace features in basis points even when several meters value the same action. */
export function reliefDemand(needs: WorldNeeds, rain: bigint) {
  const empty = () => ({ present: false, level: 0n, weighted: 0n, demand: 0n });
  const demand = { food: empty(), water: empty(), shelter: empty(), rest: empty() };
  for (const meter of needs.meters) {
    if (meter.relief === undefined) continue;
    const group = demand[meter.relief];
    const level = BigInt(meter.value);
    const value = meter.relief === "shelter" && meter.rain ? level + rain : level;
    group.present = true;
    group.weighted += value * BigInt(meter.weight ?? 10000);
    if (level > group.level) group.level = level;
    if (value > group.demand) group.demand = value;
  }
  return demand;
}
