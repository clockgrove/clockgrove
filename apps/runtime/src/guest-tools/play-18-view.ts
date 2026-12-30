import { tell } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, type Fields, list, message, orderedJson, text } from "./schema.js";
import { defineSharedTool, SharedRefusal } from "./shared-play.js";

defineSharedTool<{ token: string }>({
  name: "play_view_state",
  appOnly: true,
  description:
    "Read the player's look and complete choices in may.act without generating pictures." +
    FILE_WORDS,
  properties: { token: text },
  readOnly: true,
  async run(shared, args, context) {
    let state: Fields;
    try {
      state = await sharedRun("play_look")(shared, args, context);
    } catch (error) {
      if (shared.refusalOf(error)?.status !== 409) throw error;
      // A stepped-out player has no visible place but can still return.
      const away = await tell(shared, args.token, {}, false);
      if (!list(message(away.may)?.act).length) throw error;
      return away;
    }
    return tell(shared, args.token, state, true);
  },
});

defineSharedTool<{ token: string; action: Fields }>({
  name: "play_view_act",
  destructive: true,
  appOnly: true,
  description:
    "Take one complete action exactly as offered in play_view_state's may.act." + FILE_WORDS,
  properties: { token: text, action: { type: "object" } },
  keyed: true,
  async run(shared, { token, action }, context) {
    // Project the offers again without consuming unread perceptions on a refusal.
    await shared.charge(token);
    const current = await tell(shared, token, {}, false);
    const failure = message(current.unobserved);
    if (failure) throw new SharedRefusal(failure);
    const wanted = orderedJson(action);
    const offered = list(message(current.may)?.act).find(
      (choice) => orderedJson(choice) === wanted,
    );
    if (!offered) throw new SharedRefusal({ ok: false, status: 422, error: "unlisted-action" });
    return sharedRun("play_act")(shared, { token, action: offered }, context);
  },
  tell,
});
