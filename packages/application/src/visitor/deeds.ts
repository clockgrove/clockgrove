import { DEFAULT_DEED_POLICY, type ObjectId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  containerOpen,
  type DoneDeed,
  heldByCharacter,
  isSomeone,
  type MobilityAction,
  ownerOfThing,
  perceiveVisitorDeed,
  perceiveVisitorUse,
  thingsInside,
  type VisitorUseTransition,
  visitorDark,
  visitorInventory,
} from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type Held, type VisitorAct, withPerceptions } from "./act.js";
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

const ownerIn = (act: VisitorAct, thingId: string) =>
  ownerOfThing(act.state, act.perception?.policy.deeds ?? DEFAULT_DEED_POLICY, thingId);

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
  { targetId, condition }: Pick<VisitorUseTransition, "targetId" | "condition">,
  asked?: Asked,
): RecordedDeed | undefined {
  if (!act.perception || targetId === asked) return undefined;
  const target = at(act, targetId);
  if (isSomeone(target)) return recorded(act, { kind: "shoved", ownerId: targetId });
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
  return kind === undefined || ownerId === undefined || ownerId === asked
    ? undefined
    : recorded(act, { kind, ownerId, thingId: targetId });
}

/**
 * What tending someone did: food or a bandage is given to them, their own too, for it is used up
 * and so never given back; to show or lead gives nothing.
 */
export function deedOfTending(
  act: VisitorAct,
  { toolId, targetId, use }: { readonly [Key in "toolId" | "targetId" | "use"]: string },
): RecordedDeed | undefined {
  if (!act.perception || (use !== "feed" && use !== "bind")) return undefined;
  return recorded(act, { kind: "gave", ownerId: targetId, thingId: toolId });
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

/** What moving a thing did to `thingId`: took another's, gave it, or gave it back to its owner. */
function deedOfMove(
  act: VisitorAct,
  held: Held,
  action: Exclude<MobilityAction, { kind: "crossSpace" }>,
  thingId: string,
  asked: Asked,
): RecordedDeed | undefined {
  if (!act.perception) return undefined;
  const ownerId = ownerIn(act, thingId);
  const own = ownerId === undefined || ownerId === asked;
  // What the doer already had on it, it took before, however it carries it now.
  const taken = () =>
    own || onDoer(act, held, thingId, asked)
      ? undefined
      : recorded(act, { kind: "took", ownerId, thingId });
  const handedTo = (to: string | undefined) =>
    to === undefined || to === asked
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
        : handedTo(ownerIn(act, action.containerId));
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
    readonly type?: "visitor.mobility";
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
