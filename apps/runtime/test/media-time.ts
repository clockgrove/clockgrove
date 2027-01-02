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

/** One advance for a deliberately blocked turn. All other requests run to completion. */
export function mediaClock() {
  let advance: Promise<number> | undefined;
  return {
    expireWhen(event: Promise<void>, parts: "first" | "none" = "first") {
      advance = event.then(() => (parts === "none" ? 202 : 200));
    },
    async outbound(): Promise<Response> {
      const event = advance;
      advance = undefined;
      if (!event) return new Response(null, { status: 204 });

      return new Response(null, { status: await event });
    },
  };
}
