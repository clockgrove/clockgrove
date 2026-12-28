import { samePerson } from "@clockgrove/domain";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    trying: true;
  }
}

export const tryingLookFamily: LookFamily<"trying"> = {
  id: "trying",
  // An app's report of a test of skill, in each game under way that has any and the player is in: one
  // still gathering its players takes none (`decideTry`).
  acts: ({ authorization: { principalId }, installed: { policy }, state, visitor }) =>
    (state.games?.open ?? []).flatMap(({ game, gameId, players, since }) =>
      since !== undefined &&
      policy.games?.some(
        ({ id, tests, score }) => id === game && tests?.length && !score?.ranks?.length,
      ) &&
      players.some(
        (one) => one.status === "playing" && samePerson(one, { ...visitor, principalId }),
      )
        ? [{ kind: "try", gameId }]
        : [],
    ),
};
