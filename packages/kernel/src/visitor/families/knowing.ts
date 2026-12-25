import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    knowing: true;
  }
}

/** Teaching and reading: characters do them by the same rules, which `know-how.ts` keeps. */
export const knowingFamily: VisitorFamily<"knowing"> = {
  id: "knowing",
  lengths: { teach: 60_000, read: 60_000 },
};
