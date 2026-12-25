import type { ObjectId } from "@clockgrove/contracts";
import {
  type AmountChange,
  type Holder,
  hasSay,
  type VisitorAmountFact,
  type WorldState,
} from "@clockgrove/domain";
import {
  containerOpen,
  type DoneDeed,
  heldByCharacter,
  isSomeone,
  type MobilityAction,
  ownerOfThing,
  perceiveVisitorDeed,
  perceiveVisitorUse,
  type RecordedUse,
  thingsInside,
  visitorDark,
  visitorInventory,
} from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type Held, type VisitorAct, withPerceptions } from "./act.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY } from "./events.js";
import type { PerceiveRecorded, RecordedVisitorEvent } from "./family.js";

/** The character that did the act because the visitor asked; absent, the visitor did it. */
type Asked = ObjectId | undefined;

/**
 * The deed a visitor's act did to what is another's, as the act's own event keeps it: whose the
 * thing is and whether the room was lit are read once, so a replay perceives what was perceived.
 * The doer is the character the event names as `asked`, else its attributed persona.
 */
export interface RecordedDeed extends Omit<DoneDeed, "doerId"> {
  readonly lit: boolean;
}

const at = (act: VisitorAct, id: string) =>
  act.state.entities.find(({ objectId }) => objectId === id);

const recorded = (act: VisitorAct, done: Omit<DoneDeed, "doerId">): RecordedDeed => ({
  ...done,
  lit: !visitorDark(act.policy, act.spaceId, act.state, act.senses),
});

const doerOf = ({ personaId }: VisitorAct, asked: Asked): string => asked ?? personaId;

/**
 * Whose a thing is to whoever does the act: the doer's own, too, when its owner gives them or the
 * visitor who asked them the say over it.
 */
function ownerIn(act: VisitorAct, thingId: string, asked?: Asked): string | undefined {
  const { state, personaId, behavior } = act;
  const { ownership } = behavior.policy;
  const say = (who: Holder) => hasSay(state, ownership, thingId, who);
  return say({ kind: "persona", personaId }) ||
    (asked !== undefined && say({ kind: "character", objectId: asked }))
    ? doerOf(act, asked)
    : ownerOfThing(state, ownership, thingId);
}

/** Whether the doer has `id` on it: it holds that, or something that is in the end inside. */
function onDoer(act: VisitorAct, { holdings }: Held, id: string, asked: Asked): boolean {
  const held = new Set<string>(
    asked === undefined
      ? visitorInventory(holdings.possessions, act.personaId)
      : [asked, ...heldByCharacter(holdings.possessions, asked)],
  );
  const passed = new Set<string>();
  let next: string | undefined = id;
  while (next !== undefined && !held.has(next) && !passed.has(next)) {
    passed.add(next);
    next = at(act, next)?.containment?.containerId;
  }
  return next !== undefined && held.has(next);
}

/** What a use did: broke, forced open or used up another's thing, or struck a person. */
export function deedOfUse(
  act: VisitorAct,
  { targetId, use, condition, lost }: Pick<RecordedUse, "targetId" | "use" | "condition" | "lost">,
  asked?: Asked,
): RecordedDeed | undefined {
  if (!act.perception || targetId === asked) return undefined;
  const target = at(act, targetId);
  const ownerId = ownerIn(act, targetId, asked);
  // One who falls in another's flock is a loss to whoever the flock belongs to.
  if (isSomeone(target) && (!lost || ownerId === targetId))
    return recorded(act, { kind: "shoved", ownerId: targetId });
  const before = target?.useCondition;
  const kind = lost
    ? use === "consume"
      ? "took"
      : "broke"
    : condition?.broken && !before?.broken
      ? "broke"
      : condition?.opened && !before?.opened
        ? "forced"
        : condition?.consumed && !before?.consumed
          ? "took"
          : undefined;
  return kind === undefined || ownerId === undefined || ownerId === doerOf(act, asked)
    ? undefined
    : recorded(act, { kind, ownerId, thingId: targetId, ...someOf(act, targetId, lost) });
}

/** Marks a deed done to some of an amount, with the rest still there. */
const someOf = (act: VisitorAct, id: string, units?: { readonly quantity: number }) =>
  units && units.quantity < (at(act, id)?.resource?.quantity ?? 0) ? { part: true as const } : {};

/**
 * What tending someone did: food or a bandage is given to them, their own too, for it is used up
 * and so never given back; to show or lead gives nothing.
 */
export function deedOfTending(
  act: VisitorAct,
  {
    toolId,
    targetId,
    use,
    toolLost,
  }: Required<Pick<RecordedUse, "toolId" | "targetId" | "use">> & Pick<RecordedUse, "toolLost">,
): RecordedDeed | undefined {
  if (!act.perception || (use !== "feed" && use !== "bind")) return undefined;
  const some = someOf(act, toolId, toolLost);
  return recorded(act, { kind: "gave", ownerId: targetId, thingId: toolId, ...some });
}

/**
 * What changes of amounts did: all of one went in with another, taken, given or put back as a thing
 * that is moved is, and each amount a thing was made from is used up. Dividing moves nothing.
 */
export function deedsOfAmounts(
  act: VisitorAct,
  held: Held,
  changes: readonly AmountChange[],
): readonly RecordedDeed[] {
  if (!act.perception) return [];
  return changes.flatMap(({ type, payload }) => {
    if (type === "amount.joined")
      return (
        deedOfMove(act, held, { kind: type, into: payload.toObjectId }, payload.fromObjectId) ?? []
      );
    if (type !== "amount.made") return [];
    return payload.used
      .flatMap((units) => {
        const { objectId: thingId } = units;
        const ownerId = ownerIn(act, thingId);
        if (ownerId === undefined || ownerId === act.personaId) return [];
        return recorded(act, { kind: "took", ownerId, thingId, ...someOf(act, thingId, units) });
      })
      .map((deed, nth) => (nth === 0 ? deed : { ...deed, inside: true as const }));
  });
}

/**
 * What moving a thing did, to it and then to each thing that went along in plain view inside it: a
 * bag that is nobody's can hold what is another's. A gift is of the whole.
 */
export function deedsOfMove(
  act: VisitorAct,
  held: Held,
  action: Exclude<MobilityAction, { kind: "crossSpace" }>,
  asked?: Asked,
): readonly RecordedDeed[] {
  const inside = thingsInside(act.state, action.objectId, (container) =>
    containerOpen(act.policy.mobility, container),
  );
  return [
    deedOfMove(act, held, action, action.objectId, asked) ?? [],
    inside.flatMap((thingId) => {
      const deed = deedOfMove(act, held, action, thingId, asked);
      return deed === undefined || deed.kind === "gave" ? [] : { ...deed, inside: true as const };
    }),
  ].flat();
}

/** All of an amount going in with another, as a move of it into that. */
type Joining = { readonly kind: "amount.joined"; readonly into: ObjectId };

/** What moving a thing did to `thingId`: took another's, gave it, or gave it back to its owner. */
function deedOfMove(
  act: VisitorAct,
  held: Held,
  action: Exclude<MobilityAction, { kind: "crossSpace" }> | Joining,
  thingId: string,
  asked?: Asked,
): RecordedDeed | undefined {
  if (!act.perception) return undefined;
  const doerId = doerOf(act, asked);
  const ownerId = ownerIn(act, thingId, asked);
  const own = ownerId === undefined || ownerId === doerId;
  // What the doer already had on it, it took before, however it carries it now.
  const taken = () =>
    own || onDoer(act, held, thingId, asked)
      ? undefined
      : recorded(act, { kind: "took", ownerId, thingId });
  const handedTo = (to: string | undefined) =>
    to === undefined || to === doerId
      ? undefined
      : recorded(act, { kind: to === ownerId ? "returned" : "gave", ownerId: to, thingId });
  switch (action.kind) {
    case "pickup":
    case "removeFromContainer":
      return taken();
    case "drop":
      // Set down before its owner, it is given back; anywhere else, it is only left.
      return !own && at(act, ownerId)?.spaceId === act.spaceId
        ? recorded(act, { kind: "returned", ownerId, thingId })
        : undefined;
    case "placeInContainer":
      // What goes into anything the doer carries is with the doer, whosever the bag is.
      return onDoer(act, held, action.containerId, asked)
        ? taken()
        : handedTo(ownerIn(act, action.containerId, asked));
    case "amount.joined": {
      const to = ownerIn(act, action.into, asked);
      if (to === undefined || onDoer(act, held, action.into, asked)) return taken();
      // What the doer has not on it is only put together where it lies, or taken to give away.
      const has = onDoer(act, held, thingId, asked);
      return has || own ? handedTo(to) : to === ownerId ? undefined : taken();
    }
    case "give":
      return handedTo(
        action.recipient.kind === "character"
          ? action.recipient.objectId
          : action.recipient.personaId,
      );
  }
}

/** How a recorded act's deeds are perceived; the act's `loud` uses are heard as well as seen. */
export function perceiveDeeds(
  {
    eventId,
    commandId,
    attribution,
    payload,
  }: Pick<RecordedVisitorEvent, "eventId" | "commandId" | "attribution" | "payload">,
  deeds: readonly RecordedDeed[],
  where: {
    readonly type?: typeof VISITOR_MOBILITY | typeof VISITOR_COMMONS;
    readonly targetId: string;
    readonly spaceId: string;
  },
): PerceiveRecorded {
  const doerId = (payload as { readonly asked?: string }).asked ?? attribution?.personaId;
  if (doerId === undefined) throw new TypeError("a visitor's deed names no doer");
  return (state, policy, options) =>
    perceiveVisitorDeed(
      state,
      {
        ...where,
        eventId,
        commandId,
        deeds: deeds.map(({ lit: _lit, ...deed }) => ({ ...deed, doerId })),
        // One act is done in one light.
        lit: deeds.some(({ lit }) => lit),
        audible: where.type === undefined,
      },
      policy,
      options,
    );
}

/** The deeds of a recorded move or change of amounts, seen by those with the light to see them. */
export function recoverDeeds(event: RecordedVisitorEvent): PerceiveRecorded | undefined {
  const { deeds, action, fact } = event.payload as {
    readonly deeds?: readonly RecordedDeed[];
    /** What a move moved. */
    readonly action?: { readonly objectId: string };
    readonly fact?: VisitorAmountFact;
  };
  if (!deeds) return undefined;
  const change = fact?.changes[0];
  // What went in with another, or was used up, may be gone: it was done at what it went into.
  const targetId =
    change?.type === "amount.joined"
      ? change.payload.toObjectId
      : change?.type === "amount.made"
        ? change.payload.made.objectId
        : action?.objectId;
  return (state, policy, options) => {
    const spaceId = state.entities.find(({ objectId }) => objectId === targetId)?.spaceId;
    if (targetId === undefined || spaceId === undefined) return undefined;
    const type: typeof VISITOR_COMMONS | typeof VISITOR_MOBILITY =
      event.type === VISITOR_COMMONS ? VISITOR_COMMONS : VISITOR_MOBILITY;
    return perceiveDeeds(event, deeds, { type, targetId, spaceId })(state, policy, options);
  };
}

/** The committed event of `append` that did deeds, as the residents about it perceived it. */
export function perceivingDeeds(
  act: VisitorAct,
  append: WorldCommandAppend,
  state: WorldState,
): WorldCommandAppend {
  const event = append.events.find(({ payload }) => (payload as { deeds?: unknown } | null)?.deeds);
  if (!event) return append;
  const { commandId, attribution } = act;
  const perceive = recoverDeeds({ ...event, commandId, attribution });
  return withPerceptions(
    act,
    append,
    state,
    (policy, options) => perceive?.(state, policy, options) ?? [],
  );
}

/** How a recorded use is perceived: by the deed it did, else as the sound of it at its target. */
export function perceiveUse(
  event: Omit<RecordedVisitorEvent, "type">,
  {
    targetId,
    spaceId,
    deed,
  }: { readonly targetId: string; readonly spaceId: string; readonly deed?: RecordedDeed },
): PerceiveRecorded {
  if (deed) return perceiveDeeds(event, [deed], { targetId, spaceId });
  const { eventId, commandId } = event;
  return (state, policy, options) =>
    perceiveVisitorUse(state, { commandId, eventId, targetId, spaceId }, policy, options);
}

/** The committed use `append` begins with, as the residents about it perceived it. */
export function perceivingUse(
  act: VisitorAct,
  append: WorldCommandAppend,
  state: WorldState,
): WorldCommandAppend {
  const [event] = append.events;
  if (!event) return append;
  const recorded = { ...event, commandId: act.commandId, attribution: act.attribution };
  const perceive = perceiveUse(recorded, event.payload as Parameters<typeof perceiveUse>[1]);
  return withPerceptions(
    act,
    append,
    state,
    (policy, options) => perceive(state, policy, options) ?? [],
  );
}
