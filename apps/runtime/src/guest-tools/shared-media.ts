import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_media",
  description:
    "What you are bringing into this world, and what will happen to it: `notice` (who will see a photo or recording you bring, the services that check it and how to delete it, and its `version`), whether you `agreed` to it, and `uploads`, what you sent lately, newest first, each with its `uploadId`, `kind` and `state`: `checking`, `passed` (with its `item`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked just now). Only you see your uploads. You send a file yourself, signed in, from an app that offers it; nobody can send one for you by a link.",
  properties: { token: text },
  readOnly: true,
  run: async ({ scopeOf, required }, { token }) => {
    const scope = await scopeOf(token!);
    const { ok: _ok, ...status } = await required("runtime", "/v1/runtime/media/status", token, {
      version: 1,
      ...scope,
    });
    return status;
  },
});
