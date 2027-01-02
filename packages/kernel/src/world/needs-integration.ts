import type { SimTimeMs } from "@clockgrove/contracts";
import type { WorldBehaviorPolicy, WorldNeeds } from "@clockgrove/domain";
import { clamp, WETNESS_SCALE } from "./limits.js";

/**
 * The world's single needs/wetness arithmetic, given the rain intensity and shelter protection in
 * force. `integrateNeeds` and the environment exposure system both call it.
 */
export function integrateNeedsWith(
  needs: WorldNeeds,
  rainProtection: number,
  rainIntensity: number,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
): WorldNeeds {
  const elapsed = through - needs.integratedAt;
  if (elapsed < 0n) throw new RangeError("need integration cannot move backwards");
  const exposed = BigInt(rainIntensity) * (10000n - BigInt(rainProtection));
  const meters = needs.meters.map((m) => {
    const scale = m.rain ? WETNESS_SCALE : 1n;
    const rate = m.rain
      ? BigInt(m.perInterval) * exposed - BigInt(m.dryingPerInterval ?? 0) * (scale - exposed)
      : BigInt(m.perInterval);
    const denominator = policy.decisionIntervalMs * scale;
    const units = m.remainder + elapsed * rate;
    const delta = units >= 0n ? units / denominator : -((-units + denominator - 1n) / denominator);
    const raw = BigInt(m.value) + delta;
    return {
      ...m,
      value: Number(clamp(raw)),
      remainder: raw < 0n || raw >= 10000n ? 0n : units - delta * denominator,
    };
  });
  return { integratedAt: through, meters };
}
