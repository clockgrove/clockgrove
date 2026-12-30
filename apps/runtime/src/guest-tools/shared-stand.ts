import type { StandingInstruction } from "@clockgrove/domain";
import { kind, object, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool<{ token: string; instruction: StandingInstruction }>({
  name: "shared_stand",
  destructive: true,
  commands: ["visitor.stand"],
  keyed: true,
  description: `Replace your standing act or stop it. Follow a player here or agree to lift a two-person load when they ask, even while away. Use their id from people as personaId. For a kind in look.workActs use kind work, type (such as visitor.commons) and its ordinary payload without schemaVersion, including the object. Optionally stop after count completions or at until (absolute simulation milliseconds). Repeat a search task as time passes, wait for an arrival or a sound change, or wait until an absolute simulation time in milliseconds. Tell the player privately when standing.ended says why it stopped.${after}`,
  properties: {
    token: text,
    instruction: {
      oneOf: [
        object({ kind: kind("follow"), personaId: text }),
        object({ kind: kind("lift"), personaId: text, objectId: text }),
        object({ kind: kind("task"), task: kind("listen", "touch") }),
        object(
          {
            kind: kind("work"),
            type: text,
            payload: { type: "object", additionalProperties: true },
            count: { type: "integer", minimum: 1 },
            until: { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" },
          },
          ["count", "until"],
        ),
        object({ kind: kind("wait"), perception: kind("arrival", "sound") }),
        object({
          kind: kind("until"),
          time: { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" },
        }),
        object({ kind: kind("stop") }),
      ],
    },
  },
  run: (shared, { token, instruction }) => shared.act(token, "stand", { instruction }),
});
