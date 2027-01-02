declare module "../map.js" {
  interface VisitorMap {
    readonly uses?: readonly import("@clockgrove/domain").NamedUse[];
  }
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

// package-export
export type ObjectUse = "strike" | "pry" | "open" | "consume";
