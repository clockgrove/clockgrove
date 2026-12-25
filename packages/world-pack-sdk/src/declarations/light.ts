import type { VisitorDeclaration } from "../declaration.js";
import { flag, roomList } from "../validation/policy-fields.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    light: {
      space: "dark" | "lights";
      exit: "lit";
      entity: "light";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorSpace {
    readonly dark?: boolean;
    readonly lights?: readonly string[];
  }
  interface VisitorExit {
    readonly lit?: boolean;
  }
  interface VisitorEntity {
    readonly light?: boolean;
  }
}

export const lightDeclaration: VisitorDeclaration<"light"> = {
  id: "light",
  space: {
    dark: { order: 10, read: flag },
    lights: {
      order: 20,
      read: (value, at, { space }) =>
        roomList(
          value,
          at,
          new Set(space.exits.map((exit) => exit.to).filter((id) => id !== space.id)),
        ),
    },
  },
  exit: { lit: { order: 10, read: flag } },
  entity: { light: { order: 10, read: flag } },
};
