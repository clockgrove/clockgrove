import { definePlayTool } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { kind, text } from "./schema.js";

definePlayTool({
  name: "play_invite",
  description:
    "Get a new invitation to the world you lead, to `play` in it (the default) or only to `watch`. It replaces the last invitation of that kind; people already in stay. Whoever has its words may enter, with play_join. Use withdraw: true to end the invitation of that kind without replacing it.",
  properties: { token: text, kind: kind("play", "watch"), withdraw: { type: "boolean" } },
  optional: ["kind", "withdraw"],
  run: sharedRun("invite_to_world"),
});
