import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool<{ token: string; eventIds: string[] }>({
  name: "shared_open",
  description:
    "Pass an item's eventIds to read the events you perceived and their recorded causes without consuming new items.",
  properties: { token: text, eventIds: { type: "array", items: text, minItems: 1 } },
  run: async ({ scopeOf, observe }, { token, eventIds }) => {
    const scope = await scopeOf(token);
    const { events } = await observe(GUEST_PERCEPTIONS_ROUTE, token, scope, { eventIds });
    return { events };
  },
  readOnly: true,
});
