import type { GatewayBill } from "./adapters/assetgrove.js";
import { type Paid, Refused, within } from "./calls.js";
import { ConfigError } from "./settings.js";

// Reserve synchronously, including concurrent line checks. A lost answer never
// releases its reservation for another call.
export function budget(limit: unknown) {
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
    throw new ConfigError("limitMicrousd");
  let charged = 0;
  let pending = 0;
  let unknown = false;
  const paid: Paid = (item, adapter, size, work, cost) =>
    within(item.signal, async () => {
      const max = adapter.maxCostMicrousd?.(size);
      if (max === undefined || !Number.isSafeInteger(max) || max < 0 || max > limit - charged) {
        item.stopped ??= new Refused(max === undefined ? "check-failed" : "budget");
        throw item.stopped;
      }
      item.signal.throwIfAborted();
      charged += max;
      pending++;
      try {
        const answer = await work();
        const actual = cost(answer);
        if (actual === null || !Number.isFinite(actual) || actual < 0) unknown = true;
        else charged += Math.ceil(actual) - max;
        return answer;
      } catch (error) {
        unknown = true;
        throw error;
      } finally {
        pending--;
      }
    });
  const bill: GatewayBill = {};
  return { paid, bill, spent: () => (pending || unknown ? "unknown" : charged) };
}
