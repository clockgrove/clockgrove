import { decodeOpaqueId, type ObjectId, sentenceName } from "@clockgrove/contracts";
import { guestLabel, type Holder, type WorldState } from "@clockgrove/domain";
import { heardStandingSounds } from "../../standing-sounds.js";
import { screenedByCover } from "../../world/pursuit.js";
import { sensesReaching, visitorBodySenses } from "../body-senses.js";
import type { VisitorFamily } from "../family.js";
import { forceMarks, holdsFast, livingDoor, thingFasteningHold } from "../fastenings.js";
import { describePrints } from "../footprints.js";
import { examinedWriting } from "../know-how.js";
import { knownByFeel } from "../knowledge.js";
import type { Examined } from "../lift-readings.js";
import { burningSpaces, visitorDark, visitorRoomSight } from "../light.js";
import { type CarryingMap, VISITOR_BODY_KIND } from "../loads.js";
import type { FactSense } from "../plain-facts.js";
import { visiblePlayerFacts } from "../player-care.js";
import { playerMap } from "../player-profile.js";
import { type MobilityState, visitorInventory } from "../possessions.js";
import { type Here, resolveVisitorTarget, unknown, visitorInView } from "../reach.js";
import { visitorSpace } from "../rooms.js";
import { knownWays } from "../scene.js";
import { declaredFacts, type ExaminedFact, placeElementFacts } from "../sensed-facts.js";
import {
  EXAMINATION_SENSES,
  type ExaminationSense,
  type Reading,
  readThing,
} from "../thing-readings.js";
import { identifiableItem, nameReading, visitorItem, visitorItemById } from "../things.js";
import { wayShut } from "../ways.js";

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
  heard?: (id: string) => void,
) {
  if (!available.includes("hearing") || !policy.standingSounds?.length) return [];
  const standingSounds =
    objectId === undefined
      ? policy.standingSounds
      : policy.standingSounds.filter((sound) => sound.entityId === objectId);
  if (!standingSounds.length) return [];
  return heardStandingSounds(
    { ...policy, standingSounds },
    visitor.spaceId,
    new Set(burningSpaces(state, visitor.senses, policy)),
    state,
    heard,
  ).map(({ text }) => (/[.!?…]$/u.test(text.trimEnd()) ? text : `${text.trimEnd()}.`));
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
    mark(view ? sentenceName(view) : "something");
  }
  return facts;
}

/** A close look stays on the observer's side of a way. */
function surroundings(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here & { readonly person?: Holder },
  target: string,
  sense?: ExaminationSense,
  heard?: (id: string) => void,
) {
  const { spaceId, personaId } = visitor;
  const { visible, unseenName, dark, sightless } = visitorRoomSight(
    policy,
    spaceId,
    current.state,
    visitor.senses,
  );
  const bodySenses = visitorBodySenses(policy);

  const available = selected(
    bodySenses.filter((by) => visible || by !== "sight"),
    sense,
  );
  const answer = (
    targetId: string,
    named: Parameters<typeof nameReading>[0] & { readonly name: string },
    facts: ExaminedFact[],
    description = "",
    sounds: readonly string[] = [],
  ) => ({
    ok: true as const,
    objectId: decodeOpaqueId(targetId, "ObjectId"),
    choices: informative(facts, { description, sounds }),
    examined: {
      targetId,
      name: named.name,
      ...nameReading(named),
      facts,
      text:
        [
          ...(dark && !sightless && !description ? ["It is too dark to see."] : []),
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
      visible ? room : { name: unseenName },
      [
        ...declaredFacts(policy, spaceId, PLACE, available),
        ...placeElementFacts(policy, current.state, spaceId, available),
        ...localMarks(policy, current, visitor, available),
      ],
      description,
      soundsAt(policy, current.state, visitor, available, undefined, heard),
    );
  }
  const room = visitorSpace(policy, spaceId);
  if (room && (!sense || sense === "look")) {
    const ways = knownWays(policy, room, undefined, visible);
    const exit =
      ways.find(({ name }) => target === `way:${name}`) ?? ways.find(({ name }) => target === name);
    if (exit) {
      const status = wayShut(policy, current.state, spaceId, exit)
        ? "It is shut."
        : dark || visitorDark(policy, exit.to, current.state, visitor.senses)
          ? "It is too dark to see into it."
          : "It is open.";
      return answer(
        `way:${exit.name}`,
        exit,
        [],
        [exit.description, status].filter(Boolean).join(" "),
      );
    }
  }
  if (target === personaId || !visible) return unknown;
  const body = current.state.visitors?.find(
    (b) => b.personaId === target && b.spaceId === spaceId && b.steppedOut?.mode !== "out",
  );
  if (!body || screenedByCover(current.state, spaceId, body.coverId)) return unknown;
  const facts = declaredFacts(
    playerMap(policy, current.state, body),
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
    return answer(target, { name: body.playerName ?? guestLabel(target) ?? "A visitor" }, facts);
  facts.push(
    ...visiblePlayerFacts(
      current.state,
      policy,
      visitor,
      visitor.person ?? { kind: "persona", personaId },
      body,
    ),
  );
  const heldHere = visitorInView(
    policy,
    current,
    { personaId: body.personaId, senses: visitor.senses },
    spaceId,
  );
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
      words: `They carry ${sentenceName(view)}.`,
    });
  }
  return answer(target, { name: body.playerName ?? guestLabel(target) ?? "A visitor" }, facts);
}

/**
 * What a player learns by looking closely at the thing they name, from the world's state and the
 * pack's plain facts: only what their senses reach from where they stand and they know how to read.
 * What they cannot name there is refused as a thing that is not there is.
 */
export function examineThing(
  policy: CarryingMap,
  current: MobilityState,
  visitor: Here & { readonly person?: Holder },
  target: string,
  sense?: ExaminationSense,
  sensed?: { thing: (id: string) => void; sound: (id: string) => void },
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
      ? surroundings(policy, current, visitor, target, sense, sensed?.sound)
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
  if (!thing || !view || !(lit || inHand || knownByFeel(visitor, item))) return unknown;
  const senses = selected(sensesReaching(policy, thing, lit), sense);
  if (senses.length) sensed?.thing(objectId);
  const sounds = soundsAt(policy, current.state, visitor, senses, objectId, sensed?.sound);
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
    examined: { targetId: view.id, name: view.name, ...nameReading(view), text, facts },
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
