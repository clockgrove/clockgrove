import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_who_left",
  description:
    "Ask who left a photo, recording or film that is in reach here or in your hands, when, and what was done to it since. `target` is the thing's id or name from shared_look. `by` is who last put it down, or brought it (null when the world's author put it there), `at` the world's own day and time, and `causes` the recorded events that say so, then who wrote on it, tore it up or answered it, a link's other side as `thing`. It never says what the thing holds: use shared_play for that.",
  properties: { token: text, target: text },
  readOnly: true,
  run: async ({ scopeOf, required }, { token, target }) => {
    const scope = await scopeOf(token!);
    const { ok: _ok, ...left } = await required("runtime", "/v1/runtime/visitors/left", token, {
      scope: { version: 1, ...scope },
      target,
    });
    return left;
  },
});
