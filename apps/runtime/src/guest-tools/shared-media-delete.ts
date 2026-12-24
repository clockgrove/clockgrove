import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_media_delete",
  description:
    "Really deletes a photo or recording you brought (the world's owner may delete anyone's): the media desk erases the file, the world erases its words, characters forget it, and the thing leaves the world. Name it by `thingId`, the thing in the world, or by `item`, the desk's item id, for one you never brought in. `thing` is `withdrawn` once it left the world, `elsewhere` when it stands in another place (delete it from there too), or `standing` when the world couldn't take it out just now (ask again). It can't undo copies in your own messages or saved by you or anyone who opened it, a line a character has already said about it, or this chat until it ends.",
  properties: { token: text, thingId: text, item: { type: "string", pattern: "^[0-9a-f-]{36}$" } },
  optional: ["thingId", "item"],
  run: async ({ scopeOf, required }, { token, thingId, item }) => {
    const scope = await scopeOf(token!);
    const { ok: _ok, ...answer } = await required("runtime", "/v1/runtime/media/erase", token, {
      version: 1,
      ...scope,
      ...(thingId === undefined ? { item } : { thing: thingId }),
    });
    return answer;
  },
});
