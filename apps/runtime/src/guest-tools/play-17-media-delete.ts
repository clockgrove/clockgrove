import { deletionReceipt } from "../player-history.js";
import { definePlayTool, tell } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { text } from "./schema.js";

const uuid = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;

definePlayTool({
  name: "play_media_delete",
  destructive: true,
  description:
    "Really deletes a photo or recording the player brought (the world's owner may delete anyone's): the world deletes the file and its words, characters forget it, and the thing leaves the world. Name it by `thingId`, the thing in the world, or by `item`, the upload’s item id, for one never brought in, or by `uploadId`, for a file sent and never heard the end of. `thing` is `withdrawn` once it left the world, `elsewhere` when it stands in another place (delete it from there too), or `standing` when the world couldn't take it out just now (ask again). It can't undo copies in the player's own messages or saved by anyone who opened it, a line a character has already said about it, or this chat until it ends.",
  properties: { token: text, thingId: text, item: uuid, uploadId: uuid },
  optional: ["thingId", "item", "uploadId"],
  // Reading time and available actions for this receipt does not count as play.
  tell: (shared, token, result, fresh) => tell(shared, token, result, fresh, deletionReceipt),
  run: sharedRun("shared_media_delete"),
});
