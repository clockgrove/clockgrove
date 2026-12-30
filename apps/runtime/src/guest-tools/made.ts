import { type Fields, list } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

/** Pictures or sound a tool made itself, sent after its answer and never kept in it. */
export const MADE = Symbol("made");
/** `result` with the blocks of a media answer of the world's turn route. */
export async function withMade(shared: SharedPlay, token: string, result: Fields, asked: Fields) {
  const { content } = await shared.required("runtime", "/v1/runtime/visitors/turn", token, {
    scope: { version: 1, ...(await shared.authorizedScope(token)) },
    ...asked,
  });
  return { ...result, [MADE]: list(content) };
}
