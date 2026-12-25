import type { ObjectId } from "@clockgrove/contracts";
import { hidesVisitorItems, resolveVisitorTarget } from "@clockgrove/kernel";
import type { VisitorAct } from "./act.js";

/** Resolve both public operands before ownership checks, giving a lit group precedence. */
export function findOperands(
  act: Pick<VisitorAct, "policy" | "current" | "spaceId" | "personaId" | "senses">,
  first: ObjectId,
  other?: ObjectId,
) {
  const { policy, current } = act;
  if (!hidesVisitorItems(policy)) return { ok: true, first, other } as const;
  const found = resolveVisitorTarget(policy, current, act, first);
  const second =
    other === undefined ? undefined : resolveVisitorTarget(policy, current, act, other);
  if (second && !second.ok && second.code === "group") return second;
  if (!found.ok) return found;
  if (second && !second.ok) return second;
  return { ok: true, first: found.objectId, other: second?.objectId } as const;
}
