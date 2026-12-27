import { definePlayTool } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { text } from "./schema.js";

definePlayTool({
  name: "play_media",
  description:
    "The photos and recordings the player is bringing into this world. Without uploadId: `notice` (who will see one, the services that check it and how to delete it, and its `version`), whether they `agreed` to it, and `uploads`, what they sent lately, newest first. With uploadId, where that one stands: `upload.state` is `checking` (ask again in a moment), `passed` (`upload.item` is what play_act's `bring` takes, with its `words` and what was `kept`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked; `outcome` says why). The player sends a file themselves, signed in, from an app that offers it; nobody can send one for them by a link.",
  properties: { token: text, uploadId: text },
  optional: ["uploadId"],
  run: (shared, args, context) =>
    sharedRun(args.uploadId === undefined ? "shared_media" : "shared_media_bring")(
      shared,
      args,
      context,
    ),
});
