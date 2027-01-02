// Injected only in the test Worker. Freeze the single-form clock because a paid
// request can time out before it even has a collection id.
import { mediaTime } from "../src/media-time.js";

declare const INLINE_PARTS: boolean;
declare const CONTROLLED: boolean;

// Miniflare resolves this locally at a barrier in the fixture.
const deadline = async () =>
  CONTROLLED ? (await fetch("https://clock.invalid/")).text() : "complete";

mediaTime.after = (_, expire) => {
  let active = true;
  void deadline().then((when) => {
    if (active && when === "none") expire();
  });
  return () => {
    active = false;
  };
};

if (INLINE_PARTS) {
  const real = mediaTime.waitForParts;
  mediaTime.waitForParts = async (tasks, ms, limit) => {
    const when = await deadline();
    if (when === "real") return real(tasks, ms, limit);
    const done = Promise.all(tasks).finally(() => clearTimeout(limit));
    if (when === "first") await Promise.race(tasks);
    else if (when === "complete") await done;
  };
}
