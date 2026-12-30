import type { StructurePart } from "@clockgrove/domain";
import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { parseStructure } from "../game/subjects/structure.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    physical: { policy: "fire" | "harm" | "structure" };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly fire?: true;
    readonly harm?: true;
    readonly structure?: readonly StructurePart[];
  }
}

function enabled(value: unknown, path: string): true {
  if (value !== true) fail("INVALID_POLICY", path, "expected true or omit the field");
  return value;
}

export const physicalDeclaration: VisitorDeclaration<"physical"> = {
  id: "physical",
  policy: {
    fire: { read: enabled },
    // Read before playerNeeds checks dangers, setbacks and harm steps.
    harm: { order: 130, read: enabled },
    structure: {
      read: (value, at, { policy, report }) => parseStructure(value, at, policy, report),
    },
  },
};
