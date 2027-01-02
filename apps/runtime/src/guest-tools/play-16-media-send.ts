import { accepted } from "./accepted.js";
import { definePlayTool } from "./play.js";
import { FILE_WORDS } from "./schema.js";
import { missingFile, PLAY_FILE, SEND_PLAY } from "./send-file.js";

definePlayTool({
  name: SEND_PLAY,
  description:
    "Sends one photo (`kind: photo`, at most 25 MiB) or recording (`kind: sound`, at most 10 MiB) the player chose into this world, and answers where it stands, as `play_media` does. For the player's app, which holds the file. Before their first one, show them the `notice` from `play_media` and, only when they say yes to it, pass its `version` as `agree`. A file the world refused may come with an `appealToken`." +
    FILE_WORDS,
  properties: PLAY_FILE,
  optional: ["agree"],
  appOnly: true,
  run: async (_shared, _args, { sent }) => accepted(sent ?? missingFile()),
});
