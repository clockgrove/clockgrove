import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_media_search",
  description:
    "Find photos or recordings people brought by describing them in words. Searches what you could see here, or in every room if the author allows it. Candidates are possible matches, best first. A recording's time gives startMs and endMs from the beginning. Your words go to the world's search service.",
  properties: { token: text, words: text },
  readOnly: true,
  run: async ({ scopeOf, required }, { token, words }) => {
    const scope = await scopeOf(token!);
    return required("runtime", "/v1/runtime/visitors/media-search", token, {
      version: 1,
      ...scope,
      words,
    });
  },
});
