import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_wait",
  act: true,
  description: `Wait, doing nothing. The look's \`acts\` say how your acts that waited turned out.${after}`,
  properties: { token: text, placeId: text },
  run: async ({ scopeOf, observed, lookAt, perceptions }, { token, placeId }) => {
    const scope = await scopeOf(token!);
    const outcome = { status: "waited" };
    if (placeId === undefined) return observed(token!, scope, outcome);
    const look = await lookAt(token!, scope, placeId);
    return { outcome, look, ...(await perceptions(token!, scope, look)) };
  },
  optional: ["placeId"],
});
