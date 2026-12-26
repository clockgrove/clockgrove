import { decisionShadowDeclarations } from "@clockgrove/application";
import { validateUtilityPolicy } from "@clockgrove/domain";

const ambiguity = {
  schemaVersion: 2,
  conditions: [{ kind: "score-margin", maxMarginBp: 10_000 }],
} as const;
const decisionPoints = {
  schemaVersion: 1,
  points: [
    {
      id: "routine.close-call",
      trigger: { kind: "declared-ambiguity" },
      candidates: "kernel-valid",
      signatureScope: "actor",
      marginBuckets: { noneMax: 0n, smallMax: 1_000_000n },
      features: ["hunger", "thirst"],
      modelAlias: "shadow.default",
      confidenceThreshold: 6500,
      budget: { maxCalls: 10, maxMicrousd: 1000 },
      fallback: "utility-top-pick",
    },
  ],
} as const;

/** The pack's own utility policy extended with the declarations, run through the pack validator. */
export function declaredFromPack(packPolicy: {
  readonly utility?: unknown;
  readonly wellbeing?: unknown;
}) {
  const utility = { ...(packPolicy.utility as object), ambiguity, decisionPoints };
  validateUtilityPolicy(utility, packPolicy.wellbeing as never);
  const declared = decisionShadowDeclarations(utility);
  if (declared?.ambiguity === undefined) throw new Error("expected declarations");
  return { ...declared, ambiguity: declared.ambiguity };
}
