import type { VisitorDeclaration } from "../declaration.js";
import { fail, knownIds, readEach, readTogether } from "../errors.js";
import { type HarmSteps, readHarmSteps } from "../validation/harm-steps.js";
import { type PlaceDangerRules, readPlaceDangerRules } from "../validation/place-danger.js";
import { flag, list, unique } from "../validation/policy-fields.js";
import { exact, text } from "../validation/shape.js";
import type { VisitorPolicy } from "../visitor-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    playerNeeds: {
      policy: "playerNeeds";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** Presence opts players into the world's resident needs rules. */
    readonly playerNeeds?: PlaceDangerRules & {
      readonly finalDeath?: boolean;
      readonly harmSteps?: HarmSteps;
      /** Things that may be worn for warmth. */
      readonly clothing?: readonly string[];
      /** Know-how that lets an observer read the cause of visible symptoms. */
      readonly diagnosis?: string;
    };
  }
}

export const playerNeedsDeclaration: VisitorDeclaration<"playerNeeds"> = {
  id: "playerNeeds",
  policy: {
    playerNeeds: {
      read(value, path, reading) {
        const { entityIds, policy } = reading;
        return readTogether<NonNullable<VisitorPolicy["playerNeeds"]>>((attempt, report) => {
          const row = exact(
            value,
            [],
            ["clothing", "diagnosis", "dangers", "setback", "harmSteps", "finalDeath"],
            path,
            "INVALID_POLICY",
            report,
          );
          const field = <T>(key: string, read: (value: unknown, at: string) => T) =>
            Object.hasOwn(row, key) ? attempt(() => read(row[key], `${path}.${key}`)) : undefined;
          const seen = new Set<string>();
          const clothing = field("clothing", (value, from) =>
            readEach(list(value, from), (item, i) => {
              const id = unique(item, `${from}[${i}]`, seen);
              if (!entityIds.has(id))
                fail("INVALID_POLICY", `${from}[${i}]`, "expected a visitor entity");
              return id;
            }),
          );
          const diagnosis = field("diagnosis", (value, at) => {
            const id = text(value, at, "INVALID_POLICY");
            if (!knownIds(policy, "knowHow", policy.knowHow).has(id))
              fail("INVALID_POLICY", at, "expected a declared know-how");
            return id;
          });
          const finalDeath = field("finalDeath", flag);
          const dangers = attempt(() => readPlaceDangerRules(row, path, reading));
          const harmSteps = field("harmSteps", (value, at) => readHarmSteps(value, at, reading));
          return {
            ...(clothing && { clothing }),
            ...(diagnosis !== undefined && { diagnosis }),
            ...(finalDeath !== undefined && { finalDeath }),
            ...dangers,
            ...(harmSteps && { harmSteps }),
          };
        });
      },
    },
  },
};
