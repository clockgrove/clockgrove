import { samePerson } from "@clockgrove/domain";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    trying: true;
  }
}

export const tryingLookFamily: LookFamily<"trying"> = {
  id: "trying",
  // An app's report of a test of skill, in each game the player is in that has any.
  acts: ({ authorization: { principalId }, installed: { policy }, state, visitor }) =>
    (state.games?.open ?? []).flatMap(({ game, gameId, players }) =>
      policy.games?.find(({ id }) => id === game)?.tests?.length &&
      players.some(
        (one) => one.status === "playing" && samePerson(one, { ...visitor, principalId }),
      )
        ? [{ kind: "try", gameId }]
        : [],
    ),
};
