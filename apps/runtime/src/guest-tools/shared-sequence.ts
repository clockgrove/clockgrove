import { requestRefused, SharedRefusal } from "./accepted.js";
import { guestTools } from "./registry.js";
import { FILE_WORDS, type Fields, KEY_REUSED, message, text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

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
  destructive: true,
  description:
    "For several acts in one message, send them in order with each tool's own fields and a fresh key per act. Use shared_attempt for the player's exact words. Report each numbered result, including skipped acts after a refusal or pending answer. An act that waits for an earlier one keeps its place. Never repeat completed acts with new keys." +
    FILE_WORDS,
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
        // An act that waits its turn keeps its place, and those after it wait behind it.
        const status = message(answer.outcome)?.status;
        if (status !== "committed" && status !== "waiting") stoppedAt = position;
      } catch (error) {
        stoppedAt = position;
        // Even an access or availability error can come from saving an already committed act.
        const outcome =
          (error instanceof SharedRefusal && error.body === KEY_REUSED) || requestRefused(error)
            ? { status: "refused", refusal: error.body }
            : {
                status: "pending",
                code: "action-unknown",
                reason:
                  typeof args.key === "string"
                    ? "This act may have happened. Ask again with only this act and the same key."
                    : "This act may have happened. Look before trying again. Repeating it could do it twice.",
              };
        results.push({ position, tool, outcome });
      }
    }
    return { results };
  },
});
