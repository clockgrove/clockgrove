import type { VisitorDeclaration } from "../declaration.js";
import { fail, forEachEntry, isFaulty, knownIds, readEach } from "../errors.js";
import { flag, list, roomList, spokenLine } from "../validation/policy-fields.js";
import { exact, isRecord, text } from "../validation/shape.js";
import type { VisitorSpace } from "../visitor-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    light: {
      policy: "phaseLightWords";
      space: "dark" | "darkWhen" | "lights" | "lightWords";
      exit: "description" | "lit" | "showsDestination" | "destinationLesson";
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
    readonly darkWhen?: readonly (
      | { readonly phase: string }
      | {
          readonly thing: string;
          readonly state: "broken" | "opened" | "burning" | "gone";
          readonly value?: boolean;
        }
    )[];
    readonly lights?: readonly string[];
  }
  interface VisitorExit {
    readonly description?: string;
    readonly lit?: boolean;
    readonly showsDestination?: boolean;
    readonly destinationLesson?: string;
  }
  interface VisitorEntity {
    readonly light?: {
      readonly flame: boolean;
      readonly heat: boolean;
      readonly waterSensitive?: boolean;
    };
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
    darkWhen: {
      order: 11,
      read(value, path, { space }): NonNullable<VisitorSpace["darkWhen"]> {
        if (space.dark !== undefined) fail("INVALID_POLICY", path, "choose dark or darkWhen");
        const conditions = list(value, path);
        if (!conditions.length) fail("INVALID_POLICY", path, "expected a darkness condition");
        return readEach(conditions, (condition, index) => {
          const at = `${path}[${index}]`;
          if (isRecord(condition) && Object.hasOwn(condition, "phase")) {
            exact(condition, ["phase"], [], at, "INVALID_POLICY");
            return { phase: text(condition.phase, at + ".phase", "INVALID_POLICY") };
          }
          const rule = exact(condition, ["thing", "state"], ["value"], at, "INVALID_POLICY");
          const thing = text(rule.thing, at + ".thing", "INVALID_POLICY");
          const state = rule.state;
          if (state !== "broken" && state !== "opened" && state !== "burning" && state !== "gone")
            fail("INVALID_POLICY", at + ".state", "expected a physical thing state");
          return {
            thing,
            state,
            ...("value" in rule && { value: flag(rule.value, at + ".value") }),
          };
        });
      },
    },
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
    description: { read: (value, at) => text(value, at, "INVALID_POLICY") },
    showsDestination: { read: flag },
    destinationLesson: { read: (value, at) => text(value, at, "INVALID_POLICY") },
  },
  agrees: {
    order: 166,
    check({ path, policy, report }) {
      const lessons = knownIds(policy, "knowHow", policy.knowHow);
      const things = new Map(policy.entities.map((item) => [item.id, item]));
      forEachEntry(policy.spaces, ({ exits, darkWhen }, i) => {
        forEachEntry(darkWhen, (rule, j) => {
          if ("phase" in rule) return;
          const at = `${path}.spaces[${i}].darkWhen[${j}].thing`;
          const thing = things.get(rule.thing);
          if (!thing) report("INVALID_POLICY", at, "expected a declared thing");
          else if (rule.state === "burning" && !isFaulty(thing) && !thing.light)
            report("INVALID_POLICY", at, "expected a light");
        });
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
  entity: {
    light: {
      order: 10,
      read(value, path) {
        const source = exact(value, ["flame", "heat"], ["waterSensitive"], path, "INVALID_POLICY");
        return {
          flame: flag(source.flame, path + ".flame"),
          heat: flag(source.heat, path + ".heat"),
          ...("waterSensitive" in source && {
            waterSensitive: flag(source.waterSensitive, path + ".waterSensitive"),
          }),
        };
      },
    },
  },
};
