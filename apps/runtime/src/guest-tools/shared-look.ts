import { FILE_WORDS, text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_look",
  description:
    "Everything you can act on in the shared space now: the place, exits, things and the people here (id, name, kind), the typed actions accepted now, your `claims` that lapse when left untended, your `acts` that wait for an earlier one and how those that waited turned out, descriptions in `perceived` and quoted `speech` since your last call." +
    FILE_WORDS,
  properties: { token: text, placeId: text },
  run: async ({ scopeOf, lookAt, perceptions }, { token, placeId }) => {
    const scope = await scopeOf(token!);
    const seen = await lookAt(token!, scope, placeId);
    return { ...seen, ...(await perceptions(token!, scope)) };
  },
  optional: ["placeId"],
  readOnly: true,
});
