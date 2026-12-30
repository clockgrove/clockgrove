import type { VisitorDeclaration } from "../declaration.js";
import { fail, knownIds } from "../errors.js";
import { type HarmSteps, readHarmSteps } from "../validation/harm-steps.js";
import { type PlaceDangerRules, readPlaceDangerRules } from "../validation/place-danger.js";
import { flag, list, unique } from "../validation/policy-fields.js";
import { exact, text } from "../validation/shape.js";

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
        const row = exact(
          value,
          [],
          ["clothing", "diagnosis", "dangers", "setback", "harmSteps", "finalDeath"],
          path,
          "INVALID_POLICY",
        );
        const seen = new Set<string>();
        const clothing = Object.hasOwn(row, "clothing")
          ? list(row.clothing, `${path}.clothing`).map((item, i) => {
              const at = `${path}.clothing[${i}]`;
              const id = unique(item, at, seen);
              if (!entityIds.has(id)) fail("INVALID_POLICY", at, "expected a visitor entity");
              return id;
            })
          : undefined;
        const diagnosis = Object.hasOwn(row, "diagnosis")
          ? text(row.diagnosis, `${path}.diagnosis`, "INVALID_POLICY")
          : undefined;
        if (diagnosis !== undefined && !knownIds(policy, "knowHow", policy.knowHow).has(diagnosis))
          fail("INVALID_POLICY", `${path}.diagnosis`, "expected a declared know-how");
        return {
          ...(clothing !== undefined && { clothing }),
          ...(diagnosis !== undefined && { diagnosis }),
          ...(Object.hasOwn(row, "finalDeath") && {
            finalDeath: flag(row.finalDeath, path + ".finalDeath"),
          }),
          ...readPlaceDangerRules(row, path, reading),
          ...(Object.hasOwn(row, "harmSteps") && {
            harmSteps: readHarmSteps(row.harmSteps, path + ".harmSteps", reading),
          }),
        };
      },
    },
  },
};
