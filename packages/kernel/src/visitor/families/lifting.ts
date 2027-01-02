import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    lifting: true;
  }
}

/** Lifting a thing together: characters do it by the same rules, which `lifts.ts` keeps. */
export const liftingFamily: VisitorFamily<"lifting"> = {
  id: "lifting",
  lengths: {
    "leg-up": 10_000,
    steady: 10_000,
    "hold-for": 10_000,
    "hold-open": 10_000,
    lift: 10_000,
    accept: 10_000,
    decline: 0,
    "let-go": 10_000,
    "ask-hold": 10_000,
    "accept-hold": 10_000,
    "decline-hold": 0,
    "end-hold": 10_000,
  },
};
