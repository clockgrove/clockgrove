import { definePlayTool } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { text } from "./schema.js";
import { knowledgeWords } from "./shared-games.js";

definePlayTool({
  name: "play_games",
  description:
    "The games of this world. `playing`: each game the player is in, with its players, whose go it is (`turn`, null when it has none; for a sealed round its number, when it closes, seat count `of`, your `asked` and `done` status and only your latest orders under `yours`), what became of your latest orders (`lastRound`), its score, its `tests` of skill (the act `try`) if it has any, and `endsWhen`, everything that would end it and what that is for whoever brings it about (`result`) and the others. `ended`: how their past games ended. `invitations`: the games they may join. `mayStart`: the games players start. `over`: the game whose ending stopped this world, if one did. Start, join or leave a game with play_act.",
  properties: { token: text },
  readOnly: true,
  words: knowledgeWords,
  run: sharedRun("shared_games"),
});
