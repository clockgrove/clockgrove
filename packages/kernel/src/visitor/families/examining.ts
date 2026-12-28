import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  amountInWords,
  amountKind,
  countInWords,
  guestLabel,
  hasCharacter,
  personaHolder,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { audibleStandingSounds } from "../../standing-sounds.js";
import { COUNTED_BY, sensesReaching, visitorBodySenses } from "../body-senses.js";
import { visitorCondition } from "../condition.js";
import { visibleInjury } from "../damage-matter.js";
import { useConditions } from "../effects.js";
import type { VisitorFamily } from "../family.js";
import { forceMarks, livingDoor, thingFasteningHold } from "../fastenings.js";
import { examinedWriting } from "../know-how.js";
import { burningSpaces, visitorDark } from "../light.js";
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
import {
  declaredFacts,
  type ExaminedFact,
  placeElementFacts,
  sensedElements,
} from "../sensed-facts.js";
import { identifiableItem, visitorItem, visitorItemById } from "../things.js";

export const EXAMINATION_SENSES = ["look", "listen", "touch", "smell", "taste"] as const;
export type ExaminationSense = (typeof EXAMINATION_SENSES)[number];
const channel = {
  look: "sight",
  listen: "hearing",
  touch: "touch",
  smell: "smell",
  taste: "taste",
} as const;
type Reading = Omit<ExaminedFact, "senses"> & { readonly senses: readonly (FactSense | "taste")[] };

function informative(
  facts: readonly Reading[],
  {
    description = "",
    taste = false,
    sounds = [],
  }: { description?: string; taste?: boolean; sounds?: readonly string[] },
) {
  const told = new Set(facts.flatMap((fact) => fact.senses));
  if (description) told.add("sight");
  if (taste) told.add("taste");
  if (sounds.length) told.add("hearing");
  return EXAMINATION_SENSES.filter((choice) => told.has(channel[choice]));
}

function selected(available: readonly FactSense[], sense?: ExaminationSense) {
  return sense ? available.filter((by) => by === channel[sense]) : available;
}

/** What looking closely or lifting told one player. Nothing in it says that more was left untold. */
export interface Examined {
  /** The subject by the public handle this player names it by. */
  readonly targetId: string;
  readonly name: string;
  readonly text: string;
  readonly facts: readonly Reading[];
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
  const { ash, condition, injury, burning } = visitorCondition(policy, state, thing);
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
    ...(burning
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

const PLACE = {
  light: ["sight"],
  weather: ["sight", "smell", "hearing"],
  ground: ["sight", "touch"],
  grip: ["sight", "touch"],
  passages: ["sight", "hearing"],
  footing: ["sight", "touch"],
} as const;

/** Listening to one named source does not identify any other sound in the room. */
function soundsAt(
  policy: CarryingMap,
  state: WorldState,
  visitor: Here,
  available: readonly FactSense[],
  objectId?: string,
) {
  if (!available.includes("hearing") || !policy.standingSounds?.length) return [];
  const standingSounds =
    objectId === undefined
      ? policy.standingSounds
      : policy.standingSounds.filter((sound) => sound.entityId === objectId);
  if (!standingSounds.length) return [];
  return audibleStandingSounds(
    { ...policy, standingSounds },
    visitor.spaceId,
    new Set(burningSpaces(state, visitor.senses, policy)),
    state,
  );
}

/** A broken hold can be felt without identifying the hidden thing it belongs to. */
function localMarks(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  available: readonly FactSense[],
): ExaminedFact[] {
  const senses = available.filter((by) => by === "sight" || by === "touch");
  if (!senses.length || !policy.fastenings?.length) return [];
  const { state } = current;
  if (!state.fastenings?.latches) return [];
  const { spaceId } = visitor;
  const before = { ...state.fastenings, spaceId };
  const visible = senses.includes("sight");
  const facts: ExaminedFact[] = [];
  function mark(subject: string) {
    facts.push({
      fact: "force",
      senses,
      value: "broken",
      words: `There are marks of force on ${subject}.`,
    });
  }
  for (const exit of visitorSpace(policy, spaceId)?.exits ?? []) {
    if (forceMarks(livingDoor(policy, state, spaceId, exit.name)))
      mark(visible ? exit.name : "a passage");
  }
  const local = visitorInView(policy, current, visitor, spaceId);
  for (const { on, id } of policy.fastenings) {
    if (
      state.fastenings.latches[id] !== "broken" ||
      !("entityId" in on) ||
      !local?.has(on.entityId) ||
      !forceMarks(thingFasteningHold(policy.fastenings, before, on.entityId, state))
    )
      continue;
    const nearby = local.get(on.entityId);
    const view = identifiableItem(
      policy,
      visitor,
      on.entityId,
      visible,
      nearby?.held,
      nearby?.entity,
    );
    mark(view?.name ?? "something");
  }
  return facts;
}

/** Only the current room and bodies visible here can be named alongside things. */
function surroundings(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here,
  target: string,
  sense?: ExaminationSense,
) {
  const { spaceId, personaId } = visitor;
  const lit = !visitorDark(policy, spaceId, current.state, visitor.senses);
  const bodySenses = visitorBodySenses(policy);
  const visible = lit && bodySenses.includes("sight");
  const available = selected(
    bodySenses.filter((by) => lit || by !== "sight"),
    sense,
  );
  const answer = (
    targetId: string,
    name: string,
    facts: ExaminedFact[],
    description = "",
    sounds: readonly string[] = [],
  ) => ({
    ok: true as const,
    objectId: decodeOpaqueId(targetId, "ObjectId"),
    choices: informative(facts, { description, sounds }),
    examined: {
      targetId,
      name,
      facts,
      text:
        [
          ...(sense === "look" && description ? [description] : []),
          ...(sense === "listen" ? sounds : []),
          ...facts.map(({ words }) => words),
        ].join(" ") || "You notice nothing more about it.",
    },
  });
  if (target === "here" || target === spaceId) {
    const room = visitorSpace(policy, spaceId);
    if (!room) return unknown;
    return answer(
      spaceId,
      visible ? room.name : "Darkness",
      [
        ...declaredFacts(policy, spaceId, PLACE, available),
        ...placeElementFacts(policy, current.state, spaceId, available),
        ...localMarks(policy, current, visitor, available),
      ],
      visible ? room.description : "",
      soundsAt(policy, current.state, visitor, available),
    );
  }
  if (target === personaId || !visible) return unknown;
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
  if (!available.includes("sight"))
    return answer(target, body.playerName ?? guestLabel(target) ?? "A visitor", facts);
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
  sense?: ExaminationSense,
):
  | {
      readonly ok: true;
      readonly objectId: ObjectId;
      readonly examined: Examined;
      readonly choices: readonly ExaminationSense[];
      readonly learned?: ReturnType<typeof examinedWriting>["learned"];
    }
  | { readonly ok: false; readonly code: string; readonly reason: string } {
  const found = resolveVisitorTarget(policy, current, visitor, target);
  if (!found.ok)
    return found.code === "unknown-target"
      ? surroundings(policy, current, visitor, target, sense)
      : found;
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
  const senses = selected(sensesReaching(policy, thing, lit), sense);
  const own = visitorFact(policy, VISITOR_BODY_KIND, "senses") ?? policy.bodySenses;
  const canTaste =
    (sense === undefined || sense === "taste") &&
    !hasCharacter(thing) &&
    (!Array.isArray(own) || own.includes("taste"));
  let tasted = false;
  const facts: Reading[] = factsOf(policy, current.state, thing, inHand).flatMap(
    ({ by, fact, value, words }) => {
      const told: (FactSense | "taste")[] = senses.filter((sense) => by.includes(sense));
      if (canTaste && by.includes("smell") && (fact === "material" || fact === "condition")) {
        tasted = true;
        if (sense === "taste") told.push("taste");
      }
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
      thingFasteningHold(
        policy.fastenings ?? [],
        current.state.fastenings ?? {},
        objectId,
        current.state,
      ),
    );
  if (marks)
    facts.push({
      fact: "force",
      value: "broken",
      words: marks.trim(),
      senses: senses.filter((by) => by === "sight" || by === "touch"),
    });
  const sounds = soundsAt(policy, current.state, visitor, senses, objectId);
  const text = [
    ...(seen ? [view.description] : []),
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
    ok: true,
    objectId,
    choices: informative(facts, {
      description: seen ? view.description : "",
      taste: tasted,
      sounds,
    }),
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
