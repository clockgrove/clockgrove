import { definePlayTool, refuse } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, text } from "./schema.js";

definePlayTool({
  name: "play_media",
  description:
    "The photos and recordings the player is bringing into this world. Without uploadId: `notice` (who will see one, the services that check it and how to delete it, and its `version`), whether they `agreed` to it, and `uploads`, what they sent lately, newest first. With uploadId, where that one stands: `upload.state` is `checking` (ask again in a moment), `passed` (`upload.item` is what play_act's `bring` takes, with its `words` and what was `kept`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked; `outcome` says why). The player sends a file themselves, signed in, from an app that offers it; nobody can send one for them by a link. When `refused` came with an appealToken, pass it to have a person look again, and later for where that stands. To find a photo or recording someone brought, among those the player can see, pass find with a description: `candidates` are possible matches, best first. To set turn media instead, pass pictures or sound or both as booleans. Each starts off and stays as set for this player on play_look and play_act. An explicit turnMedia overrides one turn." +
    FILE_WORDS,
  properties: {
    token: text,
    uploadId: text,
    appealToken: text,
    find: text,
    pictures: { type: "boolean" },
    sound: { type: "boolean" },
  },
  optional: ["uploadId", "appealToken", "find", "pictures", "sound"],
  async run(shared, args, context) {
    const { pictures, sound, token, uploadId, appealToken, find } = args;
    if (
      [uploadId, appealToken, find, pictures ?? sound].filter((one) => one !== undefined).length > 1
    )
      throw refuse("Ask one thing at a time.");
    if (pictures !== undefined || sound !== undefined) {
      return shared.required("runtime", "/v1/runtime/visitors/turn", token!, {
        scope: { version: 1, ...(await shared.authorizedScope(token!)) },
        turnMedia: "choices",
        pictures,
        sound,
      });
    }
    if (find !== undefined)
      return sharedRun("shared_media_search")(shared, { token, words: find }, context);
    if (appealToken !== undefined) {
      const { ok: _ok, ...appeal } = await shared.required(
        "runtime",
        "/v1/runtime/media/appeal",
        token!,
        { version: 1, ...(await shared.scopeOf(token!)), appealToken },
      );
      return appeal;
    }
    return sharedRun(args.uploadId === undefined ? "shared_media" : "shared_media_bring")(
      shared,
      args,
      context,
    );
  },
});
