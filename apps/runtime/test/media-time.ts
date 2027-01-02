import { onTestFinished, vi } from "vitest";
import { mediaTime } from "../src/media-time.js";

/** Keep foreground time still while the real factory and database run. */
export function holdMediaTime(once = false) {
  const timer = vi.spyOn(mediaTime, "after");
  if (once) timer.mockImplementationOnce(() => () => {});
  else timer.mockImplementation(() => () => {});
  onTestFinished(() => timer.mockRestore());
}

export function inlineParts(firstOnly = false) {
  const wait = vi
    .spyOn(mediaTime, "waitForParts")
    .mockImplementationOnce(async (tasks, _, limit) => {
      const done = Promise.all(tasks).finally(() => clearTimeout(limit));
      await (firstOnly ? Promise.race(tasks) : done);
    });
  onTestFinished(() => wait.mockRestore());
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
