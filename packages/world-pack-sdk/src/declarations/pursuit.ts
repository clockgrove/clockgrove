import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { flag } from "../validation/policy-fields.js";
import { nonNegativeInteger } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    pursuit: {
      entity: "pursuitMs" | "cover" | "smell";
    };
  }
}

declare module "../visitor-policy.js" {
  interface VisitorEntity {
    readonly pursuitMs?: number;
    readonly cover?: "in" | "behind";
    readonly smell?: boolean;
  }
}

export const pursuitDeclaration: VisitorDeclaration<"pursuit"> = {
  id: "pursuit",
  entity: {
    pursuitMs: {
      read(value, at) {
        const ms = nonNegativeInteger(value, at, "INVALID_POLICY");
        if (!ms) fail("INVALID_POLICY", at, "expected a positive pursuit interval");
        return ms;
      },
    },
    cover: {
      read(value, at) {
        if (value !== "in" && value !== "behind")
          fail("INVALID_POLICY", at, "expected in or behind");
        return value;
      },
    },
    smell: { read: flag },
  },
};
