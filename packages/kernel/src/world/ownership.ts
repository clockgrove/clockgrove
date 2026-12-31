import type { ObjectId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type ContainmentPayload,
  type Holder,
  handedOver,
  hasCharacter,
  isCharacter,
  isVisitorTradeOffer,
  MAX_ALLOWED,
  offererStore,
  ownerOf,
  owns,
  passedAlong,
  type ThingOwner,
  type TradeSide,
  tradeParties,
  type WorldBehaviorPolicy,
  type WorldState,
  withheldFrom,
  withheldFromDoers,
  withInside,
} from "@clockgrove/domain";
import { goesBack } from "../returns.js";
import { thingsScope } from "../scopes.js";
import { inventoryRoot } from "../visitor/possessions.js";
import type { ActRun, WorldActs } from "./acts.js";
import { executing } from "./executing.js";
import type { WorldKernelInput } from "./input.js";

/** Whether two different players have ever been here. Residents need a player's leave even before then. */
export function sharedWorld({ visitors = [] }: Pick<WorldState, "visitors">): boolean {
  return (
    executing.sharedWorld ||
    executing.place?.elsewhere.shared === true ||
    visitors.some(({ principalId }) => principalId !== visitors[0]!.principalId)
  );
}

const theCharacter = (objectId: string) =>
  ({ kind: "character", objectId: objectId as ObjectId }) as const;

/** In solo play only a resident acting on a player's property needs permission. */
function requiresConsent(shared: boolean, who: Holder | null, theirs: ThingOwner): boolean {
  return shared || (who?.kind === "character" && theirs.owner?.kind === "persona");
}

/** Whose thing the character must leave alone, if anyone's. */
export function withheldFromCharacter(
  state: WorldState,
  policy: Pick<WorldBehaviorPolicy, "ownership">,
  thingId: string,
  characterId: string,
): ThingOwner | undefined {
  const who = theCharacter(characterId);
  const theirs = withheldFrom(state, policy.ownership, thingId, who);
  return theirs && requiresConsent(sharedWorld(state), who, theirs) ? theirs : undefined;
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

/**
 * Whether a character sent by a player may not fetch the thing, for it or what is inside it is
 * another's: as when they are asked to take what is at hand, both need that owner's yes.
 */
export const keptFromErrand = (
  state: WorldState,
  { ownership }: Pick<WorldBehaviorPolicy, "ownership">,
  thingId: string,
  characterId: string,
  personaId: string,
): boolean => {
  const who = theCharacter(characterId);
  const doers = [who, { kind: "persona", personaId: personaId as WorldPersonaId } as const];
  const shared = sharedWorld(state);
  return withInside(state, thingId).some((id) => {
    const theirs = withheldFromDoers(state, ownership, id, doers);
    return theirs !== undefined && requiresConsent(shared, who, theirs);
  });
};

/** The payload fields in which a command names what it takes, uses up or does away with. */
const HARMS: Readonly<Record<string, readonly string[]>> = {
  "amount.join": ["fromObjectId"],
  "amount.make": ["fromObjectIds"],
  "boundary.exchange": ["objectId"],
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

/** Who sent a command, as far as the world vouches for it. */
type Sender = Partial<Pick<WorldKernelInput, "attribution" | "asMember">>;

/**
 * Who a command acts for. A member's own acts for their persona, whatever character it names, or for
 * null when they have none: someone nothing here belongs to. Any other acts for the character it names,
 * else for its persona; the world's own authority and its processes act for neither, and are not asked.
 */
function actorOf(state: WorldState, { attribution, asMember }: Sender): Holder | null | undefined {
  const { effectiveActorId, personaId } = attribution ?? {};
  if (asMember === true && personaId === undefined) return null;
  if (
    asMember !== true &&
    effectiveActorId !== undefined &&
    isCharacter(state.entities.find(({ objectId }) => objectId === effectiveActorId))
  )
    return theCharacter(effectiveActorId);
  return personaId === undefined ? undefined : { kind: "persona", personaId };
}

/** Permission to move goods back to their owner does not make the mover their giver. */
export function handoverSource(
  state: WorldState,
  input: WorldKernelInput,
  type: string,
  payload: ContainmentPayload,
): Holder | undefined {
  if (!state.deliveries || !INTO[type]) return;
  const who = actorOf(state, input);
  const field = HARMS[type]?.[0];
  if (!who || !field) return;
  const id = (payload as Record<string, unknown>)[field];
  if (typeof id !== "string") return;
  const { ownership } = input.pack.pack.policy;
  const owner = ownerOf(state, ownership, id)?.owner;
  if (owner && owns(state, ownership, owner, who, input.attribution)) return who;
  if (who.kind === "character") return hasOnIt(state, who.objectId, id) ? who : undefined;
  const held = state.entities.find((e) => e.objectId === id)?.heldBy;
  return held?.kind === "persona" && held.personaId === who.personaId ? who : undefined;
}

/** One thing a command takes, uses up or does away with: whose act that is, and what it goes into. */
interface Harm {
  readonly path: string;
  readonly id: string;
  readonly who: Holder | null;
  readonly into?: unknown;
  /** Whom a trade hands it to. */
  readonly to?: Holder;
}

/**
 * What settling a trade takes from each side, each by its own leave. A visitor's goods are their
 * plot's, which plots have rules of their own for.
 */
function tradeHarms(
  state: WorldState,
  { tradeId, receiveObjectId }: ContainmentPayload<"trade.accept">,
): readonly Harm[] {
  const open = state.trades?.find((entry) => entry.tradeId === tradeId);
  if (open === undefined) return [];
  const { from, to } = tradeParties(open);
  const harms = (side: TradeSide, who: Holder, receiver: Holder, into: string | undefined) =>
    handedOver(state, side, into).map((id) => ({
      path: "payload.tradeId",
      id,
      who,
      into,
      to: receiver,
    }));
  return [
    ...(isVisitorTradeOffer(open) ? [] : harms(open.give, from, to, receiveObjectId)),
    ...harms(open.want, to, from, offererStore(open)),
  ];
}

function harmsOf(
  state: WorldState,
  type: string,
  payload: unknown,
  who: Holder | null | undefined,
): readonly Harm[] {
  if (type === "trade.accept")
    return tradeHarms(state, payload as ContainmentPayload<"trade.accept">);
  const fields = HARMS[type];
  if (fields === undefined || who === undefined) return [];
  // A player's gift is one the pack declares: from whom, to whom and of what.
  if (type === "object.give" && who?.kind !== "character") return [];
  const given = payload as Readonly<Record<string, unknown>>;
  // What comes in over a boundary is taken from nobody.
  if (type === "boundary.exchange" && given.direction !== "export") return [];
  const moves = type.startsWith("containment.");
  // What is already on whoever moves it was taken before: it may put that down, or somewhere else.
  const carried = (id: string) =>
    moves && who?.kind === "character" && hasOnIt(state, who.objectId, id);
  const into = given[INTO[type] ?? ""];
  return fields.flatMap((field) =>
    ([given[field]].flat() as readonly string[])
      .flatMap((id) => (moves ? withInside(state, id) : [id]))
      .filter((id) => !carried(id))
      .map((id) => ({ path: `payload.${field}`, id, who, into })),
  );
}

/** Whether a character has a thing on it: inside it, in its hands, or inside what is. */
function hasOnIt(state: WorldState, characterId: string, thingId: string): boolean {
  return (
    inventoryRoot(thingId, (id) => {
      if (id === characterId) return undefined;
      const at = state.entities.find(({ objectId }) => objectId === id);
      return at?.heldBy?.kind === "character" ? at.heldBy.objectId : at?.containment?.containerId;
    }) === characterId
  );
}

/** The path at which a command harms what is another's without their yes. */
function harmPath(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  sender: Sender,
): string | undefined {
  const harms = HARMS[type] !== undefined || type === "trade.accept";
  if (!harms) return undefined;
  const shared = sharedWorld(state);
  return harmsOf(state, type, payload, actorOf(state, sender)).find(({ id, who, into, to }) => {
    const theirs = withheldFrom(state, policy.ownership, id, who, sender.attribution);
    if (
      theirs === undefined ||
      !requiresConsent(shared, who, theirs) ||
      goesBack(
        state,
        policy.ownership,
        theirs.owner,
        typeof into === "string" ? ownerOf(state, policy.ownership, into)?.owner : undefined,
      )
    )
      return false;
    return !goesBack(state, policy.ownership, theirs.owner, to);
  })?.path;
}

/** What passes when a character puts its own thing on someone else: that is a gift. */
export function emitGift(
  { state, input, emit }: Pick<ActRun, "state" | "input" | "emit">,
  objectId: string,
  intoId: string,
): void {
  const { ownership } = input.pack.pack.policy;
  const receiver = state.entities.find((entity) => entity.objectId === intoId);
  if (!receiver || !hasCharacter(receiver)) return;
  const giver = actorOf(state, input);
  if (giver?.kind !== "character") return;
  if (giver.objectId === receiver.objectId) return;
  for (const payload of passedAlong(
    state,
    ownership,
    objectId as ObjectId,
    giver,
    { kind: "character", objectId: receiver.objectId },
    "gift",
  ))
    emit({ type: "ownership.passed", payload });
}

export const ownershipActs: WorldActs = {
  refuses: (state, policy, type, payload, actorId) =>
    harmPath(state, policy, type, payload, {
      attribution: { effectiveActorId: actorId } as WorldKernelInput["attribution"],
    }),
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
          harmPath(state, input.pack.pack.policy, command.type, payload, input),
        ),
    },
    {
      order: 186,
      register: ({ registerPre }) =>
        registerPre(
          "ownership.owner",
          ({ state, payload, input }) => {
            const { actorId, objectId, allowed } = payload as ContainmentPayload<"object.allow">;
            if (input.asMember || input.attribution.effectiveActorId !== actorId)
              return "payload.actorId";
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
