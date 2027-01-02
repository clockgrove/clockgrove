import {
  amountInWords,
  amountKind,
  countInWords,
  hasCharacter,
  personaHolder,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { COUNTED_BY, sensesReaching } from "./body-senses.js";
import { visitorCondition } from "./condition.js";
import { useConditions } from "./effects.js";
import { forceMarks, thingFasteningHold } from "./fastenings.js";
import { examinedWriting } from "./know-how.js";
import {
  type CarryingMap,
  feltMass,
  VISITOR_BODY_KIND,
  visitorFact,
  visitorFactRecord,
} from "./loads.js";
import {
  FACT_SENSES,
  type FactSense,
  type FactValue,
  factInWords,
  THING_FACTS_SENSED,
} from "./plain-facts.js";
import { ceilingOf } from "./possessions.js";
import type { Here } from "./reach.js";
import { type ExaminedFact, sensedElements } from "./sensed-facts.js";

export const EXAMINATION_SENSES = ["look", "listen", "touch", "smell", "taste"] as const;
export type ExaminationSense = (typeof EXAMINATION_SENSES)[number];
export type Reading = Omit<ExaminedFact, "senses"> & {
  readonly senses: readonly (FactSense | "taste")[];
};

/** The facts told of any thing, in the order they are told. */
const TOLD = ["mass", "size", "material", "condition", "bears", "moves"] as const;
/** Where the pack put a thing at first: told only of what nobody can have moved since. */
const PLACED = ["heldBy", "restsOn"] as const;
/** The changes after which the condition a thing began in no longer holds. */
export const ALTERED: ReadonlySet<string> = new Set(["marked", "opened", "broken", "consumed"]);

type Learned = Omit<ExaminedFact, "senses"> & { readonly by: readonly FactSense[] };

/**
 * A thing's plain facts as the world holds them now, before any sense is asked. How many there are
 * of an amount is counted only for whoever holds it, as `countedAmounts` does.
 */
function factsOf(
  policy: CarryingMap,
  state: WorldState,
  thing: WorldEntity,
  inHand: boolean,
): Learned[] {
  const strength = visitorFact(policy, VISITOR_BODY_KIND, "strength");
  const tell = (fact: string, by: readonly FactSense[], value: unknown): Learned[] =>
    value === undefined ? [] : [{ fact, by, ...factInWords(fact, value as FactValue, strength) }];
  const authored = (fact: string, subject: string = thing.objectId) => {
    const record = visitorFactRecord(policy, subject, fact);
    return record?.secret ? undefined : record?.value;
  };
  const sensed = (fact: string) =>
    FACT_SENSES.filter((sense) => (THING_FACTS_SENSED[sense] as readonly string[]).includes(fact));
  const { ash, condition, injury, burning, lit } = visitorCondition(policy, state, thing);
  if (ash)
    return [
      ...tell("mass", sensed("mass"), feltMass(policy, state, thing.objectId)),
      {
        fact: "condition",
        by: ["sight", "touch", "smell"],
        value: "ash",
        words: ash,
      },
    ];
  // What was divided off an amount is made of what that is made of.
  const source = thing.partOf ?? thing.objectId;
  const material = visitorFactRecord(policy, source, "material")?.secret
    ? undefined
    : (thing.physics?.material ?? authored("material", source));
  const changes = useConditions(condition);
  const altered = changes.some(({ value }) => ALTERED.has(value));
  const kind =
    thing.individual === undefined ? amountKind(policy, thing.resource?.kind) : undefined;
  const fixed = ceilingOf(policy, thing.archetypeId) === "anchored";
  return [
    ...[...TOLD, ...(fixed ? PLACED : [])].flatMap((fact) =>
      tell(
        fact,
        sensed(fact),
        fact === "mass"
          ? feltMass(policy, state, thing.objectId)
          : fact === "material"
            ? material
            : fact === "condition"
              ? (injury ?? (altered ? undefined : authored(fact)))
              : authored(fact),
      ),
    ),
    ...changes.map((change) => ({
      fact: "condition",
      by: ["sight", "touch"] as const,
      ...change,
    })),
    ...(lit
      ? [
          {
            fact: "condition",
            by: burning ? (["sight", "touch"] as const) : (["sight"] as const),
            value: burning ? "burning" : "lit",
            words: burning ? "It is burning." : "It is lit.",
          },
        ]
      : []),
    ...(kind
      ? [
          {
            fact: "amount",
            by: COUNTED_BY,
            value: inHand ? thing.resource!.quantity : countInWords(thing.resource!.quantity),
            words: amountInWords(kind, thing.resource!.quantity),
          },
        ]
      : []),
  ];
}

/** Read an already identified, reachable thing without resolving its public handle a second time. */
export function readThing(
  policy: CarryingMap,
  state: WorldState,
  visitor: Here & { readonly person?: import("@clockgrove/domain").Holder },
  thing: WorldEntity,
  inHand: boolean,
  senses: readonly FactSense[],
  {
    description = "",
    sense,
    sounds = [],
  }: { description?: string; sense: ExaminationSense | undefined; sounds?: readonly string[] },
) {
  const { objectId } = thing;
  const own =
    visitor.person?.kind === "character"
      ? policy.bodySenses
      : (visitorFact(policy, VISITOR_BODY_KIND, "senses") ?? policy.bodySenses);
  const canTaste =
    (sense === undefined || sense === "taste") &&
    !hasCharacter(thing) &&
    (!Array.isArray(own) || own.includes("taste"));
  let tasted = false;
  const facts: Reading[] = factsOf(policy, state, thing, inHand).flatMap(
    ({ by, fact, value, words }) => {
      const told: (FactSense | "taste")[] = senses.filter((sense) => by.includes(sense));
      if (canTaste && by.includes("smell") && (fact === "material" || fact === "condition")) {
        tasted = true;
        if (sense === "taste") told.push("taste");
      }
      return told.length ? [{ fact, senses: told, value, words }] : [];
    },
  );
  const elements = state.elements;
  const reading = elements?.things[objectId];
  if (reading && !policy.secretElements?.has(objectId)) {
    const fuel = elements?.fuels.find((f) => f.id === objectId);
    facts.push(...sensedElements(reading, fuel, senses));
  }
  const seen = senses.includes("sight") && !reading?.ash;
  const writing = seen
    ? examinedWriting(policy, state, visitor.person ?? personaHolder(visitor.personaId), objectId)
    : undefined;
  if (writing?.words)
    facts.push({ fact: "writing", senses: ["sight"], ...factInWords("writing", writing.words) });
  // What an act made or divided off already says how many it is in its description.
  // Fire can be sensed both as heat and as a condition. Keep both facts but say it once.
  const flame = facts.some(({ fact, value }) => fact === "condition" && value === "burning");
  const more = facts.filter(
    ({ fact, value }) =>
      !(seen && thing.made && fact === "amount") &&
      !(flame && fact === "heat" && value === "burning"),
  );
  const marks =
    (seen || senses.includes("touch")) &&
    forceMarks(
      thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, objectId, state),
    );
  if (marks)
    facts.push({
      fact: "force",
      value: "broken",
      words: marks.trim(),
      senses: senses.filter((by) => by === "sight" || by === "touch"),
    });
  const text = [
    ...(seen ? [description] : []),
    ...(sense === "listen" ? sounds : []),
    ...(marks ? [marks.trim()] : []),
    ...(more.length
      ? more.map(({ words }) => words)
      : marks || writing?.notice || (sense === "listen" && sounds.length)
        ? []
        : ["You notice nothing more about it."]),
    ...(writing?.notice ? [writing.notice] : []),
  ].join(" ");
  return {
    facts,
    text,
    seen,
    tasted,
    writing,
  };
}

/** Only what feeling a loose find can tell, even when the room is lit for another visitor. */
export function touchDescription(
  policy: CarryingMap,
  state: WorldState,
  visitor: Here,
  thing: WorldEntity,
) {
  const senses = sensesReaching(policy, thing, false).filter((sense) => sense === "touch");
  return readThing(policy, state, visitor, thing, false, senses, { sense: "touch" }).text;
}
