import type { GatewayBill } from "./adapters/assetgrove.js";
import { type Paid, Refused, within } from "./calls.js";
import { ConfigError } from "./settings.js";

// Reserve synchronously, including concurrent line checks. A lost answer never
// releases its reservation for another call.
export function budget(limit: unknown, limitCalls: unknown = Number.MAX_SAFE_INTEGER) {
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
    throw new ConfigError("limitMicrousd");
  if (typeof limitCalls !== "number" || !Number.isSafeInteger(limitCalls) || limitCalls < 1)
    throw new ConfigError("limitCalls");
  let asked = 0;
  const bill: GatewayBill = { calls: 0 };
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
      const calls = adapter.calls ?? 1;
      if (calls > limitCalls - asked) {
        item.stopped ??= new Refused("budget");
        throw item.stopped;
      }
      asked += calls;
      if (adapter.calls === undefined) bill.calls++;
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
  return { paid, bill, spent: () => (pending || unknown ? "unknown" : charged) };
}
