export { decideTry, type VisitorClaim } from "@clockgrove/domain";

import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    trying: true;
  }
}

/** A try takes as long as the act it carries. */
export const tryingFamily: VisitorFamily<"trying"> = { id: "trying", lengths: {} };
