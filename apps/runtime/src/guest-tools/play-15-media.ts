import { definePlayTool, refuse } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, text } from "./schema.js";

definePlayTool({
  name: "play_media",
  description:
    "The photos and recordings the player is bringing into this world. Without uploadId: `notice` (who will see one, the services that check it and how to delete it, and its `version`), whether they `agreed` to it, and `uploads`, what they sent lately, newest first. With uploadId, where that one stands: `upload.state` is `checking` (ask again in a moment), `passed` (`upload.item` is what play_act's `bring` takes, with its `words` and what was `kept`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked; `outcome` says why). The player sends a file themselves, signed in, from an app that offers it; nobody can send one for them by a link. To set turn media instead, pass pictures or sound or both as booleans. Each starts off and stays as set for this player on play_look and play_act. An explicit turnMedia overrides one turn." +
    FILE_WORDS,
  properties: {
    token: text,
    uploadId: text,
    pictures: { type: "boolean" },
    sound: { type: "boolean" },
  },
  optional: ["uploadId", "pictures", "sound"],
  async run(shared, args, context) {
    const { pictures, sound, token, uploadId } = args;
    if (pictures !== undefined || sound !== undefined) {
      if (uploadId !== undefined) throw refuse("Ask about an upload separately.");
      return shared.required("runtime", "/v1/runtime/visitors/turn", token!, {
        scope: { version: 1, ...(await shared.authorizedScope(token!)) },
        turnMedia: "choices",
        pictures,
        sound,
      });
    }
    return sharedRun(args.uploadId === undefined ? "shared_media" : "shared_media_bring")(
      shared,
      args,
      context,
    );
  },
});
