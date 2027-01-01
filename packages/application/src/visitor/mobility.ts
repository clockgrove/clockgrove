import {
  decodeOpaqueId,
  type ObjectId,
  type PrincipalId,
  type SpaceId,
  sentenceName,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  bracesAfter,
  canBraceAt,
  createWorldState,
  eventRefersTo,
  findEntity,
  fitPart,
  goneTo,
  type Holder,
  leaveTracks,
  type OwnershipPass,
  passedAlong,
  reduceWorldEvent,
  type Track,
  visitorKey,
  type WorldBehaviorPolicy,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import {
  actingHolder,
  bodyKind,
  bodyOf,
  carriedLoad,
  decideVisitorMobility,
  feltOnLift,
  guardedTaking,
  guardingOwners,
  inventoryMove,
  type MobilityAction,
  type MobilityState,
  moveWithDamage,
  neededUntilNow,
  type Possession,
  type RelationshipPolicy,
  recallWitnesses,
  replayVisitorSense,
  residentUses,
  settleSupports,
  spentDwells,
  usesVisitorHandles,
  VISITOR_BODY_KIND,
  type VisitorMap,
  type VisitorObserver,
  visitorAudience,
  visitorDark,
  visitorInventory,
  visitorItem,
  visitorItemById,
  withAmounts,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type Held, refused, settling, type VisitorAct } from "./act.js";
import { holderFacts } from "./bodies.js";
import { causedEvents, followed } from "./causing.js";
import { confirmMove } from "./confirming.js";
import {
  applyDamage,
  beforeDamage,
  type DamageNotice,
  damageNotices,
  recordedDamage,
} from "./damage.js";
import { actsOfMove, onDoer, perceivingActs, type RecordedActs } from "./deeds.js";
import { VISITOR_MOBILITY, VISITOR_TRANSITION } from "./events.js";
import type { InstalledVisitorPolicy } from "./family.js";
import { actThing, placedDetail } from "./handling.js";
import { heldSkillTarget } from "./skill.js";

export interface VisitorHoldings {
  readonly possessions: readonly Possession[];
  readonly presentPersonas: readonly WorldPersonaId[];
  readonly presentRecipient?: {
    readonly recipientPersonaId: WorldPersonaId;
    readonly recipientPrincipalId: PrincipalId;
    readonly recipientWorldMembershipId: WorldMembershipId;
  };
}

/** A change of what a visitor holds, or what is inside what, within one room. */
type LocalAction = Exclude<MobilityAction, { kind: "crossSpace" }>;

/** The visitor a recorded act names, as the holder of the thing it moved. */
export function actorHolding(payload: unknown): Holder {
  const { personaId, resident } = payload as MobilityPayload;
  if (resident) return { kind: "character", objectId: decodeOpaqueId(personaId, "ObjectId") };
  return { kind: "persona", personaId: decodeOpaqueId(personaId, "WorldPersonaId") };
}

/** The journal folds this discovery later. Only its learner gets it in this receipt. */
export function receiptObserver(
  observer: VisitorAct,
  action: MobilityAction,
  learnedBy: MobilityPayload["learnedBy"],
): VisitorObserver {
  if (!learnedBy || action.kind === "crossSpace" || visitorKey(learnedBy) !== visitorKey(observer))
    return observer;
  const { personaId, senses } = observer;
  const learned = replayVisitorSense(senses, {
    kind: "discovered",
    personaId,
    objectId: action.objectId,
  });
  if (learned === senses) return observer;
  return {
    personaId,
    senses: { ...learned, shown: [...(senses.shown ?? []), action.objectId] },
  };
}

/** Use the same public handles and lit groups for look and the committed mobility receipt. */
export function publicVisitorInventory(
  policy: VisitorMap,
  current: MobilityState,
  spaceId: SpaceId,
  visitor: VisitorObserver,
) {
  const held = visitorInventory(current.possessions, visitor.personaId);
  if (!held.length || !usesVisitorHandles(policy)) return held;
  const lit = !visitorDark(policy, spaceId, current.state, visitor.senses);
  const inventory = new Set(
    held.flatMap((id) => {
      const item = visitorItemById(policy, id);
      if (!item || (!item.discoverBy && !item.group && !policy.handles?.has(id))) return [id];
      const view = visitorItem(policy, visitor, item, lit);
      return view ? [view.id] : [];
    }),
  );
  return [...inventory];
}

/** A recorded change of who holds a thing, or of the space things and people are in. */
export interface MobilityPayload extends RecordedActs {
  readonly dropWatchers?: readonly { actorId: ObjectId; intervalMs: number; threshold: number }[];
  readonly keptPromise?: true;
  readonly leftOnDeparture?: true;
  readonly acceptedGiftId?: string;
  readonly offered?: NonNullable<WorldState["gifts"]>[number];
  readonly tracks?: readonly Track[];
  readonly recallWitnesses?: readonly string[];
  readonly seenInside?: readonly (readonly [string, readonly string[]])[];
  readonly prior?: readonly unknown[];
  readonly damage?: readonly unknown[];
  readonly bracedAt?: string;
  readonly barTarget?: string;
  readonly support?: { readonly spanMm: number; readonly bears: number };
  /** Automatic releases (such as leaving the world) do not install loose stock. */
  readonly fitPart?: true;
  readonly action: MobilityAction;
  /** The character that did it because the visitor asked; absent, the visitor did. */
  readonly asked?: ObjectId;
  readonly resident?: true;
  /** Only this visitor learns what came into their hands. Kept out of receipts. */
  readonly learnedBy?: import("@clockgrove/domain").VisitorIdentity;
  /** What a gift passed on: the giver's own things, which are the receiver's now. */
  readonly passes?: readonly OwnershipPass[];
  readonly feltBy?: ObjectId;
  readonly witnesses: readonly ObjectId[];
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly revision: string;
  readonly simulationTime: string;
  readonly kind: MobilityAction["kind"];
  readonly objectIds: readonly ObjectId[];
  readonly versions: ReturnType<typeof decideVisitorMobility>["versions"];
}

/** The frame of a space as the installed pack defines it; a missing or ambiguous one has none. */
export function frameOf({ spaceDefinitions = [] }: InstalledVisitorPolicy, spaceId: SpaceId) {
  const rooms = spaceDefinitions.filter((room) => room.id === spaceId);
  return decodeOpaqueId(rooms.length === 1 ? rooms[0]!.frame.frameId : spaceId, "SpatialFrameId");
}

/** The map a visitor's hands move and are weighed by: the pack's, with its plain facts and rooms. */
export function handsMap({
  policy,
  facts,
  spaceDefinitions = [],
}: InstalledVisitorPolicy): Parameters<typeof decideVisitorMobility>[0] {
  return { ...policy, ...(facts && { facts }), spaceDefinitions };
}

/** The same map for an act that moves things, which a world without defined rooms has none of. */
export function installedMap(installed: InstalledVisitorPolicy): ReturnType<typeof handsMap> {
  if (!installed.spaceDefinitions)
    throw new TypeError("visitor mobility requires installed space definitions");
  return handsMap(installed);
}

/** A gift is felt by the one admitted recipient, even when someone else shares their persona. */
export function giftDiscovery(
  policy: VisitorMap,
  { presentRecipient: to }: VisitorHoldings,
  action: MobilityAction,
) {
  if (
    action.kind !== "give" ||
    action.recipient.kind !== "persona" ||
    !to ||
    to.recipientPersonaId !== action.recipient.personaId
  )
    return {};
  const item = visitorItemById(policy, action.objectId);
  if (!item?.discoverBy && !item?.group) return {};
  return {
    learnedBy: {
      personaId: to.recipientPersonaId,
      principalId: to.recipientPrincipalId,
      worldMembershipId: to.recipientWorldMembershipId,
    },
  };
}

export function damageContact(act: VisitorAct) {
  const wellbeing = act.behavior.policy.wellbeing;
  return act.policy.playerNeeds?.harmSteps && wellbeing
    ? { contact: { actor: act, criticalHealth: wellbeing.criticalHealth } }
    : {};
}

/** Moves what the visitor holds: one thing at hand, or all of it into another space. */
export function movePossessions(
  act: VisitorAct,
  { holdings, anchor: spaceId }: Held,
  action: LocalAction | SpaceId,
  /** The exit a crossing takes, whose way a carrying world reads. */
  exit?: string,
  receiving?: VisitorAct,
) {
  const { installed, state, senses, personaId, request, behavior, standingRoles, eventId, locked } =
    act;
  const { inputs } = request.authorityDecision;
  const policy = installedMap(installed);
  // Missing or ambiguous rooms must reach the kernel's hierarchy refusal, even without a frame.
  const resolved: MobilityAction =
    typeof action === "string"
      ? {
          kind: "crossSpace",
          spaceId: action,
          frameId: frameOf(installed, action),
          ...(exit !== undefined && { exit }),
        }
      : action;
  const giver = actingHolder(act);
  const resident = giver.kind === "character" && findEntity(state.entities, giver.objectId);
  // A heavily laden crossing is loud: its transition says so to those who witness it.
  const laden =
    resolved.kind === "crossSpace" &&
    policy.carrying === true &&
    carriedLoad(
      policy,
      state,
      bodyOf(policy, resident ? bodyKind(resident) : VISITOR_BODY_KIND),
      visitorInventory(holdings.possessions, personaId),
    ).band !== "easy";
  const visitor = {
    ...damageContact(act),
    ...(resident && { resident: true, asked: { by: personaId, body: bodyKind(resident) } }),
    spaceId,
    personaId,
    senses,
    roles: standingRoles ?? inputs.roles,
    presentPersonas: holdings.presentPersonas,
  };
  const current = { state, possessions: holdings.possessions };
  const { movement: result, damage: settled } = moveWithDamage(
    policy,
    current,
    visitor,
    receiving && resolved.kind === "give" ? { ...resolved, acceptingGift: true } : resolved,
    eventId,
    () => locked.live?.document.state ?? state,
  );
  const evidence = { kind: resolved.kind, objectIds: result.objectIds, versions: result.versions };
  if (!result.ok) return { ...result, evidence };
  if (settled && !settled.ok) return { ...settled, evidence };
  const effects = settled?.effects;
  const next = createWorldState({ ...(settled ?? result).state, revision: state.revision + 1n });
  const notices = effects ? damageNotices(policy, state, next, effects.changes, senses, act) : [];
  const broken =
    resolved.kind === "drop" &&
    notices.find(({ change }) => change.objectId === resolved.objectId && change.to === "broken");

  const passes = giftPasses(state, behavior.policy, giver, resolved);
  // Taking an exposed find or selecting a member in darkness identifies it in hand.
  const taken =
    (resolved.kind === "pickup" || resolved.kind === "removeFromContainer") &&
    visitorItemById(policy, resolved.objectId);
  const learning =
    !resident && taken && (taken.discoverBy || taken.group)
      ? {
          learnedBy: {
            personaId,
            principalId: act.principalId,
            worldMembershipId: act.worldMembershipId,
          },
        }
      : giftDiscovery(policy, holdings, resolved);
  return {
    ok: true as const,
    evidence,
    ...(notices.length && { notices }),
    ...(laden && { laden: true as const }),
    next,
    inventory: publicVisitorInventory(
      installed.policy,
      { state: next, possessions: (settled ?? result).possessions },
      resolved.kind === "crossSpace" ? resolved.spaceId : spaceId,
      receiptObserver(receiving ?? act, resolved, learning.learnedBy),
    ),
    payload: {
      action: resolved,
      ...(resident && { resident: true }),
      ...learning,
      ...(resolved.kind !== "crossSpace" &&
        state.structure?.some((p) => p.build && p.id === resolved.objectId) && { fitPart: true }),
      ...(broken && { prior: broken.prior }),
      ...(effects &&
        (effects.harm ||
          effects.changes.length ||
          settled?.state.structure !== state.structure) && {
          damage: recordedDamage(effects, act),
        }),
      ...(passes.length > 0 && { passes }),
      ...mobilityWitnesses(act, broken ? beforeDamage(next, broken) : next, spaceId, resolved),
      spaceId,
      personaId,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      ...evidence,
    } satisfies MobilityPayload as MobilityPayload,
  };
}

/** What passes to whoever is given a thing; nothing when they only hold it for the giver. */
export function giftPasses(
  state: WorldState,
  { ownership }: Pick<WorldBehaviorPolicy, "ownership">,
  giver: Holder,
  action: MobilityAction,
): readonly OwnershipPass[] {
  return action.kind === "give" && !action.hold
    ? passedAlong(state, ownership, action.objectId, giver, action.recipient, "gift")
    : [];
}

export function mobilityWitnesses(
  act: VisitorAct,
  state: WorldState,
  spaceId: SpaceId,
  action: MobilityAction,
) {
  if (action.kind === "crossSpace") return { witnesses: [] };
  const { seen: witnesses } = visitorAudience(
    state,
    spaceId,
    act,
    act.perception?.policy,
    action.objectId,
  );
  if (action.kind === "give" && action.recipient.kind === "character") {
    const id = action.recipient.objectId;
    const recipient = state.entities.find((one) => one.objectId === id);
    if (recipient && !witnesses.includes(id) && residentUses(act.policy, recipient, "touch"))
      return { witnesses, feltBy: id };
  }
  return { witnesses };
}

/**
 * Puts down everything `personaId` holds where they stand, one ordinary drop for each, as they leave
 * the world. No binding is consulted, so leaving is never refused for what is held. Others may share
 * the persona, each in a place of their own: what they hold elsewhere stays with them. `acts` says
 * what each did, for whoever sees it.
 */
export function putDownPossessions(
  act: VisitorAct,
  state: WorldState,
  possessions: readonly Possession[],
  personaId: WorldPersonaId,
  spaceId: SpaceId,
  acts: (action: LocalAction) => RecordedActs,
) {
  const here = new Set(
    state.entities.filter((entity) => entity.spaceId === spaceId).map(({ objectId }) => objectId),
  );
  const held = visitorInventory(possessions, personaId).filter((objectId) => here.has(objectId));
  return handMoves(
    act,
    state,
    personaId,
    spaceId,
    held.map((objectId) => ({ kind: "drop", objectId })),
    (action) => ({ ...acts(action), leftOnDeparture: true as const }),
  );
}

/** Things that change hands where the visitor stands, as one ordinary mobility event for each. */
export function handMoves(
  act: VisitorAct,
  state: WorldState,
  personaId: WorldPersonaId,
  spaceId: SpaceId,
  actions: readonly Extract<MobilityAction, { kind: "pickup" | "drop" | "give" }>[],
  acts?: (action: LocalAction) => RecordedActs,
) {
  if (actions.length === 0) return;

  const payloads = actions.map((action, index): Movement["payload"] => {
    const seenBy =
      action.kind === "pickup" && state.games?.open.length
        ? recallWitnesses(
            withAmounts(act.policy, act.behavior.policy.amounts, state),
            { ...act.current, state },
            act,
            action,
          )
        : undefined;
    const moving = new Set([action.objectId]);
    for (const id of moving)
      for (const entity of state.entities)
        if (entity.containment?.containerId === id) moving.add(entity.objectId);
    return {
      ...acts?.(action),
      ...(seenBy && { recallWitnesses: seenBy }),
      action,
      ...mobilityWitnesses(act, state, spaceId, action),
      spaceId,
      personaId,
      revision: (state.revision + BigInt(index + 1)).toString(),
      simulationTime: state.simulationTime.toString(),
      kind: action.kind,
      objectIds: [...moving],
      versions: [],
    };
  });
  return {
    payloads,
    evidence: {
      kind: actions[0]!.kind,
      objectIds: payloads.flatMap(({ objectIds }) => objectIds),
      versions: [],
    },
    next: createWorldState({ ...state, revision: state.revision + BigInt(actions.length) }),
  };
}

export type PutDown = NonNullable<ReturnType<typeof putDownPossessions>>;

export type Movement = Extract<ReturnType<typeof movePossessions>, { ok: true }>;

/**
 * A crossing with what the old room did to everyone who left it recorded, so that their next
 * integration does not count time spent under its shelter as spent in the open.
 */
export function settlingWhoLeft(act: VisitorAct, movement: Movement) {
  if (movement.payload.action.kind !== "crossSpace") return { movement };
  const left = neededUntilNow(act.state, act.behavior.policy, new Set(movement.payload.objectIds));
  if (!left.length) return { movement };
  const lifecycle = causedEvents(act, movement.next, left);
  return {
    movement: { ...movement, next: lifecycle.reduce(reduceWorldEvent, movement.next) },
    lifecycle,
    remaining: act.locked.document.schedules,
  };
}

/**
 * What an act that broke something in `next` records besides: the needs of whoever it uncovered, up
 * to now by the cover they had, and the schedules without the dwells of what has gone. `earlier` are
 * the events the act caused before, which may have settled some of them.
 */
export function settlingGone(
  act: VisitorAct,
  next: WorldState,
  earlier: ReturnType<typeof causedEvents> = [],
) {
  const { behavior, state } = act;
  const settled = new Set<string>(
    earlier.flatMap((event) => (event.type === "needs.changed" ? [event.payload.objectId] : [])),
  );
  const uncovered = new Set(
    state.entities.flatMap(({ locationId, objectId }) =>
      locationId && !settled.has(objectId) && !findEntity(next.entities, objectId)?.locationId
        ? [objectId]
        : [],
    ),
  );
  const caused = causedEvents(act, next, neededUntilNow(state, behavior.policy, uncovered));
  const lifecycle = [...earlier, ...caused];
  const { schedules } = act.locked.document;
  const spent = new Set(spentDwells(schedules, state, next).map(({ id }) => id));
  if (!lifecycle.length && !spent.size) return { changed: next };
  const remaining = schedules.filter(({ id }) => !spent.has(id));
  return { changed: followed(next, caused), lifecycle, remaining };
}

/** The world's refusal of a movement, with the evidence the journal keeps of it. */
export function refusedMovement(
  movement: Extract<ReturnType<typeof movePossessions>, { ok: false }>,
): WorldCommandAppend {
  return { ...refused(movement), mobility: movement.evidence };
}

export function propertyGuards(locked: VisitorAct["locked"], policy?: RelationshipPolicy) {
  const held = locked.guardEvidence;
  if (!held?.length && !locked.guardEvidenceFor) return undefined;
  return (owners: readonly string[]) =>
    guardingOwners(held ?? locked.guardEvidenceFor?.(owners), policy);
}

/** Only a present owner who knows of harm to their property can intervene. */
export function guardedPickup(act: VisitorAct, objectId: string, taking?: ObjectId) {
  if (
    guardedTaking(
      act.state,
      act.policy,
      act.behavior.policy.ownership,
      propertyGuards(act.locked, act.perception?.relationships),
      act.perception?.policy,
      act.spaceId,
      act.senses,
      objectId,
      { visitor: act, residentId: taking },
    )
  )
    return {
      ...refused({ code: "guarded", reason: "The owner is here and guarding their belongings." }),
      visitorDenial: "policy-denied",
    };
  return undefined;
}

// Open shelves and open boxes share the same mobility declaration. Use the
// authored head noun, never the internal handle or whether the lid is open.
function surface(holder: string) {
  return /(?:^|[\s-])(?:bench|counter|desk|ledge|platform|shelf|sill|table|tray|workbench|windowsill|tabletop|countertop)$/iu.test(
    holder,
  );
}

function handlingResult(act: VisitorAct, action: LocalAction, name: string, accepted: boolean) {
  switch (action.kind) {
    case "pickup":
      return `You pick up ${name}.`;
    case "drop":
      return `You drop ${name}.`;
    case "placeInContainer":
    case "removeFromContainer": {
      const holder = actThing(act, action.containerId);
      const on = surface(holder);
      return action.kind === "placeInContainer"
        ? `You put ${name} ${on ? "on" : "in"} ${holder}.`
        : `You take ${name} ${on ? "off" : "out of"} ${holder}.`;
    }
    case "give":
      if (accepted) return `You accept ${name}.`;
      return `You give ${name} to ${action.recipient.kind === "character" ? actThing(act, action.recipient.objectId) : "another visitor"}.`;
  }
}

/** Moves one thing within the visitor's room and records it. */
export function moveThing(
  act: VisitorAct,
  held: Held,
  action: LocalAction,
  hold?:
    | { readonly barTarget: string }
    | ({ readonly bracedAt: string } & Pick<MobilityPayload, "support">),
  accepting?: { recipient: VisitorAct; giftId: string },
): WorldCommandAppend {
  const target =
    action.kind === "pickup" || action.kind === "drop"
      ? heldSkillTarget(act, { kind: action.kind, objectId: action.objectId })
      : action.kind === "placeInContainer"
        ? heldSkillTarget(act, {
            kind: "put",
            objectId: action.objectId,
            containerId: action.containerId,
          })
        : undefined;
  if (target) return target;
  const moved = movePossessions(act, held, action, undefined, accepting?.recipient);
  const lifted = () =>
    action.kind === "pickup" || action.kind === "removeFromContainer"
      ? feltOnLift(
          act.policy,
          act.current,
          act,
          action.objectId,
          action.kind === "pickup" ? "pickup" : { containerId: action.containerId },
        )
      : undefined;
  if (!moved.ok) {
    const felt = moved.code === "anchored" || moved.code === "too-much" ? lifted() : undefined;
    return refusedMovement(felt ? { ...moved, reason: `${moved.reason} ${felt.text}` } : moved);
  }
  if (
    (act.locked.guardEvidence?.length || act.locked.guardEvidenceFor) &&
    inventoryMove(action, (id) => onDoer(act, held, id)) === "take"
  ) {
    const denial = guardedPickup(act, action.objectId);
    if (denial) return { ...denial, mobility: moved.evidence };
  }
  const warning = confirmMove(act, moved.notices, moved.payload.prior && action.objectId);
  if (warning) return warning;
  const acts = actsOfMove({ ...act, after: moved.next }, held, action);
  // Holder facts are applied from the journal after movement. Check the released thing.
  const placed =
    hold !== undefined &&
    !moved.payload.prior &&
    canBraceAt(
      holderFacts(moved.next, action.objectId, null),
      action.objectId,
      moved.payload.spaceId,
    );
  const fell =
    hold !== undefined &&
    moved.notices?.some(
      ({ change }) => change.objectId === action.objectId && change.to === "fallen",
    );
  const payload = {
    ...moved.payload,
    ...acts,
    ...(placed &&
      acts.handling && {
        handling: placedDetail(act, acts.handling, hold),
      }),
  };
  const mayStart = act.policy.games?.some(
    ({ players, space, start }) =>
      players.max > 1 &&
      (space === undefined || space === act.spaceId) &&
      start.on === "event" &&
      start.type === VISITOR_MOBILITY &&
      (!start.thing || eventRefersTo(start.type, payload, start.thing)),
  );
  const dropWatchers =
    action.kind === "drop" && !payload.asked
      ? act.policy.residentRounds?.flatMap(
          ({ actorId, intervalMs, learnFromDrops, startSpaceId }) =>
            learnFromDrops &&
            startSpaceId === act.spaceId &&
            payload.witnesses.includes(actorId as ObjectId)
              ? [{ actorId: actorId as ObjectId, intervalMs, threshold: learnFromDrops }]
              : [],
        )
      : undefined;
  const seenBy = recallWitnesses(act.policy, act.current, act, action, mayStart);
  const seenInside: [string, readonly string[]][] = [];
  if (seenBy)
    for (const id of withContents(act.state.entities, [action.objectId])) {
      if (id === action.objectId) continue;
      const witnesses = recallWitnesses(
        act.policy,
        act.current,
        act,
        { ...action, objectId: decodeOpaqueId(id, "ObjectId") },
        mayStart,
        true,
      );
      if (witnesses) seenInside.push([id, witnesses]);
    }
  const gone = moved.payload.damage && settlingGone(act, moved.next);
  const movement = {
    ...moved,
    ...(gone && { next: gone.changed }),
    payload: {
      ...payload,
      ...(accepting && { acceptedGiftId: accepting.giftId }),
      ...(dropWatchers?.length && { dropWatchers }),
      ...(seenBy && { recallWitnesses: seenBy }),
      ...(seenInside.length && { seenInside }),
      ...(placed && hold),
    },
  };
  const examined = lifted();
  const observer = accepting?.recipient ?? act;
  const item = visitorItemById(act.policy, action.objectId);
  const view =
    item &&
    visitorItem(
      act.policy,
      receiptObserver(observer, action, payload.learnedBy),
      item,
      !visitorDark(act.policy, act.spaceId, movement.next, observer.senses),
    );
  const name =
    (action.kind === "pickup" || action.kind === "drop") &&
    view &&
    !view.article &&
    !view.proper &&
    /^\p{Ll}/u.test(view.name)
      ? `the ${view.name}`
      : view
        ? sentenceName(view)
        : "something";
  const actText = !placed
    ? handlingResult(act, action, name, !!accepting)
    : "barTarget" in hold
      ? `You barred ${actThing(act, hold.barTarget)} with ${name}.`
      : `You braced the way ${hold.bracedAt} with ${name}.`;

  const append = act.append(VISITOR_TRANSITION, null, {
    movement,
    ...(gone?.lifecycle && { lifecycle: gone.lifecycle, remaining: gone.remaining }),
    ...(moved.notices && { notices: moved.notices }),
    receipt: {
      actText,
      ...(examined && { examined }),
      ...(fell && { fallen: true }),
      ...(placed && "barTarget" in hold && { fastening: "barred" }),
    },
    settlement: {
      ...settling(accepting?.recipient ?? act),
      action: { kind: action.kind, after: movement.next },
    },
  });
  return moved.notices?.length
    ? act.perceiveEvents(append)
    : perceivingActs(act, append, movement.next);
}

/** Apply only the recorded physical effects. Who holds the thing is one of the event's facts. */
export function replayMobility(state: WorldState, payload: unknown): WorldState {
  const event = payload as Movement["payload"];
  if (
    event.revision !== (state.revision + 1n).toString() ||
    BigInt(event.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  const { action } = event;
  const moved = new Set(event.objectIds);
  const entities = state.entities.map((entity) => {
    if (!moved.delete(entity.objectId)) return entity;
    if (action.kind === "crossSpace") {
      const frame = state.spatialFrames.find((item) => item.frameId === action.frameId);
      if (!frame) throw new PartitionStateIntegrityError("malformed-document");
      return goneTo(entity, action.spaceId, {
        frameId: frame.frameId,
        frameVersion: frame.version,
        coordinates: frame.origin,
      });
    }
    if (entity.objectId !== action.objectId) return entity;
    const { containerId: _parent, ...base } = entity.containment!;
    return {
      ...entity,
      containment:
        action.kind === "placeInContainer" ? { ...base, containerId: action.containerId } : base,
    };
  });
  if (moved.size) throw new PartitionStateIntegrityError("malformed-document");
  const simulationTime = BigInt(event.simulationTime) as WorldState["simulationTime"];
  const movedThings = leaveTracks(
    bracesAfter(state, { ...state, entities, simulationTime }),
    event.tracks,
  );
  const movedState =
    !event.fitPart || action.kind === "crossSpace"
      ? movedThings
      : fitPart(movedThings, action.objectId, action.kind === "drop");
  return createWorldState({
    ...(event.damage ? applyDamage(state, movedState, event.damage) : movedState),
    revision: state.revision + 1n,
  });
}
/** The first break or fall carries the physical delta once, after the act which caused it. */
export function afterSupportChange(
  act: VisitorAct,
  state: WorldState,
  possessions = act.current.possessions,
  cause = act.eventId,
  brokenId?: ObjectId,
) {
  const unchanged = { ok: true, state, notices: [] as DamageNotice[] } as const;
  if (!brokenId && !state.structure?.length) return unchanged;
  const map = handsMap(act.installed);
  const result = settleSupports(
    map,
    act.current,
    {
      ...act,
      ...damageContact(act),
      roles: act.standingRoles ?? act.request.authorityDecision.inputs.roles,
      presentPersonas: act.locked.holdings?.presentPersonas ?? [],
    },
    { state, possessions },
    cause,
    brokenId,
  );
  if (!result.ok) return result;
  if (!result.changes.length) return unchanged;
  const notices = damageNotices(map, act.state, result.state, result.changes, act.senses, act);
  notices[0] = { ...notices[0]!, cascade: recordedDamage(result.effects, act) };
  return { ok: true, state: result.state, notices } as const;
}
