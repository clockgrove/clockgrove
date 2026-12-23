import { fromJsonSchema } from "@modelcontextprotocol/server";
import { seated, visitorName } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { object } from "./schema.js";

defineGuestTool({
  names: ["start_game"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "start_game",
      {
        description:
          "Start a new private game as a guest. Returns gameId and token (pass both to every later call), the world's opening and goal when it has them, the first answer, howTo and playable suggestions.",
        inputSchema: fromJsonSchema({ ...object({ name: visitorName }), required: [] }),
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const { name } = args as { name?: string };
        const body = JSON.stringify(name === undefined ? {} : { name });
        return answer(await call("", undefined, { method: "POST", body }), seated(call));
      },
    ),
});
