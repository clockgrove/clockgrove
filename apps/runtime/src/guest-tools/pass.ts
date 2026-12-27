import { fromJsonSchema } from "@modelcontextprotocol/server";

import { defineGuestTool } from "./registry.js";
import { type Fields, object, text } from "./schema.js";
import { join } from "./shared-join.js";
import { SharedRefusal } from "./shared-play.js";

defineGuestTool({
  names: ["make_pass", "use_pass"],
  register({ server, fail, shared }) {
    server.registerTool(
      "make_pass",
      {
        description:
          "Make a pass: a few words that let this player go on in another app as the same visitor. Returns {pass, expiresAt}. Show the words to this player alone and never say them in the world: whoever has them plays as this player. They work once, for ten minutes, and a new pass replaces the last. Your token keeps working.",
        inputSchema: fromJsonSchema(object({ token: text })),
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const { token } = args as { token: string };
        return answer(shared.required("games", "/v1/private-games/passes", token, {}));
      },
    );
    server.registerTool(
      "use_pass",
      {
        description:
          "Go on as the same visitor with the pass this player was given in another app, instead of play_join. Returns what play_join returns, with a new token. The other app's token keeps working; pass endOld true only when the player asks to end it.",
        inputSchema: fromJsonSchema({
          ...object({ pass: text, endOld: { type: "boolean" } }),
          required: ["pass"],
        }),
        annotations: { readOnlyHint: false },
      },
      async (args) =>
        answer(
          shared
            .required("games", "/v1/private-games/carry-on", undefined, args)
            .then((body) => arrive(String(body.token))),
        ),
    );

    async function answer(pending: Promise<Fields>) {
      try {
        const result = await pending;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        if (!(error instanceof SharedRefusal)) throw error;
        const refusal = JSON.stringify(error.body);
        fail(refusal);
        return { content: [{ type: "text" as const, text: refusal }], isError: true };
      }
    }

    /** The shared space as the pass's visitor. The pass is used, so any refusal carries the token. */
    async function arrive(token: string) {
      try {
        return await join(shared, token);
      } catch (error) {
        if (error instanceof SharedRefusal) throw new SharedRefusal({ ...error.body, token });
        throw error;
      }
    }
  },
});
