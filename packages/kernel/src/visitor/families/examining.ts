import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  amountInWords,
  amountKind,
  countInWords,
  guestLabel,
  personaHolder,
  type ThingElements,
  type WorldElements,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { COUNTED_BY, sensesReaching, visitorBodySenses } from "../body-senses.js";
import { visibleInjury } from "../damage-matter.js";
import { useConditions } from "../effects.js";
import type { VisitorFamily } from "../family.js";
import { forceMarks, thingFasteningHold } from "../fastenings.js";
import { examinedWriting } from "../know-how.js";
import { visitorDark } from "../light.js";
import {
  type CarryingMap,
  feltMass,
  VISITOR_BODY_KIND,
  visitorFact,
  visitorFactRecord,
} from "../loads.js";
import {
  FACT_SENSES,
  type FactSense,
  type FactValue,
  factInWords,
  THING_FACTS_SENSED,
} from "../plain-facts.js";
import { ceilingOf, type MobilityState, visitorInventory } from "../possessions.js";
import { type Here, resolveVisitorTarget, unknown, visitorInView } from "../reach.js";
import { visitorSpace } from "../rooms.js";
import { ASH_DESCRIPTION, visitorItem, visitorItemById } from "../things.js";

/** One fact a player learned by the senses that told it. */
export interface ExaminedFact {
  readonly fact: string;
  readonly senses: readonly FactSense[];
  readonly value: FactValue;
  readonly words: string;
}

/** What looking closely or lifting told one player. Nothing in it says that more was left untold. */
export interface Examined {
  /** The subject by the public handle this player names it by. */
  readonly targetId: string;
  readonly name: string;
  readonly text: string;
  readonly facts: readonly ExaminedFact[];
}

/** The facts told of any thing, in the order they are told. */
const TOLD = ["mass", "size", "material", "condition", "bears", "moves"] as const;
/** Where the pack put a thing at first: told only of what nobody can have moved since. */
const PLACED = ["heldBy", "restsOn"] as const;
/** The changes after which the condition a thing began in no longer holds. */
const ALTERED: ReadonlySet<string> = new Set(["marked", "opened", "broken", "consumed"]);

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
  if (state.elements?.things[thing.objectId]?.ash)
    return [
      ...tell("mass", sensed("mass"), feltMass(policy, state, thing.objectId)),
      {
        fact: "condition",
        by: ["sight", "touch", "smell"],
        value: "ash",
        words: ASH_DESCRIPTION,
      },
    ];
  // What was divided off an amount is made of what that is made of.
  const source = thing.partOf ?? thing.objectId;
  const material = visitorFactRecord(policy, source, "material")?.secret
    ? undefined
    : (thing.physics?.material ?? authored("material", source));
  const { condition, injury } = visibleInjury(policy, thing);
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
    ...(thing.burning
      ? [
          {
            fact: "condition",
            by: ["sight", "touch"] as const,
            value: "burning",
            words: "It is burning.",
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

/** A material reading never includes the setter, elapsed burn time or sealed rules. */
export function sensedElements(
  thing: ThingElements,
  fuel: WorldElements["fuels"][number] | undefined,
  available: readonly FactSense[],
): ExaminedFact[] {
  const facts: ExaminedFact[] = [];
  const tell = (fact: string, value: string | number, words: string, ...by: FactSense[]) => {
    const senses = available.filter((sense) => by.includes(sense));
    if (senses.length) facts.push({ fact, value, words, senses });
  };
  const { heat, wetness, ash, holds, amount = 0 } = thing;
  if (wetness === "soaked") tell("wetness", wetness, "It is soaked through.", "sight", "touch");
  else tell("wetness", wetness, `It feels ${wetness}.`, "touch");
  switch (heat) {
    case "cold":
    case "warm":
      tell("heat", heat, `It feels ${heat}.`, "touch");
      break;
    case "frozen":
      tell("heat", heat, "It is frozen.", "sight", "touch");
      break;
    case "hot":
      if (fuel?.material === "wax")
        tell("heat", heat, "It is hot and has gone soft.", "sight", "touch");
      else tell("heat", heat, "It is hot to the touch.", "touch");
      break;
    case "burning":
      tell("heat", heat, "It is burning.", "sight", "touch", "smell");
      break;
    case "charred":
      if (ash) tell("heat", heat, "It has burned to ash.", "sight", "touch", "smell");
      else tell("heat", heat, "It is charred.", "sight", "smell");
      break;
  }
  if (!ash && fuel?.capacity !== undefined) {
    tell(
      "holds",
      holds ?? "nothing",
      holds ? `It holds ${holds}.` : "It is empty.",
      "sight",
      "touch",
    );
    tell("amount", amount, `It holds ${amount} of ${fuel.capacity} measures.`, "sight");
  }
  return facts;
}

const PLACE = {
  light: ["sight"],
  weather: ["sight", "smell", "hearing"],
  ground: ["sight", "touch"],
  grip: ["sight", "touch"],
  passages: ["sight", "hearing"],
  footing: ["sight", "touch"],
} as const;

const EXPOSURE = {
  sky: ["sight", "hearing"],
  water: ["sight", "touch"],
} as const;

function declaredFacts(
  policy: CarryingMap,
  subject: string,
  channels: Readonly<Record<string, readonly FactSense[]>>,
  available: readonly FactSense[],
  current?: Readonly<Record<string, string | undefined>>,
): ExaminedFact[] {
  return Object.entries(channels).flatMap(([fact, by]) => {
    const record = visitorFactRecord(policy, subject, fact);
    const senses = available.filter((sense) => by.includes(sense));
    const value = current?.[fact] ?? record?.value;
    if (!senses.length || record?.secret || value === undefined) return [];
    return [{ fact, senses, ...factInWords(fact, value as FactValue) }];
  });
}

/** A moving water mark overrides the pack even when the last water has drained. */
export function placeElementFacts(
  policy: CarryingMap,
  state: WorldState,
  spaceId: string,
  available: readonly FactSense[],
): ExaminedFact[] {
  const { elements } = state;
  const sky = visitorFact(policy, spaceId, "sky");
  const raining =
    (sky !== undefined || elements !== undefined) &&
    sky !== "covered" &&
    !elements?.covered?.includes(spaceId) &&
    state.weather?.rainIntensity > 0;
  const water =
    elements?.water.find(([id]) => id === spaceId)?.[1] ??
    (elements?.waters?.some((body) => body.spaceId === spaceId) ? "none" : undefined);
  return declaredFacts(policy, spaceId, EXPOSURE, available, {
    sky: raining ? "rain" : undefined,
    water,
  });
}

/** Only the current room and bodies visible here can be named alongside things. */
function surroundings(policy: CarryingMap, current: MobilityState, visitor: Here, target: string) {
  const { spaceId, personaId } = visitor;
  const lit = !visitorDark(policy, spaceId, current.state, visitor.senses);
  const available = visitorBodySenses(policy).filter((sense) => lit || sense !== "sight");
  const answer = (targetId: string, name: string, facts: ExaminedFact[]) => ({
    ok: true as const,
    objectId: decodeOpaqueId(targetId, "ObjectId"),
    examined: {
      targetId,
      name,
      facts,
      text: facts.map(({ words }) => words).join(" ") || "You notice nothing more about it.",
    },
  });
  if (target === "here" || target === spaceId) {
    const room = visitorSpace(policy, spaceId);
    if (!room) return unknown;
    return answer(spaceId, lit ? room.name : "Darkness", [
      ...declaredFacts(policy, spaceId, PLACE, available),
      ...placeElementFacts(policy, current.state, spaceId, available),
    ]);
  }
  if (target === personaId || !available.includes("sight")) return unknown;
  const body = current.state.visitors?.find(
    (b) => b.personaId === target && b.spaceId === spaceId && b.steppedOut?.mode !== "out",
  );
  if (!body) return unknown;
  const facts = declaredFacts(
    policy,
    VISITOR_BODY_KIND,
    {
      hands: ["sight"],
      reach: ["sight"],
      strength: ["sight"],
      height: ["sight"],
    },
    available,
  );
  const heldHere = visitorInView(policy, current, body, spaceId);
  const seen = new Set<string>();
  for (const id of visitorInventory(current.possessions, body.personaId)) {
    if (!heldHere?.get(id)?.held) continue;
    const item = visitorItemById(policy, id);
    const view = item && visitorItem(policy, visitor, item, true);
    if (!view || seen.has(view.id)) continue;
    seen.add(view.id);
    facts.push({
      fact: "carries",
      senses: ["sight"],
      value: view.name,
      words: `They carry ${view.name}.`,
    });
  }
  return answer(target, body.playerName ?? guestLabel(target) ?? "A visitor", facts);
}

/** Only a physical pickup attempt can reveal the hidden qualities of the thing itself. */
export function feltOnLift(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  id: ObjectId,
): Examined | undefined {
  if (!visitorBodySenses(policy).includes("touch")) return;
  const hidden = THING_FACTS_SENSED.touch.filter(
    (fact) => visitorFactRecord(policy, id, fact)?.secret,
  );
  if (!hidden.length) return;
  const reached = visitorInView(policy, current, visitor, visitor.spaceId)?.get(id);
  if (!reached?.loose || reached.held) return;
  const item = visitorItemById(policy, id);
  const view =
    item &&
    visitorItem(
      policy,
      visitor,
      item,
      !visitorDark(policy, visitor.spaceId, current.state, visitor.senses),
    );
  if (!view) return;
  const strength = visitorFact(policy, VISITOR_BODY_KIND, "strength");
  const facts: ExaminedFact[] = [];
  for (const fact of hidden) {
    if (current.state.elements?.things[id]?.ash && fact !== "mass") continue;
    const injury =
      fact === "condition" ? visibleInjury(policy, reached.entity, true).injury : undefined;
    const value = injury ?? visitorFact(policy, id, fact);
    if (value === undefined) continue;
    if (
      fact === "condition" &&
      !injury &&
      useConditions(reached.entity.useCondition).some((change) => ALTERED.has(change.value))
    )
      continue;
    const felt =
      fact === "mass"
        ? feltMass(policy, current.state, id, true)
        : fact === "material"
          ? (reached.entity.physics?.material ?? value)
          : value;
    if (felt !== undefined)
      facts.push({ fact, senses: ["touch"], ...factInWords(fact, felt as FactValue, strength) });
  }
  if (!facts.length) return;
  return {
    targetId: view.id,
    name: view.name,
    facts,
    text: facts.map(({ words }) => words).join(" "),
  };
}

/**
 * What a player learns by looking closely at the thing they name, from the world's state and the
 * pack's plain facts: only what their senses reach from where they stand and they know how to read.
 * What they cannot name there is refused as a thing that is not there is.
 */
export function examineThing(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  target: string,
):
  | {
      readonly ok: true;
      readonly objectId: ObjectId;
      readonly examined: Examined;
      readonly learned?: ReturnType<typeof examinedWriting>["learned"];
    }
  | { readonly ok: false; readonly code: string; readonly reason: string } {
  const found = resolveVisitorTarget(policy, current, visitor, target);
  if (!found.ok)
    return found.code === "unknown-target" ? surroundings(policy, current, visitor, target) : found;
  const { objectId } = found;
  const item = visitorItemById(policy, objectId);
  const thing = current.state.entities.find((entity) => entity.objectId === objectId);
  const lit = !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
  const view = item && visitorItem(policy, visitor, item, lit, thing);
  const inHand = current.possessions.some(
    ({ objectId: held, holder }) =>
      held === objectId && holder.kind === "persona" && holder.personaId === visitor.personaId,
  );
  // In the dark only what is in hand, or was found by touch or ear, can be told from the rest.
  if (!thing || !view || !(lit || inHand || item.discoverBy)) return unknown;
  const senses = sensesReaching(policy, thing, lit);
  const facts: ExaminedFact[] = factsOf(policy, current.state, thing, inHand).flatMap(
    ({ by, fact, value, words }) => {
      const told = senses.filter((sense) => by.includes(sense));
      return told.length ? [{ fact, senses: told, value, words }] : [];
    },
  );
  const elements = current.state.elements;
  const reading = elements?.things[objectId];
  if (reading && !policy.secretElements?.has(objectId)) {
    const fuel = elements?.fuels.find((f) => f.id === objectId);
    facts.push(...sensedElements(reading, fuel, senses));
  }
  const seen = senses.includes("sight") && !reading?.ash;
  const writing = seen
    ? examinedWriting(policy, current.state, personaHolder(visitor.personaId), objectId)
    : undefined;
  if (writing?.words)
    facts.push({ fact: "writing", senses: ["sight"], ...factInWords("writing", writing.words) });
  // What an act made or divided off already says how many it is in its description.
  const more = facts.filter(({ fact }) => !(seen && thing.made && fact === "amount"));
  const marks =
    seen &&
    forceMarks(
      thingFasteningHold(
        policy.fastenings ?? [],
        current.state.fastenings ?? {},
        objectId,
        current.state,
      ),
    );
  const text = [
    ...(seen ? [view.description] : []),
    ...(marks ? [marks.trim()] : []),
    ...(more.length
      ? more.map(({ words }) => words)
      : marks || writing?.notice
        ? []
        : ["You notice nothing more about it."]),
    ...(writing?.notice ? [writing.notice] : []),
  ].join(" ");
  return {
    ok: true,
    objectId,
    examined: { targetId: view.id, name: view.name, text, facts },
    ...(writing?.learned.length && { learned: writing.learned }),
  };
}

declare module "../family.js" {
  interface VisitorFamilies {
    examining: true;
  }
}

export const examiningFamily: VisitorFamily<"examining"> = {
  id: "examining",
  timeless: ["examine"],
  lengths: { examine: 0 },
};
