import { list, text } from "./schema.js";
import { defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_games",
  description:
    "The games of this world. `playing`: each game you are in, with its players, whose go it is (`turn`, null when it has none), its score, its `tests` of skill (`shared_try`) if it has any, and `endsWhen`, everything that would end it and what that is for whoever brings it about (`result`) and the others. `ended`: how your past games ended. `invitations`: the games you may join. `mayStart`: the games players start. `over`: the game whose ending stopped this world, if one did.",
  properties: { token: text },
  readOnly: true,
  words: ({ ended }) =>
    list(ended).flatMap(({ knowledge }) => {
      const account = knowledge as { words?: string } | undefined;
      return account?.words ? [account.words] : [];
    }),
  run: async ({ scopeOf, observe }, { token }) =>
    observe("/v1/runtime/visitors/games", token!, await scopeOf(token!)),
});
