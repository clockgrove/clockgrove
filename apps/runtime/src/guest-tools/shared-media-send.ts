import { accepted } from "./accepted.js";
import { FILE_WORDS } from "./schema.js";
import { missingFile, SEND_SHARED, SHARED_FILE } from "./send-file.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: SEND_SHARED,
  description:
    "Sends one photo (`kind: photo`, at most 25 MiB) or recording (`kind: sound`, at most 10 MiB) you chose into this world, and answers where it stands, as `shared_media_bring` does. For your app, which holds the file. Before your first one, read `notice` from `shared_media` and pass its `version` as `agree` to say yes to it. A file the world refused may come with an `appealToken`." +
    FILE_WORDS,
  properties: SHARED_FILE,
  optional: ["agree"],
  appOnly: true,
  // The exchange's file went to the world as it arrived; this is what the world answered.
  run: async (_shared, _args, { sent }) => accepted(sent ?? missingFile()),
});
