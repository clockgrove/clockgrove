import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { flag } from "../validation/policy-fields.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    guests: {
      policy:
        | "fixedPrivateSeed"
        | "allowRestore"
        | "livingOnly"
        | "sharedGuests"
        | "privateGuests"
        | "maximumPlayers";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** Lets guests with no account join the shared space through the world's own `/mcp`. */
    readonly sharedGuests?: boolean;
    /** Test packs repeat their recorded streams in each private world. */
    readonly fixedPrivateSeed?: boolean;
    readonly allowRestore?: boolean;
    /** Guest private worlds. Defaults to sharedGuests. */
    readonly privateGuests?: boolean;
    readonly livingOnly?: boolean;
    /** How many visitors may have a place in the world at once; absent, any number. */
    readonly maximumPlayers?: number;
  }
}

function maximumPlayers(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1024)
    return fail("INVALID_POLICY", path, "expected an integer from 1 to 1024");
  return value;
}

export const guestsDeclaration: VisitorDeclaration<"guests"> = {
  id: "guests",
  policy: {
    fixedPrivateSeed: { read: flag },
    allowRestore: { order: -12, read: flag },
    sharedGuests: { order: -10, read: flag },
    privateGuests: { order: -9, read: flag },
    livingOnly: { order: -11, read: flag },
    maximumPlayers: { order: 50, read: maximumPlayers },
  },
};
