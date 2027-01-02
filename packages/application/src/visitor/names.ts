import { decodeOpaqueId } from "@clockgrove/contracts";
import { amountKind, isBuiltInKind, isCharacter, visitorNameKey } from "@clockgrove/domain";
import {
  commonsLotNames,
  commonsVisitorMap,
  knownWays,
  lookAsVisitor,
  visitorItemById,
  visitorMatches,
  visitorNames,
  visitorQuestion,
  visitorRoomSight,
  visitorSpace,
} from "@clockgrove/kernel";
import { refused, type VisitorAct } from "./act.js";
import type { VisitorAccepted, VisitorActFields, VisitorPlace } from "./family.js";
import { isRecord } from "./reading.js";

type Decision = VisitorAccepted & VisitorActFields;
type Choice = { id: string; name: string };

// Only operand fields of decoded acts. Never search the player's words, new labels,
// confirmations, transition facts or a task about a different room.
export const thingFields = new Set([
  "objectId",
  "withObjectId",
  "sourceObjectId",
  "containerId",
  "toolId",
  "targetId",
  "materialId",
  "target",
  "into",
  "with",
  "stockId",
  "purseId",
  "goodsId",
  "tillId",
  "receiveId",
  "give",
  "want",
  "restore",
]);
const people = new Set([
  "characterId",
  "shove",
  "askedResident",
  "recipientActorId",
  "addressedId",
  "personId",
  "to",
]);
const hands = new Set(["drop", "give", "wear", "remove", "eat", "drink"]);

/** No thing has a control character in its name or ID, so an ID behind one finds nothing. */
const NOWHERE = "\u0000";

export function exitMatches(
  exits: readonly { name: string; destination?: string }[],
  word: string,
) {
  return visitorMatches(
    exits.map((way) => ({ id: way.name, name: way.destination ?? way.name })),
    word,
  );
}

// Before the locked look, include every possible match, even a remembered name
// that differs from today's. Only the look can decide which names are visible.
export function exitDestinations(
  { policy, world, personaId, anchor, places }: VisitorPlace,
  word: unknown,
) {
  if (typeof word !== "string" || anchor === undefined) return [];
  const { spaces } = commonsVisitorMap(
    policy,
    world.commons,
    personaId,
    world.simulationTime,
    anchor,
  );
  const exits = spaces.find((room) => room.id === anchor)?.exits ?? [];
  return exits.flatMap(({ name, to }) => {
    const current = spaces.find((room) => room.id === to)?.name ?? name;
    const remembered = places?.find((place) => place.spaceId === to)?.name ?? name;
    return exitMatches(
      [
        { name, destination: current },
        { name, destination: remembered },
      ],
      word,
    ).length
      ? [decodeOpaqueId(to, "SpaceId")]
      : [];
  });
}

export function roomMatches(
  {
    policy,
    world,
    personaId,
    anchor,
  }: Pick<VisitorPlace, "policy" | "world" | "personaId" | "anchor">,
  word: string,
) {
  const mine = new Set(
    world.commons?.owners
      .filter((owner) => owner.personaIds.includes(personaId))
      .map((owner) => owner.spaceId),
  );
  if (anchor) mine.add(anchor);
  const aliases = [
    ...commonsLotNames(policy, mine),
    ...(world.commons?.rooms ?? [])
      .filter(({ spaceId }) => mine.has(spaceId))
      .map(({ spaceId: id, name }) => ({ id, name })),
  ];
  return [...new Map(visitorMatches(aliases, word).map((room) => [room.id, room])).values()];
}

/** Name the operands after admission, using only this visitor's locked view. */
export function namedAct(act: VisitorAct, decision: Decision) {
  const { policy, current, spaceId, state } = act;
  let view = decision.referee ? visitorNames(policy, current, act, spaceId) : undefined;
  let question: ReturnType<typeof visitorQuestion> | undefined;
  const find = (
    field: string,
    word: string,
    part: Readonly<Record<string, unknown>>,
    family: string,
  ) => {
    if (question) return word;
    const fastened = family === "fastening" && field === "target";
    if (fastened || (field === "exit" && part.kind !== "build")) {
      const room = lookAsVisitor(policy, spaceId, state, current.possessions, act);
      const key = visitorNameKey(word);
      const ways = (room.ok ? exitMatches(room.exits, word) : []).filter(
        // Things here may also end in the word, so only a whole name is surely the way.
        ({ id, name }) => !fastened || [id, name].some((each) => visitorNameKey(each) === key),
      );
      if (ways.length > 1) question = visitorQuestion(ways);
      if (ways[0] || !fastened) return ways[0]?.id ?? word;
    }
    if (family === "commons" && field === "spaceId") {
      const matches = roomMatches(
        { policy, world: state, personaId: act.personaId, anchor: spaceId },
        word,
      );
      if (matches.length > 1)
        question = visitorQuestion(
          matches.map((room) =>
            visitorRoomSight(policy, room.id, state, act.senses).visible
              ? room
              : { id: room.id, name: "Somewhere" },
          ),
        );
      return matches[0]?.id ?? word;
    }
    if (family === "commons" && part.kind === "name" && field === "objectId") {
      if (!visitorRoomSight(policy, spaceId, state, act.senses).visible) return word;
      const matches = visitorMatches(
        (state.commons?.objects ?? [])
          .filter((item) => item.spaceId === spaceId)
          .map(({ objectId: id, name }) => ({ id, name })),
        word,
      );
      if (matches.length > 1) question = visitorQuestion(matches);
      return matches[0]?.id ?? word;
    }
    // A quantified trade may specify a resource kind rather than a particular heap.
    if (
      part.kind === "trade-offer" &&
      (field === "give" || field === "want") &&
      part[field + "Quantity"] !== undefined &&
      (isBuiltInKind(word) || amountKind(act.behavior.policy, word))
    )
      return word;
    const character = people.has(field) || (part.kind === "plot-allow" && field === "personaId");
    if (!thingFields.has(field) && !character) return word;
    if (field === "targetId" && part.kind === "strike") return word;
    view ??= visitorNames(policy, current, act, spaceId);
    const candidates = view.choices.filter(({ entity, held }) => {
      if (field === "addressedId")
        return entity.conversationMode === "interpreted" || entity.conversationMode === "cognitive";
      if (character || part.kind === "character") return isCharacter(entity);
      if (field === "objectId" && family !== "asked") {
        if (part.kind === "pickup") return !held;
        if (typeof part.kind === "string" && hands.has(part.kind)) return held;
      }
      return true;
    });
    // Dividing a heap can make its former public ID a label on every part.
    const exact =
      family === "amount" || (part.kind === "trade-offer" && (field === "give" || field === "want"))
        ? candidates.filter(({ id, original }) => id === word || original === word)
        : [];
    // The exact ID of a thing out of reach is never something here that has it for a name.
    if (!candidates.some(({ id, original }) => id === word || original === word)) {
      const item = visitorItemById(policy, word);
      if (item && !item.discoverBy && !item.group) {
        // An exact heap ID in another hand must reach the ownership check unchanged.
        const itself =
          family === "amount" || view.choices.some(({ original }) => original === word);
        return itself || !visitorMatches(candidates, word).length ? word : NOWHERE + word;
      }
    }
    const found = exact.length ? exact : visitorMatches(candidates, word);
    let matches: Choice[] = found;
    if (family === "examine") {
      if (word === "here") return word;
      const room = visitorSpace(policy, spaceId);
      const { visible } = visitorRoomSight(policy, spaceId, state, act.senses);
      if (room && visible)
        matches = visitorMatches([...candidates, { id: spaceId, name: room.name }], word);
      if (room && !matches.length)
        matches = visitorMatches(
          knownWays(policy, room, undefined, visible).map(({ name }) => ({
            id: `way:${name}`,
            name,
          })),
          word,
        );
    }
    if (matches.length > 1) question = visitorQuestion(matches);
    const one = matches[0];
    if (!one) return word;
    if (
      family === "amount" ||
      (family === "sound" && field === "characterId") ||
      field === "addressedId" ||
      field === "recipientActorId"
    )
      return found[0]?.entity.objectId ?? word;
    return one.id;
  };
  const resolve = (part: Readonly<Record<string, unknown>>, family: string): object =>
    Object.fromEntries(
      Object.entries(part).map(([field, value]) => {
        if (typeof value === "string") return [field, find(field, value, part, family)];
        if (field === "objectIds" && Array.isArray(value))
          return [field, value.map((word) => find("objectId", word, part, family))];
        if (isRecord(value) && ["act", "recipient", "at"].includes(field))
          return [field, resolve(value, family)];
        return [field, value];
      }),
    );
  const fields = Object.entries(decision).map(([key, value]) => {
    if (key === "transition") return [key, value];
    if (isRecord(value)) return [key, resolve(value, key)];
    return [key, typeof value === "string" ? find(key, value, decision, key) : value];
  });
  if (question) return { refusal: refused(question) };
  const scoped = view?.policy ?? policy;
  return {
    act:
      scoped === policy
        ? act
        : { ...act, policy: scoped, installed: { ...act.installed, policy: scoped } },
    decision: Object.fromEntries(fields) as Decision,
  };
}
