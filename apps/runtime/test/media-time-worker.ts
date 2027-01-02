import { AsyncLocalStorage } from "node:async_hooks";
import { worldTurn as answer } from "../src/world-media.js";

export * from "../src/world-media.js";

declare const INLINE_PARTS: boolean;
declare const CONTROLLED: boolean;

type Schedule = (expire: () => void, ms: number) => void;
const schedule = new AsyncLocalStorage<Schedule>();

// Imported only in world-media in the test bundle. Board and container
// command aborts (freeCommandMs and the longer slot limit) stay live.
export function mediaTimeout(expire: () => void, ms: number) {
  const clock = schedule.getStore();
  if (!clock || ms >= 10_000) return setTimeout(expire, ms);
  clock(expire, ms);
  return undefined;
}

export const worldTurn: typeof answer = async (factory, turn, form) => {
  const free = form === "pictures" || form === "sound" || form === "both";
  if ((free && !INLINE_PARTS) || turn.clip?.startsWith("turn-")) return answer(factory, turn, form);

  const picture = Promise.withResolvers<void>();
  const provider = Promise.withResolvers<void>();
  const radio = form === "radio" && !turn.memory && !turn.clip;
  // Admission may itself exhaust a short budget. Start the radio clock
  // when the provider gets the request and the player can collect by id.
  const observed = {
    ...factory,
    service: {
      fetch(...args: Parameters<typeof fetch>) {
        provider.resolve();
        return factory.service.fetch(...args);
      },
    },
    retain<T>(start: () => Promise<T>) {
      const work = factory.retain(start);
      if (free)
        void work.then((part) => {
          if (part && typeof part === "object" && "form" in part && part.form === "pictures")
            picture.resolve();
        }, picture.reject);
      return work;
    },
  };
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm: Schedule = async (expire, ms) => {
    const when = CONTROLLED ? await (await fetch("https://clock.invalid/")).text() : "complete";
    if (when === "first") await picture.promise;
    if (when === "complete" && radio) await provider.promise;
    if (!active) return;
    if (when === "real" || (when === "complete" && radio)) timer = setTimeout(expire, ms);
    else if (when !== "complete") expire();
  };
  try {
    return await schedule.run(arm, () => answer(observed, turn, form));
  } finally {
    active = false;
    clearTimeout(timer);
  }
};
