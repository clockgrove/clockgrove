import { type LivingInputs, livingAnswers } from "@clockgrove/contracts/client";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { GUEST_JOIN_ROUTE } from "../guest-shared.js";
import { tell } from "./play.js";
import { inWorld, playerWorlds } from "./player-worlds.js";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, type Fields, message, object, text } from "./schema.js";
import { join } from "./shared-join.js";
import { SharedRefusal } from "./shared-play.js";

defineGuestTool({
  names: ["make_pass", "use_pass"],
  register({ server, fail, call, shared, member }) {
    if (!member)
      server.registerTool(
        "make_pass",
        {
          description:
            "Make a pass: a few words that let this player go on in another app as the same visitor. Returns {pass, expiresAt}. Show the words to this player alone and never say them in the world: whoever has them plays as this player. They work once, for ten minutes, and a new pass replaces the last. In a shared world you can sign in and use these words with use_pass to keep playing as the same person. Whoever signs in with the words keeps this person. That ends guest access here.",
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
        description: member
          ? "Use the words from make_pass to keep playing as that guest in this shared world with your signed-in account. Do this before joining as someone new. The guest’s tokens stop working here. Returns the destination token and look."
          : "Go on as the same visitor with the pass this player was given in another app, instead of play_join. Returns what play_join returns, with a new token. The other app's token keeps working; pass endOld true only when the player asks to end it." +
            FILE_WORDS,
        inputSchema: fromJsonSchema({
          ...object(member ? { pass: text } : { pass: text, endOld: { type: "boolean" } }),
          required: ["pass"],
        }),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async (args) => {
        const response = member
          ? await member.claimPass((args as LivingInputs["use_pass"]).pass)
          : await call("/carry-on", undefined, {
              method: "POST",
              body: JSON.stringify(args as LivingInputs["use_pass"]),
            });
        try {
          return await answer(response, async (body) =>
            arrive(member ? await member.bind(body.scope as Fields) : String(body.token)),
          );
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
          ...((error === "personal-details" || error === "abuse") && {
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

    async function signedInLook(token: string) {
      const scope = await shared.authorizedScope(token);
      const { personaId } = await shared.required("runtime", GUEST_JOIN_ROUTE, token, scope);
      const look = await shared.lookAt(token, scope);
      return { token, personaId, look, narrator: look.narrator ?? null };
    }

    /** The shared space as the pass's visitor. The pass is used, so any refusal carries the token. */
    async function arrive(token: string) {
      try {
        const context = { shared, ...(member && { member }) };
        const scope = await shared.authorizedScope(token);
        const world = (await playerWorlds(context, token)).find(
          (entry) => entry.worldId === scope.worldId,
        );
        if (world && world.spaceId !== scope.spaceId)
          token = await inWorld(context, token, { world });
        // Signing in did not move the visitor. A visitor.join would re-enter
        // the world, changing the stay and what other players perceive.
        const joined = member
          ? await signedInLook(token)
          : await join(shared, { passToken: token });
        return livingAnswers.use_pass(await tell(shared, token, joined, true), "use_pass");
      } catch (error) {
        if (error instanceof SharedRefusal) throw new SharedRefusal({ ...error.body, token });
        throw error;
      }
    }
  },
});
