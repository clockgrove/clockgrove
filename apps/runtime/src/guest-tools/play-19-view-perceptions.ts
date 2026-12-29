import { nowDate } from "../clock.js";
import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { FILE_WORDS, list, text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool<{ token: string; after: number; waitMs?: number }>({
  name: "play_view_perceptions",
  appOnly: true,
  readOnly: true,
  description:
    "Read this player's items after a personal position (initially 0). Resume from next. Wait at most waitMs milliseconds, default 0." +
    FILE_WORDS,
  properties: {
    token: text,
    after: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    // Same ceiling as wait_for_perceptions.
    waitMs: { type: "integer", minimum: 0, maximum: 30_000 },
  },
  optional: ["waitMs"],
  async run(shared, { token, after, waitMs = 0 }) {
    const deadline = nowDate().getTime() + waitMs;
    const scope = await shared.scopeOf(token);
    for (;;) {
      // A catch-up retry in observe could outlast the caller's deadline.
      const read = await shared.required("runtime", GUEST_PERCEPTIONS_ROUTE, token, {
        version: 1,
        ...scope,
        after,
      });
      const remaining = deadline - nowDate().getTime();
      if (list(read.items).length || remaining <= 0) return read;
      // Match shared observation's one-second cadence to bound work on quiet worlds.
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, remaining)));
    }
  },
});
