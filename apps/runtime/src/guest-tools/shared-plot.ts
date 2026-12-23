import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_plot",
  description:
    "Your open plot: the one you hold, or with `plotId` one you hold or help on. Returns its holder and helpers, the crop's stage, food and wetness, the water in its can and the food in its basket, and `report.lines`: what happened to it after `since` (simulation milliseconds; by default since you claimed it), latest 64.",
  properties: { token: text, plotId: text, since: text },
  optional: ["plotId", "since"],
  readOnly: true,
  run: async ({ scopeOf, required }, { token, plotId, since }) => {
    const scope = await scopeOf(token!);
    const { ok: _ok, ...plot } = await required("runtime", "/v1/runtime/visitors/plot", token, {
      scope: { version: 1, ...scope },
      ...(plotId !== undefined && { plotId }),
      ...(since !== undefined && { since }),
    });
    return plot;
  },
});
