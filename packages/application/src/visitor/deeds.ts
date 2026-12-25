import { DEFAULT_DEED_POLICY } from "@clockgrove/contracts";
import {
  type DoneDeed,
  isCharacter,
  type MobilityAction,
  ownerOfThing,
  perceiveVisitorDeed,
  type VisitorUseTransition,
  visitorDark,
  visitorInventory,
} from "@clockgrove/kernel";
import type { Held, VisitorAct } from "./act.js";
import type { PerceiveRecorded, RecordedVisitorEvent } from "./family.js";

/**
 * The deed a visitor's act did to what is another's, as the act's own event keeps it: whose the
 * thing is and whether the room was lit are read once, so a replay perceives what was perceived.
 * The doer is the event's attributed persona.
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

const ownerIn = (act: VisitorAct, thingId: string) =>
  ownerOfThing(act.state, act.perception?.policy.deeds ?? DEFAULT_DEED_POLICY, thingId);

/** Whether the visitor has `id` on it: it holds that, or something that is in the end inside. */
function onVisitor(act: VisitorAct, { holdings }: Held, id: string): boolean {
  const held = new Set<string>(visitorInventory(holdings.possessions, act.personaId));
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
  { targetId, condition }: Pick<VisitorUseTransition, "targetId" | "condition">,
): RecordedDeed | undefined {
  if (!act.perception) return undefined;
  const target = at(act, targetId);
  if (isCharacter(target)) return recorded(act, { kind: "shoved", ownerId: targetId });
  const before = target?.useCondition;
  const ownerId = ownerIn(act, targetId);
  const kind =
    condition.broken && !before?.broken
      ? "broke"
      : condition.opened && !before?.opened
        ? "forced"
        : condition.consumed && !before?.consumed
          ? "took"
          : undefined;
  return kind === undefined || ownerId === undefined
    ? undefined
    : recorded(act, { kind, ownerId, thingId: targetId });
}

/** What moving a thing did: took another's, gave one, or gave one back to whoever it belongs to. */
export function deedOfMove(
  act: VisitorAct,
  held: Held,
  action: Exclude<MobilityAction, { kind: "crossSpace" }>,
): RecordedDeed | undefined {
  if (!act.perception) return undefined;
  const { objectId: thingId } = action;
  const ownerId = ownerIn(act, thingId);
  // What the visitor already had on it, it took before, however it carries it now.
  const taken = () =>
    ownerId === undefined || onVisitor(act, held, thingId)
      ? undefined
      : recorded(act, { kind: "took", ownerId, thingId });
  const handedTo = (to: string | undefined) =>
    to === undefined
      ? undefined
      : recorded(act, { kind: to === ownerId ? "returned" : "gave", ownerId: to, thingId });
  switch (action.kind) {
    case "pickup":
    case "removeFromContainer":
      return taken();
    case "drop":
      // Set down before its owner, it is given back; anywhere else, it is only left.
      return ownerId !== undefined && at(act, ownerId)?.spaceId === act.spaceId
        ? recorded(act, { kind: "returned", ownerId, thingId })
        : undefined;
    case "placeInContainer":
      // What goes into anything the visitor carries is with the visitor, whosever the bag is.
      return onVisitor(act, held, action.containerId)
        ? taken()
        : handedTo(ownerIn(act, action.containerId));
    case "give":
      return handedTo(
        action.recipient.kind === "character" ? action.recipient.objectId : undefined,
      );
  }
}

/** How a recorded act's deed is perceived; the act's `loud` uses are heard as well as seen. */
export function perceiveDeed(
  {
    eventId,
    commandId,
    attribution,
  }: Pick<RecordedVisitorEvent, "eventId" | "commandId" | "attribution">,
  { lit, ...deed }: RecordedDeed,
  where: {
    readonly type?: "visitor.mobility";
    readonly targetId: string;
    readonly spaceId: string;
  },
): PerceiveRecorded {
  const doerId = attribution?.personaId;
  if (doerId === undefined) throw new TypeError("a visitor's deed names no doer");
  return (state, policy, options) =>
    perceiveVisitorDeed(
      state,
      {
        ...where,
        eventId,
        commandId,
        deed: { ...deed, doerId },
        lit,
        audible: where.type === undefined,
      },
      policy,
      options,
    );
}
