import type { ProviderStep } from "./diagnostics.js";
import type { CallSize, CostCeiling } from "./ports.js";
import type { RefusalCategory } from "./refusals.js";
/** A check stopped with a category the world can explain to the sender. */
export class Refused extends Error {
  constructor(readonly category: RefusalCategory) {
    super(category);
  }
}

/** Rejects when the signal aborts, even if the work never settles. */
export function within<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}
/** A check's deadline and any budget stop it met. */
export interface ItemCheck {
  readonly signal: AbortSignal;
  /** A budget stop or an adapter with no stated maximum, met inside a check that hides throws. */
  stopped?: Refused;
}

export type Paid = <T>(
  item: ItemCheck,
  adapter: CostCeiling,
  size: CallSize,
  work: () => Promise<T>,
  cost: (result: T) => number | null,
  step?: ProviderStep | { readonly current: ProviderStep },
  failureOf?: (answer: T) => string | undefined,
) => Promise<T>;
