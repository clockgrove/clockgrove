import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { guestLabel, type WorldState } from "@clockgrove/domain";
import { audibleStandingSounds } from "../../standing-sounds.js";
import { sensesReaching, visitorBodySenses } from "../body-senses.js";
import { visibleInjury } from "../damage-matter.js";
import { useConditions } from "../effects.js";
import type { VisitorFamily } from "../family.js";
import { forceMarks, holdsFast, livingDoor, thingFasteningHold } from "../fastenings.js";
import { describePrints } from "../footprints.js";
import { examinedWriting } from "../know-how.js";
import { burningSpaces, visitorDark } from "../light.js";
import {
  type CarryingMap,
  feltMass,
  VISITOR_BODY_KIND,
  visitorFact,
  visitorFactRecord,
} from "../loads.js";
import { type FactSense, type FactValue, factInWords, THING_FACTS_SENSED } from "../plain-facts.js";
import { type MobilityState, visitorInventory } from "../possessions.js";
import { type Here, resolveVisitorTarget, unknown, visitorInView } from "../reach.js";
import { visitorSpace } from "../rooms.js";
import { declaredFacts, type ExaminedFact, placeElementFacts } from "../sensed-facts.js";
import {
  ALTERED,
  EXAMINATION_SENSES,
  type ExaminationSense,
  type Reading,
  readThing,
} from "../thing-readings.js";
import { identifiableItem, visitorItem, visitorItemById } from "../things.js";

export { EXAMINATION_SENSES, type ExaminationSense };

const channel = {
  look: "sight",
  listen: "hearing",
  touch: "touch",
  smell: "smell",
  taste: "taste",
} as const;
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
          ...((!sense || sense === "look") && description ? [description] : []),
          ...(!sense || sense === "listen" ? sounds : []),
          ...facts.map(({ words }) => words),
        ].join(" ") || "You notice nothing more about it.",
    },
  });
  if (target === "here" || target === spaceId) {
    const room = visitorSpace(policy, spaceId);
    if (!room) return unknown;
    const description = available.includes("sight")
      ? [
          room.description,
          describePrints(current.state, spaceId).trim(),
          ...room.exits.map(({ name }) => {
            const hold = livingDoor(policy, current.state, spaceId, name);
            return hold && holdsFast(hold)
              ? `The way ${name} is held shut.`
              : `There is a way ${name}.`;
          }),
        ]
          .filter(Boolean)
          .join(" ")
      : "";
    return answer(
      spaceId,
      visible ? room.name : "Darkness",
      [
        ...declaredFacts(policy, spaceId, PLACE, available),
        ...placeElementFacts(policy, current.state, spaceId, available),
        ...localMarks(policy, current, visitor, available),
      ],
      description,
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
  contact: "pickup" | "together" | { containerId: ObjectId } = "pickup",
): Examined | undefined {
  if (!visitorBodySenses(policy).includes("touch")) return;
  const hidden = THING_FACTS_SENSED.touch.filter(
    (fact) => visitorFactRecord(policy, id, fact)?.secret,
  );
  if (!hidden.length) return;
  const reached = visitorInView(policy, current, visitor, visitor.spaceId)?.get(id);
  if (!reached || reached.held) return;
  if (contact === "pickup" && !reached.loose) return;
  if (
    typeof contact === "object" &&
    reached.entity.containment?.containerId !== contact.containerId
  )
    return;
  const item = visitorItemById(policy, id);
  const view =
    item &&
    visitorItem(
      policy,
      visitor,
      item,
      !visitorDark(policy, visitor.spaceId, current.state, visitor.senses),
      reached.entity,
    );
  if (!view) return;
  return liftReading(policy, current.state, reached.entity, view.id, view.name, hidden);
}

/** A bearer guided to the load by another can feel it without learning its identity. */
export function feltByBearer(policy: CarryingMap, state: WorldState, id: ObjectId, handle: string) {
  if (!visitorBodySenses(policy).includes("touch")) return;
  const entity = state.entities.find((thing) => thing.objectId === id);
  if (!entity) return;
  return liftReading(
    policy,
    state,
    entity,
    handle,
    "something",
    THING_FACTS_SENSED.touch.filter((fact) => visitorFactRecord(policy, id, fact)?.secret),
  );
}

function liftReading(
  policy: CarryingMap,
  state: WorldState,
  entity: WorldState["entities"][number],
  targetId: string,
  name: string,
  hidden: readonly (typeof THING_FACTS_SENSED.touch)[number][],
): Examined | undefined {
  const id = entity.objectId;
  const strength = visitorFact(policy, VISITOR_BODY_KIND, "strength");
  const facts: ExaminedFact[] = [];
  for (const fact of hidden) {
    if (state.elements?.things[id]?.ash && fact !== "mass") continue;
    const injury = fact === "condition" ? visibleInjury(policy, entity, true).injury : undefined;
    const value = injury ?? visitorFact(policy, id, fact);
    if (value === undefined) continue;
    if (
      fact === "condition" &&
      !injury &&
      useConditions(entity.useCondition).some((change) => ALTERED.has(change.value))
    )
      continue;
    const felt =
      fact === "mass"
        ? feltMass(policy, state, id, true)
        : fact === "material"
          ? (entity.physics?.material ?? value)
          : value;
    if (felt !== undefined)
      facts.push({ fact, senses: ["touch"], ...factInWords(fact, felt as FactValue, strength) });
  }
  if (!facts.length) return;
  return {
    targetId,
    name,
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
  visitor: Here & { readonly person?: import("@clockgrove/domain").Holder },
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
  const sounds = soundsAt(policy, current.state, visitor, senses, objectId);
  const { facts, text, seen, tasted, writing } = readThing(
    policy,
    current.state,
    visitor,
    thing,
    inHand,
    senses,
    { description: view.description, sense, sounds },
  );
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
