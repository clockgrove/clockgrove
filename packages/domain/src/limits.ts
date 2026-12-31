import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

type Shops = NonNullable<WorldBehaviorPolicy["shops"]>;
type Person = { personaId: string } | { actorId: string };
type Target =
  | { stockId: string }
  | { offerId: string }
  | { stall: NonNullable<WorldState["stalls"]>[number] };

export const chargeSchema = z
  .strictObject({
    scope: z.string().min(1),
    renewsAt: z.string().regex(/^[1-9][0-9]*$/),
    stallOwner: z.string().min(1).optional(),
  })
  .readonly();

export const usageSchema = z
  .array(
    z
      .strictObject({
        charge: chargeSchema,
        person: z.union([
          z.strictObject({ personaId: z.string().min(1) }),
          z.strictObject({ actorId: z.string().min(1) }),
        ]),
        units: z.number().int().positive(),
      })
      .readonly(),
  )
  .min(1)
  .readonly();

function samePerson(a: Person, b: Person) {
  return "actorId" in a
    ? "actorId" in b && a.actorId === b.actorId
    : "personaId" in b && a.personaId === b.personaId;
}

function terms(shops: Shops, target: Target) {
  if ("stall" in target) {
    const { kind, personaId, limit } = target.stall;
    const rule = shops.stallLimits?.find((row) => row.kind === kind);
    return rule && { rule, scope: `stall:${kind}`, stallOwner: personaId, local: limit };
  }
  if ("offerId" in target) {
    const offer = shops.playerOffers?.find((row) => row.id === target.offerId);
    return offer?.purpose === "purchase" && offer.limit
      ? { rule: offer.limit, scope: `offer:${offer.id}` }
      : undefined;
  }
  const rule = shops.listings.find((row) => row.stockId === target.stockId)?.limit;
  return rule && { rule, scope: rule.group ? `group:${rule.group}` : `listing:${target.stockId}` };
}

// package-export
export function shopAllowance(state: WorldState, shops: Shops, person: Person, target: Target) {
  const termsHere = terms(shops, target);
  if (!termsHere) return;
  return allowanceFor(state, person, termsHere);
}

export function allowanceFor(
  state: WorldState,
  person: Person,
  {
    rule,
    scope,
    stallOwner,
    local,
  }: {
    rule: { units: number; durationMs: number };
    scope: string;
    stallOwner?: string | undefined;
    local?: number | undefined;
  },
) {
  const duration = BigInt(rule.durationMs);
  const renewsAt = String((state.simulationTime / duration + 1n) * duration);
  let total = 0;
  let here = 0;
  // Count by owner even without a local cap, so a repost cannot erase earlier sales.
  for (const row of state.limitUsage ?? []) {
    if (
      row.charge.scope !== scope ||
      row.charge.renewsAt !== renewsAt ||
      !samePerson(person, row.person)
    )
      continue;
    total += row.units;
    if (row.charge.stallOwner === stallOwner) here += row.units;
  }
  const remaining = Math.max(0, Math.min(rule.units - total, (local ?? rule.units) - here));
  return { remaining, renewsAt, charge: { scope, renewsAt, ...(stallOwner && { stallOwner }) } };
}

// package-export
export function recordLimitUse<S extends WorldState>(
  state: S,
  person: Person,
  charge: z.infer<typeof chargeSchema>,
  units: number,
): S {
  const now = state.simulationTime;
  if (!chargeSchema.safeParse(charge).success || BigInt(charge.renewsAt) <= now)
    throw new DomainValidationError("limitUsage", "invalid limit window");
  const kept = (state.limitUsage ?? []).filter((row) => {
    if (BigInt(row.charge.renewsAt) <= now) return false;
    if (
      row.charge.scope === charge.scope &&
      row.charge.stallOwner === charge.stallOwner &&
      samePerson(person, row.person)
    ) {
      units += row.units;
      return false;
    }
    return true;
  });
  return { ...state, limitUsage: [...kept, { person, charge, units }] };
}
