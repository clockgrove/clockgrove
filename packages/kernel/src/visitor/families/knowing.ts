import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    knowing: true;
  }
}

/** Teaching and reading: characters do them by the same rules, which `know-how.ts` keeps. */
export const knowingFamily: VisitorFamily<"knowing"> = { id: "knowing" };
