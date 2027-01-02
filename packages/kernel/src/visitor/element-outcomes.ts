import {
  type ElementChange,
  findEntity,
  type MaterialExposure,
  pourRules,
  type VisitorElementFact,
  type WorldState,
} from "@clockgrove/domain";
import { soaksIn } from "../elements.js";

/** The subject as a sentence names it: `initial` where the sentence begins with it. */
type Named = (initial?: boolean) => string;

type Result = {
  subject: string;
  words: (name: Named) => string;
  flame?: boolean;
  touch?: (name: Named) => string;
  splash?: boolean;
  touchOnly?: boolean;
};

/** Compare the resolved contact or exposure, without projecting a setter or burn counters. */
// package-export
export function elementOutcomes(
  before: WorldState,
  after: WorldState,
  contact?: VisitorElementFact["act"],
  boundary?: readonly ElementChange[],
  exposures?: readonly MaterialExposure[],
): Result[] {
  const prior = before.elements;
  const now = after.elements;
  if (!prior || !now) return [];
  const results: Result[] = [];
  const measures = (amount: number, substance: string) =>
    `${amount} ${amount === 1 ? "measure" : "measures"} of ${substance}`;
  const pours = pourRules(now);
  const spill = (subject: string, amount: number, substance: string, ground: boolean) => {
    results.push({
      subject,
      splash: soaksIn(pours[substance]!),
      words: (name) =>
        ground
          ? `${measures(amount, substance)} spilled from ${name()} onto the ground.`
          : `${measures(amount, substance)} spilled onto ${name()}.`,
    });
  };
  const flame = (subject: string, burning: boolean) =>
    results.push({
      subject,
      flame: burning,
      words: (name) => (burning ? `${name(true)} caught fire.` : `${name(true)} went out.`),
      touch: (name) => (burning ? `${name(true)} caught fire.` : `${name(true)} went out.`),
    });
  const softened = (subject: string) => {
    if (prior.things[subject]?.heat === "hot" || now.things[subject]?.heat !== "hot") return;
    const words = (name: Named) => `${name(true)} softened in the heat.`;
    results.push({ subject, words, touch: words });
  };
  if (boundary) {
    for (const { objectId: subject, dried, temperature } of exposures ?? []) {
      if (dried) {
        const words = (name: Named) => `The sun dried ${name()} a little.`;
        results.push({
          subject,
          words,
          touch: words,
          touchOnly: prior.things[subject]?.wetness !== "soaked",
        });
      }
      if (temperature) {
        const words = (name: Named) =>
          temperature === "warmed"
            ? `The sun warmed ${name()}.`
            : temperature === "froze"
              ? `${name(true)} froze in the cold.`
              : `${name(true)} cooled in the cold air.`;
        results.push({ subject, words, touch: words, touchOnly: temperature !== "froze" });
      }
    }
    for (const change of boundary) {
      if (change.kind === "burned")
        results.push({ subject: change.objectId, words: (name) => `${name(true)} burned to ash.` });
      if (change.kind === "caught" || change.kind === "put-out")
        flame(change.objectId, change.kind === "caught");
      if (change.kind === "spilled") spill(change.from, change.amount, change.substance, true);
    }
    for (const fuel of now.fuels) if (fuel.material === "wax") softened(fuel.id);
  }
  if (!contact) return results;
  const target = contact.kind === "hold" ? contact.targetId : contact.into;
  const was = target ? prior.things[target] : undefined;
  const is = target ? now.things[target] : undefined;
  if (contact.kind === "pour") {
    // Immediate pours empty the source. Only the increase in the holder stayed in it.
    const source = prior.things[contact.objectId];
    if (source?.holds && source.amount) {
      const moved = (is?.amount ?? 0) - (was?.amount ?? 0);
      const substance = source.holds;
      const capacity = target && now.fuels.find(({ id }) => id === target)?.capacity;
      if (target && moved > 0) {
        const full = is?.amount === capacity;
        results.push({
          subject: target,
          words: (name) =>
            `${name(true)} received ${measures(moved, substance)}${full ? " and is now full" : ""}.`,
          touch: (name) => `${name(true)} now holds ${substance}.`,
        });
      }
      if (source.amount > moved) {
        const condition = target ? findEntity(before.entities, target)?.useCondition : undefined;
        const ground =
          !target || (!!capacity && !is?.ash && !condition?.broken && !condition?.consumed);
        spill(ground ? contact.objectId : target, source.amount - moved, substance, ground);
      }
    }
  }
  if (
    target &&
    findEntity(before.entities, target)?.burning &&
    !findEntity(after.entities, target)?.burning
  )
    flame(target, false);
  else if (target && was && is) {
    if ((was.heat === "burning") !== (is.heat === "burning")) flame(target, is.heat === "burning");
    else if (contact.kind === "hold") {
      if (now.fuels.some((f) => f.id === target && f.material === "wax")) softened(target);
      else if (is.heat === "hot" && was.heat !== "hot")
        results.push({
          subject: target,
          touchOnly: true,
          words: (name) => `${name(true)} feels hot.`,
          touch: (name) => `${name(true)} feels hot.`,
        });
      if (was.wetness !== is.wetness)
        results.push({
          subject: target,
          touchOnly: was.wetness !== "soaked",
          words: (name) => `${name(true)} is drier.`,
          touch: (name) => `${name(true)} feels drier.`,
        });
    }
  }
  return results;
}
