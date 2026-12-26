import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool<{ token: string; until?: string; minutes?: number; allowSkip?: boolean }>({
  name: "shared_sleep",
  commands: ["visitor.wait"],
  keyed: true,
  description: `Let time pass, asleep or awake, in a world whose time moves only as you act (\`play\`). until says when to stop: \`morning\`, a part of the world's day, or a time as HH:MM. minutes says how long instead. With neither, you wait until something happens. At most a day. What this world marks as rousing stops you early, and \`roused\` in the outcome says what it was. A held wait returns waitingFor with the other players whose word is needed. To give or withdraw standing permission to skip without you, send allowSkip alone instead of a wait.${after}`,
  properties: {
    token: text,
    until: { type: "string", minLength: 1, maxLength: 80 },
    minutes: { type: "integer", minimum: 1, maximum: 1440 },
    allowSkip: { type: "boolean" },
  },
  run: (shared, { token, until, minutes, allowSkip }) =>
    shared.act(token, "wait", {
      ...(allowSkip !== undefined && { allowSkip }),
      ...(until !== undefined && { until }),
      ...(minutes !== undefined && { minutes }),
    }),
  optional: ["until", "minutes", "allowSkip"],
});
