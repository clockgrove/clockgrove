import type { EntityReading, VisitorDeclaration } from "../declaration.js";
import { unreadIn } from "../errors.js";
import { uses } from "../game/acts.js";
import { actionList, flag } from "../validation/policy-fields.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    uses: {
      entity:
        | "heldToolUses"
        | "targetUses"
        | "toolUses"
        | "protected"
        | "irreversible"
        | "irreversibleUses"
        | "visitorUses";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorEntity {
    readonly toolUses?: readonly ObjectUse[];
    readonly heldToolUses?: readonly ObjectUse[];
    readonly targetUses?: readonly ObjectUse[];
    readonly visitorUses?: readonly ObjectUse[];
    readonly protected?: boolean;
    readonly irreversible?: boolean;
    readonly irreversibleUses?: readonly ObjectUse[];
  }
}

type ObjectUse = (typeof uses)[number];

const ofTarget = (value: unknown, at: string, { entity }: EntityReading) =>
  actionList(value, at, unreadIn(entity).has("targetUses") ? uses : (entity.targetUses ?? []));

export const usesDeclaration: VisitorDeclaration<"uses"> = {
  id: "uses",
  entity: {
    targetUses: { order: -10, read: (value, at) => actionList(value, at, uses) },
    toolUses: { order: 40, read: (value, at) => actionList(value, at, uses) },
    protected: { read: flag },
    irreversible: { order: 50, read: flag },
    irreversibleUses: { order: 60, read: ofTarget },
    heldToolUses: { read: ofTarget },
    visitorUses: { order: 70, read: ofTarget },
  },
};
