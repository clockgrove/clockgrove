import { guestTools } from "./registry.js";
import { type Fields, message, text } from "./schema.js";
import { defineSharedTool, SharedRefusal } from "./shared-play.js";

// Only ordinary player acts. Adding a tool never implicitly makes it callable here.
const steps = new Map(
  [
    "shared_attempt",
    "shared_carry",
    "shared_emote",
    "shared_examine",
    "shared_go",
    "shared_say",
    "shared_use",
    "shared_whisper",
  ].map((name) => {
    const step = guestTools.find((tool) => tool.names.includes(name))?.step;
    if (!step) throw new Error(`Missing sequence act ${name}`);
    return [name, step] as const;
  }),
);

type Sequence = { token: string; acts: (Fields & { tool: string })[] };

defineSharedTool<Sequence>({
  name: "shared_sequence",
  description:
    "For several acts in one message, send them in order with each tool's own fields and a fresh key per act. Use shared_attempt for the player's exact words. Report each numbered result, including skipped acts after a refusal or pending answer. Never repeat completed acts with new keys.",
  properties: {
    token: text,
    // Bound serial trips and the number of complete looks returned in a single answer.
    acts: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: { oneOf: [...steps.values()].map((step) => step.schema) },
    },
  },
  async run(shared, { token, acts }, context) {
    const results: Fields[] = [];
    let stoppedAt: number | undefined;
    for (const [index, { tool, ...args }] of acts.entries()) {
      const position = index + 1;
      if (stoppedAt !== undefined) {
        results.push({ position, tool, outcome: { status: "skipped", stoppedAt } });
        continue;
      }
      try {
        const answer = await steps
          .get(tool)!
          .run(
            { ...context, shared: index === 0 ? shared : context.nextAct() },
            { ...args, token },
          );
        results.push({ position, tool, ...answer });
        if (message(answer.outcome)?.status !== "committed") stoppedAt = position;
      } catch (error) {
        if (!(error instanceof SharedRefusal)) throw error;
        stoppedAt = position;
        results.push({ position, tool, outcome: { status: "refused", refusal: error.body } });
      }
    }
    return { results };
  },
});
