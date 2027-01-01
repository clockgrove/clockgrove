import type { GatewayBill } from "./adapters/assetgrove.js";
import { type Paid, Refused, within } from "./calls.js";
import { providerReporter, type Report } from "./diagnostics.js";
import { ConfigError } from "./settings.js";

// Reserve synchronously, including concurrent line checks. A lost answer never
// releases its reservation for another call.
export function budget(
  limit: unknown,
  limitCalls: unknown = Number.MAX_SAFE_INTEGER,
  report?: Report,
) {
  const failure = providerReporter(report);
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
    throw new ConfigError("limitMicrousd");
  if (typeof limitCalls !== "number" || !Number.isSafeInteger(limitCalls) || limitCalls < 1)
    throw new ConfigError("limitCalls");
  let asked = 0;
  const bill: GatewayBill = { calls: 0 };
  let charged = 0;
  let pending = 0;
  let unknown = false;
  const paid: Paid = (item, adapter, size, work, cost, step, failureOf) =>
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
      if (!adapter.billed) bill.calls += calls;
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
    }).then(
      (answer) => {
        const reason = failureOf?.(answer);
        if (step && reason !== undefined)
          failure(typeof step === "string" ? step : step.current, reason);
        return answer;
      },
      (error: unknown) => {
        if (step && !(error instanceof Refused))
          failure(
            typeof step === "string" ? step : step.current,
            item.signal.aborted ? "aborted" : error,
          );
        throw error;
      },
    );
  return { paid, bill, failure, spent: () => (pending || unknown ? "unknown" : charged) };
}
