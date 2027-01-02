import type { VisitorAmountFact } from "../amounts.js";
import type { WorldEvent } from "../world.js";
import { worldEventDeclaration } from "./world-events.js";

/** The dotted paths to a payload's fields; a list on the way stands for each of its entries. */
type Field<T> = T extends readonly (infer Item)[]
  ? Field<Item>
  : T extends object
    ? { [K in keyof T & string]: K | `${K}.${Field<T[K]>}` }[keyof T & string]
    : never;
type Payload<T extends WorldEvent["type"]> = Extract<WorldEvent, { readonly type: T }>["payload"];

/** What a world event's payload refers to beside the actor and target its vocabulary declares. */
const ALSO: {
  // An authored rule nests without end, and refers to no thing.
  readonly [T in Exclude<WorldEvent["type"], "rule.authored">]?: readonly Field<Payload<T>>[];
} = {
  "relationship.authored": ["relationship.fromId", "relationship.toId"],
  "entity.relocated": ["toLocationId"],
  "plot.watered": ["fromObjectId"],
  "claim.lapsed": ["holders", "tendedBy"],
  "shop.paid": ["money.fromObjectId", "money.toObjectId", "goods.fromObjectId", "goods.toObjectId"],
  "trade.offered": ["give.objectId", "want.objectId", "receiveObjectId"],
  "delivery.acted": [
    "terms.creditor.objectId",
    "terms.debtor.objectId",
    "terms.give.objectId",
    "terms.inReturn.objectId",
    "terms.storeId",
    "moves.hands.objectId",
    "moves.hands.to.objectId",
    "moves.changes.payload.objectId",
    "moves.changes.payload.fromObjectId",
    "moves.changes.payload.toObjectId",
  ],
  "delivery.given": [
    "creditor.objectId",
    "moves.hands.objectId",
    "moves.changes.payload.objectId",
    "moves.changes.payload.fromObjectId",
    "moves.changes.payload.toObjectId",
  ],
  "trade.settled": [
    "receiveObjectId",
    "moves.hands.objectId",
    "moves.hands.to.objectId",
    "moves.changes.payload.objectId",
    "moves.changes.payload.fromObjectId",
    "moves.changes.payload.toObjectId",
  ],
  "trade.lapsed": ["give.objectId", "want.objectId", "from.objectId", "to.objectId"],
  "routine.selected": ["action.thingId"],
  "social.promise-expired": ["recipientId"],
  "social.lead-offered": ["destinationId"],
  "social.demonstrated": ["recipientId"],
  "social.taught": ["subjectId", "placeId"],
  "social.told": [
    "subjectId",
    "placeId",
    "deed.thingId",
    "deed.placeId",
    "deed.heard.at",
    "deed.heard.way",
    "deed.ownerId",
    "deed.doer.personId",
  ],
  "confrontation.resolved": ["playerId", "playerTo"],
  "object.created": ["object.containment.containerId"],
  "ownership.passed": ["from.objectId", "owner.objectId"],
  "ownership.allowed": ["owner.objectId", "to.objectId"],
  "containment.transferred": ["fromContainerId"],
  "belief.acted": ["objectId"],
  "amount.divided": ["objectId"],
  "amount.joined": ["fromObjectId"],
  "amount.made": ["used.objectId"],
  "lift.asked": ["by.personaId", "person.objectId", "person.personaId"],
  "lift.answered": ["person.personaId"],
  "lift.raised": ["bearers.objectId", "bearers.personaId"],
  "lift.carried": ["bearers.objectId", "bearers.personaId", "along"],
  "lift.set-down": ["bearers.objectId", "bearers.personaId"],
  "person.learned": ["person.personaId", "by.objectId", "by.teacher.objectId"],
  "person.worked": ["person.personaId"],
  "lifecycle.conceived": ["coParentId"],
  "lifecycle.gestation-milestone": ["childId"],
  "lifecycle.born": ["coParentId"],
};

/** What a visitor's change of amounts refers to, in each of its changes. */
const AMOUNTS: readonly `fact.${Field<VisitorAmountFact>}`[] = [
  "fact.changes.payload.objectId",
  "fact.changes.payload.fromObjectId",
  "fact.changes.payload.toObjectId",
  "fact.changes.payload.used.objectId",
  "fact.changes.payload.made.objectId",
];

/** What the payload of each event a visitor's act records refers to. */
const VISITOR: Readonly<Record<string, readonly string[]>> = {
  VisitorSpeech: ["recipientActorId", "speakerActorId"],
  "visitor.brought": ["objectId"],
  "visitor.withdrawn": ["objectId"],
  "visitor.media": ["objectId"],
  "visitor.written": ["objectId"],
  "visitor.replied": ["objectId", "answers"],
  "visitor.sense": ["objectId"],
  "visitor.examined": ["objectId"],
  "visitor.sound": ["at.characterId", "at.objectId"],
  "visitor.use": ["toolId", "targetId", "asked"],
  "visitor.referee": ["effect.transition.targetId"],
  "visitor.mobility": [
    "objectIds",
    "action.objectId",
    "action.containerId",
    "action.recipient.objectId",
    "asked",
    "passes.objectId",
  ],
  "visitor.commons": [
    "passes.objectId",
    "fact.objectId",
    "fact.to.objectId",
    "fact.owner.objectId",
    "fact.plantId",
    "fact.fromObjectId",
    "fact.toObjectId",
    "fact.receiveObjectId",
    "fact.helperActorId",
    "fact.offer.toActorId",
    "fact.offer.receiveObjectId",
    "fact.offer.give.objectId",
    "fact.offer.want.objectId",
    "fact.moves.hands.objectId",
    "fact.moves.hands.to.objectId",
    "fact.moves.changes.payload.objectId",
    "fact.moves.changes.payload.fromObjectId",
    "fact.moves.changes.payload.toObjectId",
    ...AMOUNTS,
  ],
};

function fieldsOf(type: string): readonly string[] {
  const declared = worldEventDeclaration(type);
  if (!declared) return Object.hasOwn(VISITOR, type) ? VISITOR[type]! : [];
  const roles = [declared.actor, declared.target].flatMap((path) =>
    path?.[0] === "payload" ? [path.slice(1).join(".")] : [],
  );
  return [...roles, ...(ALSO[type as keyof typeof ALSO] ?? [])];
}

function at(value: unknown, path: readonly string[]): readonly unknown[] {
  if (Array.isArray(value)) return value.flatMap((item) => at(item, path));
  const [field, ...rest] = path;
  if (field === undefined) return [value];
  return typeof value === "object" && value !== null && Object.hasOwn(value, field)
    ? at((value as Readonly<Record<string, unknown>>)[field], rest)
    : [];
}

/** A telling of a deed names the deed itself as its subject, which is no thing. */
const isDeedId = (type: string, field: string, payload: unknown): boolean =>
  type === "social.told" && field === "subjectId" && at(payload, ["deed"]).length > 0;

/** Whether an event of this journaled type can refer to a thing. */
// package-export
export const eventRefersToThings = (type: string): boolean => fieldsOf(type).length > 0;

/**
 * Whether the event's own payload (a world event's decoded) refers to `thing`: in the fields that do so
 * for its type, never in its words or in what wraps the payload, whose ids a caller may have chosen.
 */
// package-export
export const eventRefersTo = (type: string, payload: unknown, thing: string): boolean =>
  fieldsOf(type).some(
    (field) => !isDeedId(type, field, payload) && at(payload, field.split(".")).includes(thing),
  );
