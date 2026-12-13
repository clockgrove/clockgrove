import schema from "../../schemas/world-brief.schema.json" with { type: "json" };
import type { CommandSpec } from "../args.js";
import { succeed } from "../envelope.js";

export const capabilities: CommandSpec = {
  options: [],
  run: async () => succeed({ views: schema.properties.view.properties.camera.enum }),
};
