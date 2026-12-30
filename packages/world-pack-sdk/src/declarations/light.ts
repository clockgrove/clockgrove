import type { VisitorDeclaration } from "../declaration.js";
import { fail, forEachEntry, knownIds, readEach } from "../errors.js";
import { flag, roomList, spokenLine } from "../validation/policy-fields.js";
import { isRecord, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    light: {
      policy: "phaseLightWords";
      space: "dark" | "lights" | "lightWords";
      exit: "lit" | "showsDestination" | "destinationLesson";
      entity: "light";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly phaseLightWords?: Readonly<Record<string, string>>;
  }
  interface VisitorSpace {
    readonly lightWords?: string;
    readonly dark?: boolean;
    readonly lights?: readonly string[];
  }
  interface VisitorExit {
    readonly lit?: boolean;
    readonly showsDestination?: boolean;
    readonly destinationLesson?: string;
  }
  interface VisitorEntity {
    readonly light?: boolean;
  }
}

export const lightDeclaration: VisitorDeclaration<"light"> = {
  id: "light",
  policy: {
    phaseLightWords: {
      read(value, path) {
        if (!isRecord(value)) return fail("INVALID_POLICY", path, "expected words by phase");
        const phases = Object.keys(value);
        return Object.fromEntries(
          readEach(Object.values(value), (words, index) => {
            const phase = phases[index]!;
            const at = `${path}.${phase}`;
            if (!phase || phase.trim() !== phase)
              return fail("INVALID_POLICY", at, "expected a phase name");
            return [phase, spokenLine(words, at)];
          }),
        );
      },
    },
  },
  space: {
    lightWords: { read: spokenLine },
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
  exit: {
    lit: { order: 10, read: flag },
    showsDestination: { read: flag },
    destinationLesson: { read: (value, at) => text(value, at, "INVALID_POLICY") },
  },
  agrees: {
    order: 166,
    check({ path, policy, report }) {
      const lessons = knownIds(policy, "knowHow", policy.knowHow);
      forEachEntry(policy.spaces, ({ exits }, i) => {
        forEachEntry(exits, ({ destinationLesson }, j) => {
          if (destinationLesson !== undefined && !lessons.has(destinationLesson))
            report(
              "INVALID_POLICY",
              `${path}.spaces[${i}].exits[${j}].destinationLesson`,
              "expected a declared know-how",
            );
        });
      });
    },
  },
  entity: { light: { order: 10, read: flag } },
};
