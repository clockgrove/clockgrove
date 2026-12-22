import { fromJsonSchema } from "@modelcontextprotocol/server";
import { EditionRefusedError } from "../gazette.js";
import { defineGuestTool } from "./registry.js";
import { object } from "./schema.js";

defineGuestTool({
  names: ["gazette"],
  register: ({ server, fail, gazette }) =>
    server.registerTool(
      "gazette",
      {
        description:
          "The world's paper for a finished in-world day: the paper's name and masthead, the day, and its lead items in ranked order from that day's public feed, each with text, eventIds and names for the people and places in it. Write short headlines and stories from these items only, in the world's narrator style, and add no fact. Pass an item's eventIds to the why tools (shared_open). A day that has not finished is refused with a reason.",
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema(
          object({ day: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }),
        ),
      },
      async (args) => {
        const refused = (fields: Record<string, unknown>) => {
          const text = JSON.stringify({ ok: false, ...fields });
          fail(text);
          return { content: [{ type: "text" as const, text }], isError: true };
        };
        try {
          const edition = await gazette(BigInt((args as { day: number }).day));
          if (edition === undefined) return refused({ status: 503, error: "gazette-unavailable" });
          return {
            content: [{ type: "text" as const, text: JSON.stringify(edition) }],
            structuredContent: { ...edition },
          };
        } catch (error) {
          if (!(error instanceof EditionRefusedError)) throw error;
          return refused({ status: 409, error: error.code, reason: error.reason });
        }
      },
    ),
});
