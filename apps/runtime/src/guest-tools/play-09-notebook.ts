import { definePlayTool } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, text } from "./schema.js";

definePlayTool({
  name: "play_notebook",
  description:
    "Read the player's own notebook, where the world keeps one: what they perceived and what they were told, oldest first, the latest page first. Each entry's `text` says it in plain words. One of kind `told` was only said: `by` is who told them, another player (`visitor`) or someone who lives here (`inhabitant`), `said` their words and `sources` how they said they know. The notebook never says whether it is true, and neither can you. `about` is the id or name of a person, place or thing, for the entries about it or naming it. A page that isn't the first gives `earlier`: pass it as `before` for the entries before it, also when the page is empty. `partial` says some entries of the page may be missing. It takes no time." +
    FILE_WORDS,
  properties: { token: text, about: text, before: text },
  optional: ["about", "before"],
  readOnly: true,
  run: sharedRun("shared_notebook"),
});
