import type { GuestFamily } from "../family.js";
import { kind } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    plots: true;
  }
}

export const plotsGuestFamily: GuestFamily<"plots"> = {
  id: "plots",
  commons: {
    actions: {
      "plot-claim": { order: 100, fields: ["plotId"] },
      "plot-release": { order: 105, fields: ["plotId"] },
      "plot-allow": { order: 110, fields: ["plotId", "personaId", "uses"] },
      "plot-water": { order: 120, fields: ["plotId", "quantity"] },
      "plot-harvest": { order: 130, fields: ["plotId", "quantity"] },
      "plot-clear": { order: 140, fields: ["plotId"] },
      "plot-plant": { order: 150, fields: ["plotId"] },
      "plot-fill": { order: 160, fields: ["plotId", "sourceObjectId"] },
    },
    schemas: {
      uses: { type: "array", items: kind("clear", "harvest", "plant", "water") },
      quantity: { type: "integer", minimum: 1 },
    },
    description: {
      order: 20,
      text: ", or farm an open plot (`shared_plot` lists their ids while you hold none): claim it, give it up (`plot-release`), water it from its can, harvest into its basket (which also yields seed), clear it once its crop is spent, plant it again from its seed, fill its can from a well or barrel (`sourceObjectId`, listed by `shared_plot`), and allow a neighbour or a willing grower (`personaId`, either's id) to clear, harvest, plant or water it",
    },
  },
};
