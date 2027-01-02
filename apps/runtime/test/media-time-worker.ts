// Injected only in the test Worker. Freeze the single-form clock because a paid
// request can time out before it even has a collection id.
import { mediaTime } from "../src/media-time.js";

declare const INLINE_PARTS: boolean;
declare const CONTROLLED: boolean;

// Miniflare's outbound binding resolves this locally at a barrier in the fixture.
mediaTime.after = (_, expire) => {
  let active = true;
  if (CONTROLLED)
    void fetch("https://clock.invalid/single").then((response) => {
      if (active && response.status === 200) expire();
    });
  return () => {
    active = false;
  };
};

if (INLINE_PARTS) {
  mediaTime.waitForParts = async (tasks, _, limit) => {
    const done = Promise.all(tasks).finally(() => clearTimeout(limit));
    if (!CONTROLLED) return void (await done);
    const response = await fetch("https://clock.invalid/parts");
    if (response.status === 200) await Promise.race(tasks);
    else if (response.status === 204) await done;
  };
}
