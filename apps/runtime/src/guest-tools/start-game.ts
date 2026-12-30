import { fromJsonSchema } from "@modelcontextprotocol/server";
import { seated, visitorName } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, object } from "./schema.js";

const agree = {
  type: "array",
  items: { type: "string", const: "harm" },
  description:
    "What the player has agreed to. A world where bodies can be harmed starts only with harm agreed: ask the player first.",
} as const;

defineGuestTool({
  names: ["start_game"],
  register: ({ server, call, program, answer }) =>
    server.registerTool(
      "start_game",
      {
        description:
          "Start a new private game as a guest. Returns gameId and token (pass both to every later call), the world's opening and goal when it has them, the first answer, howTo and playable suggestions." +
          FILE_WORDS,
        inputSchema: fromJsonSchema({
          ...object({ name: visitorName, ...(program && { agree }) }),
          required: [],
        }),
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const body = JSON.stringify(args);
        const started = program
          ? program.start(body)
          : call("", undefined, { method: "POST", body });
        return answer(await started, seated(call));
      },
    ),
});
