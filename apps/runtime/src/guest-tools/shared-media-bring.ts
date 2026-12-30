import { FILE_WORDS, text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_media_bring",
  description:
    "Says where a file you sent to this world stands: `upload.state` is `checking` (not checked yet: ask again in a moment), `passed` (it is yours to bring in with `shared_bring`: `upload.item`, with its `words` and what was `kept`, `file` or only `words`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked; `outcome` says why). Only your own uploads; asking again answers the same." +
    FILE_WORDS,
  properties: { token: text, uploadId: text },
  run: async ({ scopeOf, required }, { token, uploadId }) => {
    const scope = await scopeOf(token!);
    const { ok: _ok, ...answer } = await required("runtime", "/v1/runtime/media/collect", token, {
      version: 1,
      ...scope,
      uploadId,
    });
    return answer;
  },
});
