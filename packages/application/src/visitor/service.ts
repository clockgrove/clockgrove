import { personOf, type WorldState } from "@clockgrove/domain";
import { payForService } from "@clockgrove/kernel";
import { refused, type VisitorAct } from "./act.js";
import { handsMap } from "./mobility.js";

/** A destructive act that cannot settle must not ask the player to confirm it. */
export function unpaidWork(act: VisitorAct, after: WorldState, kind: string, thing: string) {
  if (!act.behavior.policy.shops?.playerOffers?.some((offer) => "when" in offer)) return undefined;
  const paid = payForService(act.behavior.policy, handsMap(act.installed), act.state, after, act, [
    { ...personOf(act), is: "acted", act: kind, thing },
  ]);
  if (!paid.ok) return { ...refused(paid), visitorDenial: "policy-denied" as const };
  return undefined;
}
