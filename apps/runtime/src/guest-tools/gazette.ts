import { fromJsonSchema } from "@modelcontextprotocol/server";
import { answerFromPaper, paperDay } from "./paper.js";
import { defineGuestTool } from "./registry.js";
import { object } from "./schema.js";

defineGuestTool({
  names: ["gazette"],
  register: ({ server, fail, gazette }) =>
    server.registerTool(
      "gazette",
      {
        description:
          "The world's paper for a finished in-world day: the paper's name and masthead, the day, and its lead items in ranked order from that day's public feed, each with text, eventIds and names for the people and places in it. Write short headlines and stories from these items only, in the world's narrator style, and add no fact. Pass an item's eventIds with this day to the why tools (why, shared_open). A day that has not finished is refused with a reason.",
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema(object({ day: paperDay })),
      },
      async (args) => answerFromPaper(fail, () => gazette(BigInt((args as { day: number }).day))),
    ),
});
