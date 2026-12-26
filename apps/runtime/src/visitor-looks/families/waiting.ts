import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    waiting: true;
  }
}

export const waitingLookFamily: LookFamily<"waiting"> = {
  id: "waiting",
  // Beside others the wait is held until each of them has given their word for it.
  acts: ({ timed }) => (timed ? actsOf("sleep") : []),
};
