import { getCallSites } from "node:util";
import { onTestFinished } from "vitest";

/** Node journeys exercise worldTurn directly. Pause only its foreground
 * timers. Command cancellation, database and test timeouts stay live. */
export function holdMediaTime() {
  const real = globalThis.setTimeout;
  let resume: (() => void) | undefined;
  globalThis.setTimeout = ((callback: () => void, ms: number, ...args: unknown[]) => {
    // freeCommandMs is the shortest command abort in world-media.ts.
    if (ms < 10_000 && getCallSites(2)[1]?.scriptName.endsWith("/src/world-media.ts")) {
      // The slot arms its own deadline after the caller's.
      resume = callback;
      return undefined;
    }
    return Reflect.apply(real, globalThis, [callback, ms, ...args]);
  }) as typeof setTimeout;
  const restore = () => {
    globalThis.setTimeout = real;
  };
  onTestFinished(restore);
  return { restore, expire: () => resume?.() };
}

/** Miniflare intercepts these clock reads inside the fixture. Only the next
 * foreground wait consumes the selected event. */
export function mediaClock() {
  let next: Promise<string> | undefined;
  return {
    useRealDeadline() {
      next = Promise.resolve("real");
    },
    expireWhen(event: Promise<void>, parts: "first" | "none" = "none") {
      next = event.then(() => parts);
    },
    async outbound(request: Request): Promise<Response> {
      if (new URL(request.url).hostname !== "clock.invalid")
        throw new Error("Unexpected outbound request");
      const event = next;
      next = undefined;
      return new Response(event ? await event : "complete");
    },
  };
}
