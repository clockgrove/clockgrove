import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    lifting: true;
  }
}

/** Lifting a thing together: characters do it by the same rules, which `lifts.ts` keeps. */
export const liftingFamily: VisitorFamily<"lifting"> = {
  id: "lifting",
  lengths: { lift: 10_000, accept: 10_000, decline: 0, "let-go": 10_000 },
};
