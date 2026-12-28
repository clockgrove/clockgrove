declare module "../map.js" {
  interface VisitorEntity {
    readonly toolUses?: readonly ObjectUse[];
    readonly heldToolUses?: readonly ObjectUse[];
    readonly targetUses?: readonly ObjectUse[];
    readonly visitorUses?: readonly ObjectUse[];
    readonly irreversible?: boolean;
    readonly irreversibleUses?: readonly ObjectUse[];
  }
}

// package-export
export type ObjectUse = "strike" | "pry" | "open" | "consume";
