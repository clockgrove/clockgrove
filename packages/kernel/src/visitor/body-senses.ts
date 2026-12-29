import { hasCharacter, type WorldEntity } from "@clockgrove/domain";
import { type CarryingMap, VISITOR_BODY_KIND, visitorFact } from "./loads.js";
import { FACT_SENSES, type FactSense } from "./plain-facts.js";

/** The senses that tell how many there are of an amount. */
export const COUNTED_BY: readonly FactSense[] = ["sight", "touch"];

/** The senses every visitor's body has: all of them unless the pack's facts list fewer. */
// package-export
export function visitorBodySenses(
  policy: Pick<CarryingMap, "bodySenses" | "facts">,
): readonly FactSense[] {
  const own = policy.bodySenses ?? visitorFact(policy as CarryingMap, VISITOR_BODY_KIND, "senses");
  return FACT_SENSES.filter((sense) => !Array.isArray(own) || own.includes(sense));
}

/** Whether a map's visitors' bodies have no sight. */
// package-export
export const isSightless = (policy: Pick<CarryingMap, "bodySenses" | "facts">): boolean =>
  !visitorBodySenses(policy).includes("sight");

/** Use the same sight rule when a caller already has the light at the target. */
export function sightInLight(policy: Pick<CarryingMap, "bodySenses" | "facts">, lit: boolean) {
  const sightless = isSightless(policy);
  return { sightless, visible: !sightless && lit };
}

/** The senses of a visitor's body that reach a thing at hand, in the light or the dark. */
export function sensesReaching(
  policy: Pick<CarryingMap, "bodySenses" | "facts">,
  thing: WorldEntity,
  lit: boolean,
): readonly FactSense[] {
  return visitorBodySenses(policy).filter(
    (sense) =>
      (lit || sense !== "sight") &&
      // Nobody is handled by being looked at.
      (sense === "sight" || !hasCharacter(thing)),
  );
}

/** Whether a visitor's body can count an amount in its hands, as looking closely at it would. */
// package-export
export function canCount(
  policy: Pick<CarryingMap, "bodySenses" | "facts">,
  thing: WorldEntity,
  lit: boolean,
): boolean {
  return sensesReaching(policy, thing, lit).some((sense) => COUNTED_BY.includes(sense));
}
