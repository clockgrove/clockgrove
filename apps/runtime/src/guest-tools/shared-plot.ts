import { text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_plot",
  description:
    "Your open plot: the one you hold, or with `plotId` one you hold or help on. Holding none and naming none, returns `plot: null`, `open`: each open plot's `id`, `name`, `placeId` and whether it is `free` to claim, `growers`: the plots growers tend, and your `offers`. With `plotId` one of those where you are, returns its crop and `report.lines`, what was done to it today. For your own, returns its holder and helpers, the crop's stage, food and wetness, the water in its can, the food in its basket, the `seeds` in its store and whether it is `fallow` (cleared, ready to plant), its `claim` when one left untended lapses: when (`lapsesAt`) and the acts that count as `tending`, and `report.lines`: what happened to it after `since` (simulation milliseconds; by default since you claimed it), latest 64, `sources`: the wells and barrels you see while you are where it grows, each with its `water`, to fill its can from, and `offers`: the open trades you made or were offered, by a visitor or a grower. A grower answers yours when it next looks round in its working day; `report.lines` tells you.",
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
