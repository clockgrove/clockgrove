import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    waiting: true;
  }
}

export const waitingLookFamily: LookFamily<"waiting"> = {
  id: "waiting",
  // Skipping ahead passes everyone's time, so only someone alone in the world may.
  acts: async ({ timed, visitor: { personaId }, visitors }) =>
    timed && (await visitors()).every((one) => one.personaId === personaId) ? actsOf("sleep") : [],
};
