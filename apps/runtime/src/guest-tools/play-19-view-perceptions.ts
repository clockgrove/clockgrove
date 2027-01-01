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
  async run(shared, { token, after, waitMs = 0 }, { changes }) {
    const deadline = nowDate().getTime() + waitMs;
    const admitted = shared.scopeOf(token);
    // Unlike observe, this read never retries catch-up beyond the app's deadline.
    const read = (scope: Awaited<typeof admitted>) =>
      shared.required("runtime", GUEST_PERCEPTIONS_ROUTE, token, {
        version: 1,
        ...scope,
        after,
      });
    if (!waitMs) return read(await admitted);
    const empty = { version: 1, items: [], speech: [], perceived: [], next: after };
    const remaining = () => Math.max(0, deadline - nowDate().getTime());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof empty>((resolve) => {
      timer = setTimeout(() => resolve(empty), remaining());
    });
    try {
      // A slow admission may use the whole wait. Never read with an unverified scope.
      const scope = await Promise.race([admitted, timeout]);
      if (scope === empty) return empty;
      while (remaining()) {
        // Subscribe first: a commit during the read must not be lost. A wake only
        // prompts another authorized read, never discloses what changed or for whom.
        const change = Promise.withResolvers<void>();
        const cancel = changes?.(change.resolve);
        try {
          const result = await Promise.race([read(scope), timeout]);
          if (result === empty || list(result.items).length) return result;
          if (!cancel || (await Promise.race([change.promise, timeout])) === empty) break;
        } finally {
          cancel?.();
        }
      }
      return await timeout;
    } finally {
      clearTimeout(timer);
    }
  },
});
