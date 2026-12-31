import { type LivingInputs, livingAnswers } from "@clockgrove/contracts/client";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { tell } from "./play.js";
import { inWorld, playerWorlds } from "./player-worlds.js";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, type Fields, message, object, text } from "./schema.js";
import { join } from "./shared-join.js";
import { SharedRefusal } from "./shared-play.js";

defineGuestTool({
  names: ["make_pass", "use_pass"],
  register({ server, fail, call, shared }) {
    server.registerTool(
      "make_pass",
      {
        description:
          "Make a pass: a few words that let this player go on in another app as the same visitor. Returns {pass, expiresAt}. Show the words to this player alone and never say them in the world: whoever has them plays as this player. They work once, for ten minutes, and a new pass replaces the last. Your token keeps working.",
        inputSchema: fromJsonSchema({ ...object({ token: text }), required: ["token"] }),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async (args) => {
        const { token } = args as LivingInputs["make_pass"];
        return answer(await call("/passes", token, { method: "POST", body: "{}" }), (pass) =>
          livingAnswers.make_pass(pass, "make_pass"),
        );
      },
    );
    server.registerTool(
      "use_pass",
      {
        description:
          "Go on as the same visitor with the pass this player was given in another app, instead of play_join. Returns what play_join returns, with a new token. The other app's token keeps working; pass endOld true only when the player asks to end it." +
          FILE_WORDS,
        inputSchema: fromJsonSchema({
          ...object({ pass: text, endOld: { type: "boolean" } }),
          required: ["pass"],
        }),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async (args) => {
        const response = await call("/carry-on", undefined, {
          method: "POST",
          body: JSON.stringify(args as LivingInputs["use_pass"]),
        });
        try {
          return await answer(response, (body) => arrive(String(body.token)));
        } catch (error) {
          if (!(error instanceof SharedRefusal)) throw error;
          const refusal = JSON.stringify(error.body);
          fail(refusal);
          return { content: [{ type: "text" as const, text: refusal }], isError: true };
        }
      },
    );

    async function answer(response: Response, pick: (body: Fields) => Fields | Promise<Fields>) {
      const raw = await response.text();
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {}
      const value = message(body);
      if (!response.ok || value === undefined) {
        const error = typeof value?.error === "string" ? value.error : body;
        const category = typeof value?.category === "string" ? value.category : undefined;
        const reason = typeof value?.reason === "string" ? value.reason : undefined;
        const text = JSON.stringify({
          ok: false,
          status: response.status,
          error,
          ...(category !== undefined && { category }),
          ...(reason !== undefined && { reason }),
          ...(error === "personal-details" && {
            outcome: value?.outcome,
            kinds: value?.kinds,
            ...(typeof value?.confirmation === "string" && { confirmation: value.confirmation }),
            correction: value?.correction,
          }),
        });
        fail(text);
        return { content: [{ type: "text" as const, text }], isError: true };
      }
      const result = await pick(value);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }

    /** The shared space as the pass's visitor. The pass is used, so any refusal carries the token. */
    async function arrive(token: string) {
      try {
        const context = { shared };
        const scope = await shared.authorizedScope(token);
        const world = (await playerWorlds(context, token)).find(
          (entry) => entry.worldId === scope.worldId,
        );
        if (world && world.spaceId !== scope.spaceId)
          token = await inWorld(context, token, { world });
        const joined = await join(shared, { passToken: token });
        return livingAnswers.use_pass(await tell(shared, token, joined, true), "use_pass");
      } catch (error) {
        if (error instanceof SharedRefusal) throw new SharedRefusal({ ...error.body, token });
        throw error;
      }
    }
  },
});
