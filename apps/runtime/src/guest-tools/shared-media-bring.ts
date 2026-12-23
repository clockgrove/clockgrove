import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_media_bring",
  description:
    "Brings into this world the file you sent through the upload page of `shared_media_page`, once the media desk has passed it, and says where it stands: `ticket.state` is `checking` (not sent or not checked yet: ask again in a moment), `passed` (it is in the world: `ticket.item`, with its `words` and what was `kept`, `file` or only `words`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked, or the link ran out: `outcome` `expired`). Only your own tickets; asking again answers the same.",
  properties: { token: text, ticketId: text },
  run: async ({ scopeOf, required }, { token, ticketId }) => {
    const scope = await scopeOf(token!);
    const { ok: _ok, ...answer } = await required("runtime", "/v1/runtime/media/collect", token, {
      version: 1,
      ...scope,
      ticketId,
    });
    return answer;
  },
});
