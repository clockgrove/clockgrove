import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_media",
  description:
    "What you are bringing into this world, and what will happen to it: `notice` (who will see a photo or recording you bring, the services that check it and how to delete it, and its `version`), whether you `agreed` to it, and `tickets`, your latest upload tickets, newest first, each with its `ticketId`, `kind` and `state`: `checking`, `passed` (with its `item`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked just now). Only you see your tickets. The file itself never goes through here: it goes from you to the world's media desk.",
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
