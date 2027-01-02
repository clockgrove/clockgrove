import { generationCost } from "./aliases.js";

export interface LocalSpendService {
  fetch(request: Request): Promise<Response>;
}

// Installed only by the local Worker entry. Different isolates share the host's counter.
let service: LocalSpendService | undefined;
export function installLocalSpend(binding: LocalSpendService | undefined): void {
  service = binding;
}

export function hasLocalSpend(): boolean {
  return service !== undefined;
}

// Keep the single-use dispatch capability off the public adapter contract and accounting records.
export const dispatch = Symbol("local model dispatch");
export type LocalDispatch = { [dispatch]?: typeof globalThis.fetch };

export function sdkFetch(call: LocalDispatch, fallback?: typeof globalThis.fetch) {
  if (call[dispatch]) return call[dispatch];
  if (service) throw new Error("spend-cap-reached");
  return fallback;
}

export async function reserveLocal(
  model: string,
  input: number,
  output: number,
  host = service,
  spendFor?: string,
  decisionAlias?: string,
) {
  if (!host) return undefined;
  const post = (path: string, data: object) =>
    host.fetch(
      new Request(`https://spend/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // The host keeps a marked caller's costs apart from its total, too.
          ...(spendFor && { "x-clockgrove-spend-for": spendFor }),
        },
        body: JSON.stringify(data),
      }),
    );
  try {
    const result = await post("reserve", { model, input, output, decisionAlias });
    if (!result.ok)
      return result.status === 402 ? ("spend-cap-reached" as const) : ("unavailable" as const);
    const { id, price } = (await result.json()) as {
      id: string;
      price: { input: number; output: number };
    };
    if (
      !id ||
      typeof id !== "string" ||
      !Number.isFinite(price?.input) ||
      !Number.isFinite(price?.output)
    )
      return "unavailable" as const;
    const send: typeof globalThis.fetch = async (url, init) => {
      const request = new Request(url, init);
      request.headers.set("x-clockgrove-reservation", id);
      return host.fetch(request);
    };
    // The cost the gateway itself reported, apart from one calculated from the tariff: the host
    // settles its cap with either, but reports only the gateway's figure as a provider price.
    let reportedMicrousd: number | null = null;
    return {
      [dispatch]: send,
      cost(usage: {
        reportedCostUsd: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
        cachedInputTokens?: number | null;
        cacheWriteInputTokens?: number | null;
      }) {
        if (usage.reportedCostUsd !== null)
          return (reportedMicrousd = Math.ceil(usage.reportedCostUsd * 1_000_000));
        if (usage.inputTokens === null || usage.outputTokens === null) return null;
        return Math.ceil(
          generationCost(
            model,
            price,
            usage.inputTokens,
            usage.outputTokens,
            usage.cachedInputTokens ?? 0,
            usage.cacheWriteInputTokens ?? 0,
          ),
        );
      },
      settle: (costMicrousd: number | null) =>
        // A lost settlement leaves the ceiling spent. Never retry a billed attempt for it.
        post("settle", {
          id,
          costMicrousd,
          reportedMicrousd:
            costMicrousd !== null && costMicrousd === reportedMicrousd ? costMicrousd : null,
        }).catch(() => undefined),
    };
  } catch {
    return "unavailable" as const;
  }
}
