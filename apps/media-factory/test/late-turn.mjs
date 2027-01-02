import { setTimeout as pause } from "node:timers/promises";
import { worldTurn } from "../../runtime/src/world-media.js";

/** A store that keeps late parts in memory, as PostgreSQL does for a world. */
export function lateStore() {
  const kept = new Map();
  return {
    async shipped() {},
    async beginTurn(_, _holder, clip) {
      kept.set(clip, null);
      return true;
    },
    async finishTurn(_, _holder, clip, content) {
      kept.set(clip, content);
    },
    async collectTurn(_, _holder, clip) {
      return kept.get(clip);
    },
  };
}

/** Collects what a slow machine delivered late, asking again until it is there. */
export async function wholeTurn(factory, turn, result) {
  if (!result.clip) return result;
  let late;
  do {
    await pause(20);
    late = await worldTurn(factory, { ...turn, clip: result.clip }, "radio");
  } while (late.clip);
  const inline = result.content.slice(0, -1);
  return {
    content: inline.some((block) => block.type === "audio")
      ? [...late.content, ...inline]
      : [...inline, ...late.content],
  };
}
