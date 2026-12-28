import { tell } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { type Fields, list, message, orderedJson, text } from "./schema.js";
import { defineSharedTool, SharedRefusal } from "./shared-play.js";

defineSharedTool<{ token: string }>({
  name: "play_view_state",
  appOnly: true,
  description:
    "Read the player's look and complete choices in may.act without generating pictures.",
  properties: { token: text },
  readOnly: true,
  run: (shared, args, context) => sharedRun("play_look")(shared, args, context),
  tell,
});

defineSharedTool<{ token: string; action: Fields }>({
  name: "play_view_act",
  appOnly: true,
  description: "Take one complete action exactly as offered in play_view_state's may.act.",
  properties: { token: text, action: { type: "object" } },
  keyed: true,
  async run(shared, { token, action }, context) {
    // Project the offers again without consuming unread perceptions on a refusal.
    const scope = await shared.scopeOf(token);
    const look = await shared.lookAt(token, scope);
    const current = await tell(shared, token, { look }, true);
    const wanted = orderedJson(action);
    const offered = list(message(current.may)?.act).find(
      (choice) => orderedJson(choice) === wanted,
    );
    if (!offered) throw new SharedRefusal({ ok: false, status: 422, error: "unlisted-action" });
    return sharedRun("play_act")(shared, { token, action: offered }, context);
  },
  tell,
});
