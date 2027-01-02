import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { definePlayTool, refuse } from "./play.js";
import { careWords, defineCare, unavailableCare } from "./play-care.js";
import { definePlayedAct, playedActs } from "./played-acts.js";
import { registerPlayerActs } from "./player-acts.js";
import { kind, OPENS, object, text, ticket } from "./schema.js";
import { COMMONS, listedHelp, listedPlay } from "./shared-commons.js";
import { sharedRetry } from "./shared-retry.js";

for (const kind of ["light", "extinguish"])
  definePlayedAct(kind, {
    description: kind === "light" ? "Light a light source." : "Put out a light source.",
    properties: { target: text },
    optional: [],
    run: (shared, { token, target }) =>
      shared.act(String(token), "sense", { action: { kind, target } }),
  });

for (const [kind, description] of [
  ["listen", "Listen for sounds here."],
  ["touch", "Feel for things here."],
  ["smell", "Smell for things here."],
  ["taste", "Taste for things here."],
] as const)
  definePlayedAct(kind, {
    description,
    properties: {},
    optional: [],
    run: (shared, { token }) => shared.act(String(token), "sense", { action: { kind } }),
  });
definePlayedAct("put", {
  description: "Put a thing you hold into a container.",
  properties: { objectId: text, containerId: text, confirm: text },
  optional: ["confirm"],
  run: (shared, { token, objectId, containerId, confirm }) =>
    shared.act(String(token), "mobility", {
      action: { kind: "placeInContainer", objectId, containerId },
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});

for (const name of ["fasten", "unfasten", "force"]) {
  definePlayedAct(name, {
    description:
      name === "force"
        ? "Force a way or thing, optionally with a pry tool."
        : name === "fasten"
          ? "Fasten a way or thing, with its word when a word fastens it."
          : "Unfasten a way or thing.",
    properties: {
      target: text,
      ...(name === "force" && { toolId: text }),
      ...(name === "fasten" && { word: { ...text, maxLength: 512 } }),
    },
    optional: name === "force" ? ["toolId"] : name === "fasten" ? ["word"] : [],
    run: (shared, { token, ...fields }) => shared.act(String(token), name, fields),
  });
}
definePlayedAct("brace", {
  description: "Brace an exit with a thing you hold or a carrier here.",
  properties: { objectId: text, exit: text, confirm: text },
  optional: ["confirm"],
  run: (shared, { token, confirm, ...fields }) =>
    shared.act(String(token), "brace", {
      ...fields,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});
definePlayedAct("bar", {
  description: "Bar a container or closed thing (targetId) with a rigid object (objectId).",
  properties: { objectId: text, targetId: text, confirm: text },
  optional: ["confirm"],
  run: (shared, { token, confirm, ...fields }) =>
    shared.act(String(token), "bar", {
      ...fields,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});
definePlayedAct("strike", {
  description:
    "Strike a player with a held tool where agreed harm is allowed. Use the player's id from the people in your look as targetId.",
  properties: { toolId: text, targetId: text, confirm: text },
  optional: ["confirm"],
  run: (shared, { token, toolId, targetId, confirm }) =>
    shared.act(String(token), "use", {
      action: { kind: "strike", toolId, targetId },
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});
for (const name of ["hit", "mend"]) {
  definePlayedAct(name, {
    description:
      (name === "hit"
        ? "Hit a thing with a tool you hold."
        : "Mend a thing with a held tool and matching material.") +
      " Only after agreeing to a warning, repeat with its confirm.",
    properties: {
      toolId: text,
      targetId: text,
      ...(name === "mend" && { materialId: text }),
      confirm: text,
    },
    optional: ["confirm"],
    run: (shared, { token, confirm, ...fields }) =>
      shared.act(String(token), "use", {
        action: { kind: name, ...fields },
        ...(confirm !== undefined && { confirmCommandId: confirm }),
      }),
  });
}

definePlayedAct("restore", {
  description:
    "Starter or world owner only. Preview returning a broken, burned or fallen thing by targetId. Only after agreement repeat with confirm.",
  properties: { targetId: text, confirm: text },
  optional: ["confirm"],
  run: (shared, { token, targetId, confirm }) =>
    shared.act(String(token), "use", {
      action: { kind: "restore", targetId },
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});
defineCare();
registerPlayerActs();

const actNames = [...playedActs.keys(), "shove"];
function actSchema(name: string, features?: ReadonlySet<string>) {
  const { description, properties, optional } = playedActs.get(name)!;
  const { token: _token, ...fields } = properties;
  if (features && fields.help) fields.help = listedHelp(features);
  return {
    ...(object({ kind: kind(name), ...fields }, optional) as object),
    ...(description !== undefined && { description: description }),
  } as JsonSchemaType;
}
export const actSchemas = [...playedActs.keys()].map((name) => actSchema(name));

// The two shove targets are mutually exclusive, with one dispatch by kind.
actSchemas.push(object({ kind: kind("shove"), objectId: text }));
definePlayTool({
  name: "play_act",
  discover(features, description, properties) {
    const { allows, description: shared } = listedPlay(features);
    return {
      description: description.replace(COMMONS + " ", () => (shared ? shared + " " : "")),
      properties: {
        ...properties,
        action: {
          oneOf: actSchemas.flatMap((schema, i) => {
            const name = actNames[i]!;
            if (!allows(name)) return [];
            if (name !== "accept" && name !== "decline") return [schema];
            return [actSchema(name, features)];
          }),
        },
      },
    };
  },
  destructive: true,
  commands: [
    "visitor.care",
    "visitor.sense",
    "visitor.shove",
    "visitor.sound",
    "visitor.mobility",
    "visitor.fasten",
    "visitor.unfasten",
    "visitor.force",
    "visitor.brace",
    "visitor.bar",
  ],
  keyed: true,
  opens: true,
  turns: true,
  description: `Send the player's exact words or one action as data. For several acts in words, play up to eight in order. Report each numbered results entry and any untried words. Stop at the first outcome other than committed or waiting (stoppedAt). Each AI pick uses the choices left by the preceding act and identifies any next act in the same call. What the player says, asks or tells someone stays one act. A unique phrase from look.care, look.useChoices or look.holdChoices runs directly. With words, toolId or targetId from a look limits the choice to strikes using that tool or on that target. Pass both to fix the pair. action: send a complete choice from \`may.act\` unchanged, or fill a form from optional \`may.inputs\` with the player's choices. Optional \`may.refused\` lists senses to try for an authored refusal. Pass either words or action. Use the list to choose and check an act. As a storyteller, do not read out a use the player hasn't thought of unless they ask for help. For confirmation-required, explain the reason. Only on their yes repeat the action with its confirm, or send the original words with confirm beside them to resume at the warning. Retry with the same key to avoid repeating completed acts. ${COMMONS} Returns the outcome (the world's receipt, or its refusal with code and reason), the new look, and what the player perceived since your last call. A \`waiting\` outcome is for an act that starts once an earlier one ends: it is done then, once, so never send it again; \`look.acts\` says how its \`id\` turned out. A \`pending\` outcome was not answered: pass its retry alone to ask again, or a talk's words again with its talkId; the world acts at most once. If the outcome has a \`referral\`, give the player its text and resource first and in full: it is help for them, outside the story. After an abuse refusal, give the reason and use its correction as ticket only if the player disputes it. After a personal-details refusal, tell the player what it says and send nothing more, unless they choose to share the detail or say the refusal was wrong: then send the same again with its confirmation or correction as ticket.${OPENS}`,
  properties: {
    token: text,
    words: text,
    action: { oneOf: actSchemas },
    toolId: text,
    targetId: text,
    confirm: text,
    retry: text,
    ticket,
  },
  optional: ["words", "action", "toolId", "targetId", "confirm", "retry", "ticket"],
  async run(shared, { token, words, action, toolId, targetId, confirm, retry }, context) {
    if ([words, action, retry].filter((given) => given !== undefined).length !== 1)
      throw refuse("Pass words, an action or a retry: one of them.");
    if (confirm !== undefined && words === undefined)
      throw refuse("Pass confirm beside words, or inside the action it confirms.");
    if (toolId !== undefined || targetId !== undefined) {
      if (words === undefined) throw refuse("Pass toolId or targetId only with words.");
      return shared.act(token, "referee", {
        action: words,
        onlyNamed: true,
        ...(toolId !== undefined && { toolId }),
        ...(targetId !== undefined && { targetId }),
        ...(confirm !== undefined && { confirmCommandId: confirm }),
      });
    }
    if (retry !== undefined) return sharedRetry(shared, token, retry, context.member?.subject);
    const unavailable = action && (await unavailableCare(shared, token, action));
    if (unavailable) return unavailable;
    const choice = action ??
      (words
        ? confirm === undefined
          ? await careWords(shared, token, words)
          : undefined
        : undefined) ?? {
        kind: "attempt",
        text: words,
        ...(confirm !== undefined && { confirm }),
      };
    const { kind: name, ...fields } = choice;
    if (typeof name !== "string") throw refuse("Unknown act.");
    const act = playedActs.get(name);
    if (act === undefined) throw refuse("That is not an act this world knows.");
    return act.run(shared, { ...fields, token }, context);
  },
});
