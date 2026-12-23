import { kind, text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool<{ token: string; kind: "photo" | "sound"; agree?: string }>({
  name: "shared_media_page",
  description:
    "A link to a one-time upload page for one photo (`kind: photo`) or recording (`kind: sound`), for when your app can't send a file: open `pageUrl` in a browser or on your phone, where the page says where the file goes and who will see it, and send one file or make one on the spot. The link works once, only for you, and runs out after `expiresInS` seconds. Then ask `shared_media_bring` with its `ticketId` to bring the file into this world once it has passed. Before your first link, read `notice` from `shared_media` and pass its `version` as `agree` to say yes to it.",
  properties: {
    token: text,
    kind: kind("photo", "sound"),
    agree: {
      type: "string",
      pattern: "^[0-9a-f]{64}$",
      description: "The `version` of the notice `shared_media` shows, to say yes to it first.",
    },
  },
  optional: ["agree"],
  run: async ({ scopeOf, required }, { token, kind, agree }) => {
    const scope = await scopeOf(token);
    const media = (route: string, extra: Record<string, unknown>) =>
      required("runtime", `/v1/runtime/media/${route}`, token, { version: 1, ...scope, ...extra });
    if (agree !== undefined) await media("consent", { agree });
    const { ticketId, pageUrl, expiresInS } = await media("ticket", { kind });
    return { ticketId, pageUrl, expiresInS };
  },
});
