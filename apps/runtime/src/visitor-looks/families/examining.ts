import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    examining: true;
  }
}

export const examiningLookFamily: LookFamily<"examining"> = {
  id: "examining",
  acts: () => actsOf("examine"),
};
