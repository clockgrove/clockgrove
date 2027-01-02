import type { Caller, EngineFacts } from "@clockgrove/contracts";

/**
 * The safety rules a world may enable (`SAFETY_RULES`, issue 669) and the verified engine facts each
 * needs. A rule reads only engine facts, never a provider's claim names: a trusted issuer's claim
 * mapping supplies them.
 */
export const SAFETY_RULES = {
  /** Free text a player sends (Say and Talk) only from a caller whose age is verified. */
  "adults-only-free-text-chat": { requires: [{ fact: "ageVerified", value: true }] },
} as const satisfies Readonly<Record<string, { readonly requires: readonly SafetyRequirement[] }>>;

/** One fact a rule needs, with the value it must have. */
export type SafetyRequirement =
  | { readonly fact: "ageVerified"; readonly value: boolean }
  | { readonly fact: "role" | "region"; readonly value: string };

export type SafetyRuleName = keyof typeof SAFETY_RULES;
export const SAFETY_RULE_NAMES = Object.keys(SAFETY_RULES) as readonly SafetyRuleName[];

/** A caller lacks a fact an enabled safety rule needs. */
export class SafetyClaimMissingError extends Error {
  override readonly name = "SafetyClaimMissingError";
  constructor(
    readonly rule: SafetyRuleName,
    readonly claim: keyof EngineFacts,
  ) {
    super(`safety rule ${rule} needs the ${claim} claim`);
  }
}

/** The enabled rules from a deployment's `SAFETY_RULES`: none when unset; throws when invalid. */
export function parseSafetyRules(setting: string | undefined): readonly SafetyRuleName[] {
  if (setting === undefined || setting.trim() === "") return [];
  const list: unknown = JSON.parse(setting);
  if (
    !Array.isArray(list) ||
    !list.every((rule) => typeof rule === "string" && Object.hasOwn(SAFETY_RULES, rule)) ||
    new Set(list).size !== list.length
  )
    throw new TypeError("invalid safety rules");
  return Object.freeze(list as SafetyRuleName[]);
}

/** The rules that cover free text a player sends: Say, Talk, and opening a chat session. */
export const FREE_TEXT_SAFETY_RULES: readonly SafetyRuleName[] = ["adults-only-free-text-chat"];

/**
 * The refusal free text from this caller meets under the enabled rules, or none. `"invalid"` rules
 * (a deployment setting that does not parse) refuse every caller, so the gate fails closed.
 */
export function freeTextRefusal(
  caller: Pick<Caller, "facts">,
  rules: readonly SafetyRuleName[] | "invalid",
): SafetyClaimMissingError | "invalid" | undefined {
  if (rules === "invalid") return "invalid";
  try {
    requireSafetyFacts(
      caller,
      rules.filter((rule) => FREE_TEXT_SAFETY_RULES.includes(rule)),
    );
    return undefined;
  } catch (error) {
    if (error instanceof SafetyClaimMissingError) return error;
    throw error;
  }
}

/** Throws for the first fact an enabled rule needs and the caller does not carry. */
export function requireSafetyFacts(
  caller: Pick<Caller, "facts">,
  rules: readonly SafetyRuleName[],
): void {
  for (const rule of rules)
    for (const { fact, value } of SAFETY_RULES[rule].requires)
      if (caller.facts[fact] !== value) throw new SafetyClaimMissingError(rule, fact);
}
