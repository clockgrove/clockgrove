import { definePlayTool } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, text } from "./schema.js";

/** Decision: as many of their own acts as a recap tells. */
const NOTEBOOK_ACTS = 20;

definePlayTool({
  name: "play_notebook",
  description:
    "Read the player's own notebook, where the world keeps one: what they perceived and what they were told, oldest first, the latest page first. Each entry's `text` says it in plain words. One of kind `told` was only said: `by` is who told them, another player (`visitor`) or someone who lives here (`inhabitant`), `said` their words and `sources` how they said they know. The notebook never says whether it is true, and neither can you. The first page also has `acts`, what the player did and was refused, with what each was done to. Pass `earlierAct` as `beforeAct` for the acts before those. `about` is the id or name of a person, place or thing, for the entries about it or naming it. A page that isn't the first gives `earlier`: pass it as `before` for the entries before it, also when the page is empty. `partial` says some entries of the page may be missing. It takes no time." +
    FILE_WORDS,
  properties: { token: text, about: text, before: text, beforeAct: text },
  optional: ["about", "before", "beforeAct"],
  readOnly: true,
  async run(shared, { token, about, before, beforeAct }, context) {
    const page = await sharedRun("shared_notebook")(
      shared,
      { token, ...(about !== undefined && { about }), ...(before !== undefined && { before }) },
      context,
    );
    // An older page and a page about one thing are of entries alone, unless acts are asked for.
    if ((about !== undefined || before !== undefined) && beforeAct === undefined) return page;
    const { acts, earlierAct } = await shared.observe(
      "/v1/runtime/visitors/context",
      token!,
      await shared.scopeOf(token!),
      { revision: false },
      { recent: NOTEBOOK_ACTS, ...(beforeAct !== undefined && { beforeAct }) },
    );
    return { ...page, acts, ...(earlierAct !== undefined && { earlierAct }) };
  },
});
