import type { AttributionEnvelope, ObjectId } from "@clockgrove/contracts";
import {
  type ContainmentPayload,
  type Holder,
  hasCharacter,
  isCharacter,
  MAX_ALLOWED,
  ownerOf,
  owns,
  passedAlong,
  type ThingOwner,
  type WorldBehaviorPolicy,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import { thingsScope } from "../scopes.js";
import type { ActRun, WorldActs } from "./acts.js";
import { executing } from "./executing.js";

/** Whether two different players have ever been in the world: until then, no one's consent is asked. */
export function sharedWorld({ visitors = [] }: Pick<WorldState, "visitors">): boolean {
  return (
    executing.place?.elsewhere.shared === true ||
    visitors.some(({ principalId }) => principalId !== visitors[0]!.principalId)
  );
}

const theCharacter = (objectId: string) =>
  ({ kind: "character", objectId: objectId as ObjectId }) as const;

/** Whose a thing is when the character may not harm it; undefined when it may, as in a world of one player. */
export function withheldFromCharacter(
  state: WorldState,
  policy: Pick<WorldBehaviorPolicy, "ownership">,
  thingId: string,
  characterId: string,
): ThingOwner | undefined {
  return sharedWorld(state)
    ? withheldFrom(state, policy.ownership, thingId, theCharacter(characterId))
    : undefined;
}

/** The thing itself and all inside it, however deep. */
function withInside(state: WorldState, thingId: string): readonly string[] {
  const along = new Set([thingId]);
  for (const id of along)
    for (const { objectId, containment } of state.entities)
      if (containment?.containerId === id) along.add(objectId);
  return [...along];
}

/** Whether taking the thing would take what is another's, itself or inside it, without their yes. */
export const harmsAnother = (
  state: WorldState,
  policy: Pick<WorldBehaviorPolicy, "ownership">,
  thingId: string,
  characterId: string,
): boolean =>
  withInside(state, thingId).some(
    (id) => withheldFromCharacter(state, policy, id, characterId) !== undefined,
  );

/** The payload fields in which a command names what it takes, uses up or does away with. */
const HARMS: Readonly<Record<string, readonly string[]>> = {
  "amount.join": ["fromObjectId"],
  "amount.make": ["fromObjectIds"],
  "containment.put": ["objectId"],
  "containment.remove": ["objectId"],
  "containment.transfer": ["objectId"],
  "object.give": ["fromObjectId"],
  "object.retire": ["objectId"],
  "resource.consume": ["objectId"],
  "resource.transfer": ["fromObjectId"],
  "water.draw": ["sourceObjectId"],
};
/** Those that move a thing, and the field of what it goes into, which may be its owner's. */
const INTO: Readonly<Record<string, string>> = {
  "amount.join": "toObjectId",
  "containment.put": "containerId",
  "containment.transfer": "toContainerId",
  "object.give": "toObjectId",
  "resource.transfer": "toObjectId",
};

/** Whether what goes into `intoId` goes back to `owner`. */
function goesBack(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  { owner }: ThingOwner,
  intoId: unknown,
): boolean {
  const to = typeof intoId === "string" ? ownerOf(state, policy.ownership, intoId)?.owner : null;
  if (!to || !owner) return false;
  return (
    owns(state, policy.ownership, to, owner as Parameters<typeof owns>[3]) ||
    (to.kind !== "household" && owns(state, policy.ownership, owner, to))
  );
}

/**
 * Who a command acts for: the character it names, else the player who sent it. The world's own
 * authority and its processes act for neither, and are not asked.
 */
function actorOf(
  state: WorldState,
  { effectiveActorId, personaId }: Partial<AttributionEnvelope> = {},
): Holder | undefined {
  if (
    effectiveActorId !== undefined &&
    isCharacter(state.entities.find(({ objectId }) => objectId === effectiveActorId))
  )
    return theCharacter(effectiveActorId);
  return personaId === undefined ? undefined : { kind: "persona", personaId };
}

/** The path at which a command harms what is another's without their yes. */
function harmPath(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  who: Holder | undefined,
): string | undefined {
  const fields = HARMS[type];
  if (fields === undefined || who === undefined || !sharedWorld(state)) return undefined;
  // A player's gift is one the pack declares: from whom, to whom and of what.
  if (type === "object.give" && who.kind === "persona") return undefined;
  const given = payload as Readonly<Record<string, unknown>>;
  const moves = type.startsWith("containment.");
  // What is already on whoever moves it was taken before: it may put that down, or somewhere else.
  const carried = new Set(moves && who.kind === "character" ? withInside(state, who.objectId) : []);
  for (const field of fields)
    for (const id of [given[field]].flat() as readonly string[])
      for (const each of moves ? withInside(state, id) : [id]) {
        if (carried.has(each)) continue;
        const owner = withheldFrom(state, policy.ownership, each, who);
        if (owner && !goesBack(state, policy, owner, given[INTO[type] ?? ""]))
          return `payload.${field}`;
      }
  return undefined;
}

/** What passes when a character puts its own thing on someone else: that is a gift. */
export function emitGift(
  { state, input, emit }: Pick<ActRun, "state" | "input" | "emit">,
  objectId: string,
  intoId: string,
): void {
  const { ownership } = input.pack.pack.policy;
  const giver = input.attribution.effectiveActorId;
  const receiver = state.entities.find((entity) => entity.objectId === intoId);
  if (giver === undefined || giver === intoId || !receiver || !hasCharacter(receiver)) return;
  if (!isCharacter(state.entities.find((entity) => entity.objectId === giver))) return;
  for (const payload of passedAlong(
    state,
    ownership,
    objectId as ObjectId,
    { kind: "character", objectId: giver as ObjectId },
    { kind: "character", objectId: receiver.objectId },
    "gift",
  ))
    emit({ type: "ownership.passed", payload });
}

export const ownershipActs: WorldActs = {
  refuses: (state, policy, type, payload, actorId) =>
    harmPath(state, policy, type, payload, actorOf(state, { effectiveActorId: actorId })),
  acts: {
    "object.allow": {
      scope: thingsScope("actorId", "objectId"),
      emits: ["ownership.allowed"],
      run: ({ state, input, payload, emit }) => {
        const { objectId, to, allowed } = payload as ContainmentPayload<"object.allow">;
        const { owner } = ownerOf(state, input.pack.pack.policy.ownership, objectId)!;
        emit({
          type: "ownership.allowed",
          payload: { objectId: objectId as ObjectId, owner: owner!, to: to as never, allowed },
        });
      },
    },
  },
  checks: [
    {
      order: 184,
      register: ({ registerPre }) =>
        registerPre("ownership.consent", ({ state, payload, input, command }) =>
          harmPath(
            state,
            input.pack.pack.policy,
            command.type,
            payload,
            actorOf(state, input.attribution),
          ),
        ),
    },
    {
      order: 186,
      register: ({ registerPre }) =>
        registerPre(
          "ownership.owner",
          ({ state, payload, input }) => {
            const { actorId, objectId, allowed } = payload as ContainmentPayload<"object.allow">;
            if (input.attribution.effectiveActorId !== actorId) return "payload.actorId";
            if (!isCharacter(state.entities.find((entity) => entity.objectId === actorId)))
              return "payload.actorId";
            const { ownership } = input.pack.pack.policy;
            const found = ownerOf(state, ownership, objectId);
            const who = { kind: "character", objectId: actorId as ObjectId } as const;
            // What is only on it, or is itself, is no thing it was ever said to own.
            if (!found?.owner || found.on !== objectId || found.by === "kept")
              return "payload.objectId";
            if (!owns(state, ownership, found.owner, who)) return "payload.objectId";
            return allowed && (found.allows?.length ?? 0) >= MAX_ALLOWED ? "payload.to" : undefined;
          },
          ["object.allow"],
        ),
    },
  ],
};
