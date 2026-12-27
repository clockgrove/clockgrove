import { accountAction } from "@clockgrove/domain";
import { VISITOR_SOUNDS } from "@clockgrove/kernel";
import { accepted, parsed } from "./accepted.js";
import { definePlayedAct } from "./played-acts.js";
import { kind, object, text, ticket } from "./schema.js";

export function registerPlayerActs() {
  definePlayedAct("game-account", {
    description:
      "Give the final account in question order, citing a notebook event for each answer.",
    properties: {
      gameId: text,
      ticket,
      answers: {
        type: "array",
        minItems: 1,
        maxItems: accountAction.shape.answers.toJSONSchema().maxItems!,
        items: object({ answer: text, citation: text }),
      },
    },
    optional: ["ticket"],
    run: (shared, { token, gameId, answers, ticket }) =>
      shared.act(
        String(token),
        "commons",
        { action: { kind: "game-account", gameId, answers } },
        typeof ticket === "string" ? ticket : undefined,
      ),
  });
  definePlayedAct("game-writing", {
    description: "Leave a line after an ending for later worlds from this pack.",
    properties: { gameId: text, text, ticket },
    optional: ["ticket"],
    async run(shared, { token, gameId, text, ticket }, { claim }) {
      const who = String(token);
      const scope = await shared.scopeOf(who);
      const response = await shared.send(
        "runtime",
        "/v1/runtime/private-worlds/carryover",
        who,
        { version: 1, ...scope, gameId, text, operation: claim?.operation },
        typeof ticket === "string" ? ticket : undefined,
      );
      if (response.status >= 500) {
        if (claim)
          return {
            outcome: {
              status: "pending",
              code: "writing-unknown",
              reason: "Repeat this writing with the same key to learn its outcome.",
            },
          };
        await accepted(response);
      }
      await claim?.held();
      const outcome = response.ok
        ? { status: "committed", text: "Writing left." }
        : shared.refused(response.status, await parsed(response));
      return shared.observed(who, scope, outcome);
    },
  });
  definePlayedAct("amount-clash", {
    description:
      "Send the two groups in a listed clash against each other. Repeat with confirm only after agreeing to the warning.",
    properties: { id: text, confirm: text },
    optional: ["confirm"],
    run: (shared, { token, id, confirm }) =>
      shared.act(String(token), "commons", {
        action: { kind: "amount-clash", id },
        ...(confirm !== undefined && { confirmCommandId: confirm }),
      }),
  });
  definePlayedAct("hide", {
    description: "Hide behind or under the named cover.",
    properties: { target: text },
    optional: [],
    run: (shared, { token, target }) =>
      shared.act(String(token), "sense", { action: { kind: "hide", target } }),
  });
  definePlayedAct("shove", {
    description: "Shove a resident here.",
    properties: { characterId: text },
    optional: [],
    run: (shared, { token, characterId }) => shared.act(String(token), "shove", { characterId }),
  });
  definePlayedAct("take-out", {
    description: "Take a thing out of a container.",
    properties: { objectId: text, containerId: text },
    optional: [],
    run: (shared, { token, objectId, containerId }) =>
      shared.act(String(token), "mobility", {
        action: { kind: "removeFromContainer", objectId, containerId },
      }),
  });
  definePlayedAct("sound", {
    description: "Make a sound, optionally directed at someone, a thing or an exit.",
    properties: {
      sound: kind(...Object.keys(VISITOR_SOUNDS)),
      at: {
        oneOf: [
          object({ kind: kind("persona"), personaId: text }),
          object({ kind: kind("character"), characterId: text }),
          object({ kind: kind("thing"), objectId: text }),
          object({ kind: kind("exit"), exit: text }),
        ],
      },
    },
    optional: ["at"],
    run: (shared, { token, sound, at }) =>
      shared.act(String(token), "sound", {
        action: { kind: sound, ...(at !== undefined && { at }) },
      }),
  });
}
