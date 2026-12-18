interface LocalSpendService {
  fetch(request: Request): Promise<Response>;
}

// Installed only by the local Worker entry. Different isolates share the host's counter.
let service: LocalSpendService | undefined;
export function installLocalSpend(binding: LocalSpendService): void {
  service = binding;
}

export function hasLocalSpend(): boolean {
  return service !== undefined;
}

// Keep the single-use dispatch capability off the public adapter contract and accounting records.
export const dispatch = Symbol("local model dispatch");
export type LocalDispatch = { [dispatch]?: typeof globalThis.fetch };

export function sdkFetch(call: LocalDispatch, fallback?: typeof globalThis.fetch) {
  if (!service) return fallback;
  const send = call[dispatch];
  if (!send) throw new Error("spend-cap-reached");
  return send;
}

export async function reserveLocal(ceilingMicrousd: number) {
  const host = service;
  if (!host) return undefined;
  const post = (path: string, data: object) =>
    host.fetch(
      new Request(`https://spend/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      }),
    );
  try {
    const result = await post("reserve", { ceilingMicrousd: Math.ceil(ceilingMicrousd) });
    if (!result.ok) return null;
    const { id } = (await result.json()) as { id: string };
    const send: typeof globalThis.fetch = async (url, init) => {
      const request = new Request(url, init);
      request.headers.set("x-clockgrove-reservation", id);
      return host.fetch(request);
    };
    return {
      [dispatch]: send,
      settle: (costMicrousd: number | null) =>
        // A lost settlement leaves the ceiling spent. Never retry a billed attempt for it.
        post("settle", { id, costMicrousd }).catch(() => undefined),
    };
  } catch {
    return null;
  }
}
