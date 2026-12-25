import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    speech: true;
  }
}

export const speechFamily: VisitorFamily<"speech"> = { id: "speech" };
