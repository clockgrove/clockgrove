// package-export: *

import type { SimTimeMs } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";

/**
 * What becomes of what stood on a place when its claim ends: it `stays`; a plot's crop `restarts`
 * from its first stage; or a built room `clears`, leaving its lot free
 * ([claims](../docs/claims.md)).
 */
export type ClaimStanding = "stays" | "restarts" | "clears";
/** A pack's rule for one kind of place; without `lapse` a claim ends only when given up. */
export interface ClaimRule<
  Standing extends ClaimStanding = ClaimStanding,
  Act extends string = string,
> {
  readonly standing: Standing;
  readonly lapse?:
    | Readonly<{
        /** World time an untended claim lasts, from when it was last tended. */
        readonly afterMs: number;
        /** How long before it lapses the holder's own account says so. */
        readonly warnMs: number;
        /** The acts that count as tending. */
        readonly tending: readonly Act[];
      }>
    | undefined;
}
/** The part of a rule an act records, so a claim's end needs no policy. */
export interface ClaimTerm {
  readonly afterMs: number;
  readonly warnMs: number;
  readonly standing: ClaimStanding;
}
/** One claim under a lapse rule. `id` is a plot id, a commons space id or the id of a thing. */
export interface WorldClaim {
  readonly place: "plot" | "space" | "thing";
  readonly id: string;
  readonly tendedAt: SimTimeMs;
  /** The persona or actor whose act last tended it, and that act; `claim` when none has since. */
  readonly tendedBy: string;
  readonly act: string;
  readonly warnAt: SimTimeMs;
  readonly deadline: SimTimeMs;
  readonly standing: ClaimStanding;
}

const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const span = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value));
const MAX_TIME = (1n << 63n) - 1n;
const time = z.bigint().min(0n).max(MAX_TIME);
const standing = z.enum(["stays", "restarts", "clears"]);
const termSchema = z
  .strictObject({ afterMs: span, warnMs: span, standing })
  .refine((term) => term.warnMs < term.afterMs, { path: ["warnMs"] });

/** The schema of a rule whose places allow `standings` and whose tending acts are `acts`. */
export function claimRuleSchema<const S extends ClaimStanding, const A extends string>(
  standings: readonly [S, ...S[]],
  acts: readonly [A, ...A[]],
) {
  return z.strictObject({
    standing: z.enum(standings),
    lapse: z
      .strictObject({
        afterMs: span,
        warnMs: span,
        tending: z
          .array(z.enum(acts))
          .min(1)
          .refine((values) => new Set(values).size === values.length),
      })
      .refine((lapse) => lapse.warnMs < lapse.afterMs, { path: ["warnMs"] })
      .optional(),
  });
}

/** The term `act` records under `rule`: undefined when claims never lapse or it is not tending. */
export function claimTerm(rule: ClaimRule | undefined, act: string): ClaimTerm | undefined {
  const lapse = rule?.lapse;
  if (rule === undefined || lapse === undefined) return undefined;
  if (act !== "claim" && !lapse.tending.includes(act)) return undefined;
  return { afterMs: lapse.afterMs, warnMs: lapse.warnMs, standing: rule.standing };
}

export function isClaimTerm(value: unknown): value is ClaimTerm {
  return termSchema.safeParse(value).success;
}

const order = (claim: Pick<WorldClaim, "place" | "id">) => `${claim.place}\u0000${claim.id}`;

/** `claims` without the claim on a place. */
export function endedClaims(
  claims: readonly WorldClaim[] | undefined,
  place: WorldClaim["place"],
  id: string,
): readonly WorldClaim[] {
  return (claims ?? []).filter((claim) => claim.place !== place || claim.id !== id);
}

/** `claims` with the claim on a place tended at `at`: its clock starts again under `term`. */
export function tendedClaims(
  claims: readonly WorldClaim[] | undefined,
  tended: Pick<WorldClaim, "place" | "id" | "tendedAt" | "tendedBy" | "act">,
  term: ClaimTerm,
): readonly WorldClaim[] {
  if (!isClaimTerm(term)) throw new DomainValidationError("claim.term", "invalid claim term");
  const deadline = tended.tendedAt + BigInt(term.afterMs);
  const next: WorldClaim = {
    ...tended,
    warnAt: (deadline - BigInt(term.warnMs)) as SimTimeMs,
    deadline: deadline as SimTimeMs,
    standing: term.standing,
  };
  return [...endedClaims(claims, tended.place, tended.id), next].sort((left, right) =>
    order(left) < order(right) ? -1 : 1,
  );
}

/** `claims` with that on a thing held, on the same clock, on the part `partId` divided from it too. */
export function dividedClaims(
  claims: readonly WorldClaim[] | undefined,
  id: string,
  partId: string,
): readonly WorldClaim[] {
  const whole = claims?.find((claim) => claim.place === "thing" && claim.id === id);
  if (whole === undefined) return claims ?? [];
  return [...endedClaims(claims, "thing", partId), { ...whole, id: partId }].sort((left, right) =>
    order(left) < order(right) ? -1 : 1,
  );
}

/** `state` with these claims; the section is absent when no claim is under a lapse rule. */
export function withClaims<S extends { readonly claims?: readonly WorldClaim[] }>(
  state: S,
  claims: readonly WorldClaim[],
): S {
  const { claims: _old, ...rest } = state;
  return (claims.length === 0 ? rest : { ...rest, claims }) as S;
}

export function claimOn(
  state: { readonly claims?: readonly WorldClaim[] },
  place: WorldClaim["place"],
  id: string,
): WorldClaim | undefined {
  return state.claims?.find((claim) => claim.place === place && claim.id === id);
}

const stateSchema = z
  .array(
    z
      .strictObject({
        place: z.enum(["plot", "space", "thing"]),
        id: name,
        tendedAt: time,
        tendedBy: name,
        act: name,
        warnAt: time,
        deadline: time,
        standing,
      })
      .refine((claim) => claim.tendedAt < claim.warnAt && claim.warnAt < claim.deadline, {
        path: ["deadline"],
      }),
  )
  .min(1)
  .refine((claims) =>
    claims.every((claim, index) => index === 0 || order(claims[index - 1]!) < order(claim)),
  );

export function validateWorldClaims(value: unknown): asserts value is readonly WorldClaim[] {
  const parsed = stateSchema.safeParse(value);
  if (!parsed.success) {
    const at = parsed.error.issues[0]?.path.map(String).join(".");
    throw new DomainValidationError(at ? `state.claims.${at}` : "state.claims", "invalid claims");
  }
}

/** What ended with a claim: who held it, when and how it was last tended, and what became of it. */
export type ClaimLapsedPayload = Readonly<
  {
    /** The personas or the actor that held it. */
    holders: readonly string[];
    tendedAt: SimTimeMs;
    tendedBy: string;
    act: string;
    standing: ClaimStanding;
  } & (
    | {
        place: "plot";
        plotId: string;
        /** The plot's plant. */
        objectId: string;
        /** The food on a crop that restarted. */
        lost?: Readonly<{ quantity: number }>;
        /** A visitor held it: `endPlotClaim`. */
        offersStand?: true;
      }
    | { place: "space"; spaceId: string }
    | { place: "thing"; objectId: string }
  )
>;
