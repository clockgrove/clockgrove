import { definePlayTool } from "./play.js";
import { text } from "./schema.js";

const path = "/v1/runtime/visitors/mutes";

definePlayTool({
  name: "play_muted",
  description:
    "Privately list the players whose words you muted in this world. Show muted (id and name) only to this player. Use play_unmute with an id to hear them again.",
  readOnly: true,
  properties: { token: text },
  run: async ({ required, scopeOf }, { token }) =>
    required("runtime", path, token, { scope: { version: 1, ...(await scopeOf(token)) } }),
});

for (const name of ["play_mute", "play_unmute"] as const) {
  definePlayTool({
    name,
    description:
      name === "play_mute"
        ? "Mute another player by their id in play_look. Hide their speech, whispers, gestures and writing everywhere in this world, even after returning. You still see what they do. They are not told. Keep the returned list private."
        : "Undo a mute by personId from play_muted. Hear that player's words again everywhere in this world. Keep the returned list private.",
    properties: { token: text, personId: text },
    run: async ({ required, scopeOf }, { token, personId }) =>
      required("runtime", path, token, {
        scope: { version: 1, ...(await scopeOf(token)) },
        personId,
        muted: name === "play_mute",
      }),
  });
}
