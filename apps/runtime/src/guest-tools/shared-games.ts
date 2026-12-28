import { type Fields, list, text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

/** The words of who knew what in each ended game that opens it to its players. */
export const knowledgeWords = ({ ended }: Fields): string[] =>
  list(ended).flatMap(({ knowledge }) => {
    const account = knowledge as { words?: string } | undefined;
    return account?.words ? [account.words] : [];
  });

defineSharedTool({
  name: "shared_games",
  description:
    "The games of this world. `playing`: each game you are in, with its players, whose go it is (`turn`, null when it has none; for a sealed round its number, when it closes, seat count `of`, your `asked` and `done` status and only your latest orders under `yours`), what became of your latest orders (`lastRound`), its score, its `tests` of skill (`shared_try`) if it has any, and `endsWhen`, everything that would end it and what that is for whoever brings it about (`result`) and the others. `ended`: how your past games ended. `invitations`: the games you may join. `mayStart`: the games players start. `over`: the game whose ending stopped this world, if one did.",
  properties: { token: text },
  readOnly: true,
  words: knowledgeWords,
  run: async ({ scopeOf, observe }, { token }) =>
    observe("/v1/runtime/visitors/games", token!, await scopeOf(token!)),
});
