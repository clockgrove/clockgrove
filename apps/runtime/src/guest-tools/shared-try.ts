import { checkActFields } from "./play.js";
import { type Fields, kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

/** The ordinary command each act is, with the fields it takes. */
function attempt(
  fields: readonly string[],
  command: (args: Record<string, string>) => readonly [string, Fields],
) {
  return { fields, command };
}

const ACTS: Readonly<Record<string, ReturnType<typeof attempt>>> = {
  go: attempt(["exit"], ({ exit }) => ["visitor.move", { exit }]),
  use: attempt(["thingId", "targetId", "use"], ({ thingId, targetId, use }) => [
    "visitor.use",
    { toolId: thingId, targetId, use },
  ]),
  pickup: attempt(["thingId"], ({ thingId }) => [
    "visitor.mobility",
    { action: { kind: "pickup", objectId: thingId } },
  ]),
  drop: attempt(["thingId"], ({ thingId }) => [
    "visitor.mobility",
    { action: { kind: "drop", objectId: thingId } },
  ]),
  put: attempt(["thingId", "targetId"], ({ thingId, targetId }) => [
    "visitor.mobility",
    { action: { kind: "placeInContainer", objectId: thingId, containerId: targetId } },
  ]),
  listen: attempt([], () => ["visitor.sense", { action: { kind: "listen" } }]),
  touch: attempt([], () => ["visitor.sense", { action: { kind: "touch" } }]),
  light: attempt(["thingId"], ({ thingId }) => [
    "visitor.sense",
    { action: { kind: "light", target: thingId } },
  ]),
  extinguish: attempt(["thingId"], ({ thingId }) => [
    "visitor.sense",
    { action: { kind: "extinguish", target: thingId } },
  ]),
};

defineSharedTool({
  name: "shared_try",
  destructive: true,
  commands: ["visitor.try"],
  keyed: true,
  description: `For an app that runs a test of skill with its player: report how the player's own try at an act went (\`result\`), in a game (\`gameId\`) whose \`tests\` in \`shared_games\` cover that act. Ask first with result preview to see the stakes for each result without acting. Never judge or make up a result; without such an app, send the act itself. The world decides the act first, then \`outcome.skill\` says what the result caused. \`go\` takes \`exit\`; \`use\` takes \`thingId\`, \`targetId\` and \`use\`; \`put\` takes \`thingId\` and the container as \`targetId\`; \`listen\` and \`touch\` take nothing; the rest take \`thingId\`. \`confirm\` repeats a warned act.${after}`,
  properties: {
    token: text,
    gameId: text,
    result: kind("good", "fair", "poor", "preview"),
    act: kind(...Object.keys(ACTS)),
    exit: text,
    thingId: text,
    targetId: text,
    use: kind("strike", "pry", "open", "consume"),
    confirm: text,
  },
  optional: ["exit", "thingId", "targetId", "use", "confirm"],
  run(shared, { token, gameId, result, act, confirm, ...args }) {
    const { fields, command } = ACTS[act!]!;
    checkActFields(act!, args, fields);
    const [type, action] = command(args);
    return shared.act(token!, "try", {
      gameId,
      result,
      type,
      action,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    });
  },
});
