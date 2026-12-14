import schema from "../../schemas/world-brief.schema.json" with { type: "json" };
import type { CommandSpec } from "../args.js";
import { succeed } from "../envelope.js";

export const capabilities: CommandSpec = {
  options: [],
  run: async () =>
    succeed({
      views: schema.properties.view.properties.camera.enum,
      confrontations: {
        kinds: schema.properties.confrontations.items.properties.kind.enum,
        mode: "turn-based",
        trigger: schema.properties.confrontations.items.properties.trigger.properties.kind.const,
        actions: ["wait", "act"],
        outcomes: ["win", "lose"],
      },
    }),
};
