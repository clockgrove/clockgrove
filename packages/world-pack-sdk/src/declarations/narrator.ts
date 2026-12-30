import { ContractDecodeError, decodeNarrator, type Narrator } from "@clockgrove/contracts";
import type { VisitorDeclaration } from "../declaration.js";
import { refuseEach } from "../errors.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    narrator: {
      policy: "narrator";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly narrator?: Narrator;
  }
}

function parseNarrator(value: unknown, path: string): Narrator {
  try {
    return decodeNarrator(value, path);
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    refuseEach(error, ({ path, message }) => ({ code: "INVALID_POLICY", path, message }));
  }
}

export const narratorDeclaration: VisitorDeclaration<"narrator"> = {
  id: "narrator",
  policy: { narrator: { order: 100, read: parseNarrator } },
};
