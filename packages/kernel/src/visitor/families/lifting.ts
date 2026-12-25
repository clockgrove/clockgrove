import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    lifting: true;
  }
}

/** Lifting a thing together: characters do it by the same rules, which `lifts.ts` keeps. */
export const liftingFamily: VisitorFamily<"lifting"> = { id: "lifting" };
