import {
  decodeVisitorSense,
  type FasteningPayload,
  type MobilityPayload,
  type StoredEvent,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_FASTENING,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_REPLIED,
  VISITOR_SENSE,
  VISITOR_USE,
  VISITOR_WRITTEN,
  type VisitorRefereePayload,
  type VisitorUsePayload,
  visitorOf,
} from "@clockgrove/application";
import {
  decodeCanonicalNode,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  type CommonsFact,
  findEntity,
  giftFact,
  type Holder,
  type HoldFact,
  holdFact,
  parseHoldFact,
  parseOwningFact,
  parseVisitorAmountFact,
  parseVisitorElementFact,
  parseVisitorTradeFact,
  personaHolder,
  returnExit,
  sameHolder,
  type TradeSide,
  tradeParties,
  type VisitorPlotFact,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import type { DamageEffects } from "@clockgrove/kernel";
import { type VisitorMap, type visitorItem, visitorsOf } from "@clockgrove/kernel";

import { handlingName, subjectName, visibleUse } from "./scene-damage.js";

/** Explicit answers and releases, plus involuntary endings caused by other acts. */
export function* holdChanges(
  event: StoredEvent,
  before: WorldState,
  after: WorldState,
): Generator<HoldFact> {
  const explicit =
    event.type === VISITOR_COMMONS
      ? holdFact((event.payload as { fact?: unknown }).fact)
      : undefined;
  if (explicit) yield explicit;
  const active = new Set(after.holdsFor?.map((h) => h.id));
  for (const hold of before.holdsFor ?? []) {
    if (hold.id !== explicit?.hold.id && !active.has(hold.id) && hold.agreed)
      yield { kind: "holding-for", action: "set-down", hold };
  }
}

/** Changes are read at the event cut so a replacement and a later pickup cannot revive an old offer. */
export function giftChanges(event: StoredEvent, before: WorldState, after: WorldState) {
  const prior = new Map(before.gifts?.map((g) => [g.id, g]));
  const current = new Map(after.gifts?.map((g) => [g.id, g]));
  const reply =
    event.type === VISITOR_COMMONS
      ? giftFact((event.payload as { fact?: unknown }).fact)
      : undefined;
  const accepted =
    event.type === VISITOR_MOBILITY ? (event.payload as MobilityPayload).acceptedGiftId : undefined;
  const changes = [];
  for (const [id, gift] of prior) {
    if (current.has(id)) continue;
    changes.push({
      gift,
      describe(giver: string, recipient: string, what: string) {
        if (accepted === id)
          return `${recipient} accepts ${what} from ${giver}. ${giver} gives ${what} to ${recipient}.`;
        if (reply?.gift.id === id) {
          if (reply.action === "decline") return `${recipient} declines ${what} from ${giver}.`;
          if (reply.action === "withdraw")
            return `${giver} withdraws the offer of ${what} to ${recipient}.`;
        }
        return `${giver}'s offer of ${what} to ${recipient} ends.`;
      },
    });
  }
  for (const [id, gift] of current)
    if (!prior.has(id))
      changes.push({
        gift,
        describe: (giver: string, recipient: string, what: string) =>
          `${giver} offers ${what} to ${recipient}.`,
      });
  return changes;
}

export function claimedThing(payload: unknown) {
  const fact = (payload as { fact?: { action?: unknown } })?.fact;
  if (fact?.action !== "own-pass") return;
  const pass = parseOwningFact(fact);
  return pass?.action === "own-pass" && pass.by === "claim" ? pass.objectId : undefined;
}

/** Neither who a room admits nor how anyone votes shows in what they do. */
type SeenCommons = Exclude<
  CommonsFact,
  { action: "access" | "exclude" | "unexclude" | "keep" | "propose" | "vote" | "tell-vote" }
>;
const SEEN_COMMONS = new Set<unknown>([
  "claim",
  "release",
  "build",
  "make",
  "name",
  "describe",
  "share",
] satisfies SeenCommons["action"][]);

/** What a player did about places, plots, amounts, trades or whose a thing is, but for a claim on one. */
export function friendFact(payload: unknown) {
  const fact = (payload as { fact?: { action?: unknown } } | null)?.fact;
  const action = fact?.action;
  if (typeof action !== "string") return;
  const amounts = action === "amounts" ? parseVisitorAmountFact(fact) : undefined;
  if (amounts) return amounts.changes.length ? amounts : undefined;
  const owning = parseOwningFact(fact);
  if (owning)
    return owning.action === "own-allow" ||
      (owning.action === "own-pass" && owning.by === "release")
      ? owning
      : undefined;
  const helped = parseHoldFact(fact);
  if (helped) return helped;
  if (action.startsWith("trade-")) return parseVisitorTradeFact(fact);
  if (action.startsWith("plot-")) return fact as VisitorPlotFact;
  return SEEN_COMMONS.has(action) ? (fact as SeenCommons) : undefined;
}

interface FriendView {
  readonly self: WorldPersonaId;
  readonly actor: WorldPersonaId;
  /** Where the act was done. */
  readonly room: SpaceId;
  /** Whether the reader saw it done. */
  readonly seen: boolean;
  readonly shown: Shown;
  /** Whether the reader can tell the thing from every other. */
  readonly known: (id: string) => boolean;
  readonly person: (id: string) => { name: string };
  readonly place: (spaceId: string, state: WorldState) => string;
  readonly plant: (plotId: string) => string | undefined;
  /** How much of what an offer moves, told only to a party to it. */
  readonly side: (side: TradeSide) => Promise<string>;
}

/** An act by its recorded fact, for whoever it names or whoever saw it. */
export async function describeFriendAct(
  event: StoredEvent,
  before: WorldState,
  after: WorldState,
  map: VisitorMap,
  view: FriendView,
): Promise<{ text: string; direct?: boolean; targetId?: string | undefined } | undefined> {
  const { self, seen, shown, place } = view;
  const who = view.person(view.actor).name;
  const named = async (id: string) => handlingName(await shown(id));
  const here = (id: string) =>
    [before, after].some((state) => findEntity(state.entities, id)?.spaceId === view.room);
  if (event.type !== VISITOR_COMMONS) {
    const act = thingAct(event, before, after, map);
    if (!seen || !act) return;
    const other = act.other ? ` with ${await named(act.other)}` : "";
    const item = await shown(act.id);
    return { text: `${who} ${act.present} ${handlingName(item)}${other}.`, targetId: item?.id };
  }
  const fact = friendFact(event.payload);
  if (!fact) return;
  const saw = (text: string, targetId?: string) => (seen ? { text, targetId } : undefined);
  const me = personaHolder(self);
  const called = async (one: Holder) =>
    sameHolder(one, me)
      ? "you"
      : one.kind === "persona"
        ? view.person(one.personaId).name
        : handlingName(await shown(one.objectId), "someone");
  /** Whoever it names is told wherever they are; the others only if they saw it. */
  const toward = async (one: Holder, words: (name: string) => string) => {
    const direct = sameHolder(one, me);
    return direct || seen ? { text: words(await called(one)), direct } : undefined;
  };
  switch (fact.action) {
    case "own-allow": {
      if (!sameHolder(fact.to, me) && !(here(fact.objectId) && view.known(fact.objectId))) return;
      const item = await shown(fact.objectId);
      const told = await toward(
        fact.to,
        (to) =>
          `${who} ${fact.allowed ? "lets" : "no longer lets"} ${to} use ${handlingName(item)}.`,
      );
      return told && { ...told, targetId: item?.id };
    }
    case "own-pass": {
      if (!here(fact.objectId) || !view.known(fact.objectId)) return;
      const item = await shown(fact.objectId);
      return saw(`${who} gives up ${handlingName(item)}.`, item?.id);
    }
    case "hold-for": {
      const helper = subjectName(await shown(fact.helper), "Someone");
      return saw(`${helper} is holding ${await named(fact.objectId)} for ${who}.`);
    }
    case "release-holds": {
      const lines: string[] = [];
      for (const { objectId, returned } of fact.roots) {
        if (!here(objectId)) continue;
        const thing = await shown(objectId);
        const by = findEntity(before.entities, objectId)?.heldBy;
        const helper = by?.kind === "character" ? await shown(by.objectId) : undefined;
        lines.push(
          returned
            ? `${subjectName(helper, "Someone")} gives ${handlingName(thing)} back to ${who}.`
            : `${subjectName(thing, "Something")} is set down where ${handlingName(helper, "someone")} stands.`,
        );
      }
      return lines.length ? saw(lines.join(" ")) : undefined;
    }
    case "claim":
      return saw(`${who} claims ${place(fact.spaceId, after)}.`);
    case "release":
      return saw(`${who} gives up their claim to ${place(fact.spaceId, before)}.`);
    case "build":
      return saw(`${who} builds ${fact.name}.`);
    case "share":
      return toward(
        personaHolder(fact.sharedWith as WorldPersonaId),
        (to) => `${who} shares ${place(fact.spaceId, after)} with ${to}.`,
      );
    case "describe": {
      const old = before.commons?.rooms.find(({ spaceId }) => spaceId === fact.spaceId)?.name;
      if (fact.spaceId !== view.room || old === fact.name) return;
      return saw(`${who} gives ${old ?? "this place"} the name ${fact.name}.`);
    }
    case "make":
      return saw(`${who} makes ${fact.name}.`);
    case "name": {
      const thing = before.commons?.objects.find(({ objectId }) => objectId === fact.objectId);
      if (thing?.spaceId !== view.room || thing.name === fact.name) return;
      return saw(`${who} gives ${thing.name} the name ${fact.name}.`);
    }
    case "amounts": {
      const lines: string[] = [];
      for (const { type, payload } of fact.changes) {
        if (type === "amount.made")
          lines.push(
            `${who} makes ${await named(payload.made.objectId)} from ${(await Promise.all(payload.used.map(({ objectId }) => named(objectId)))).join(" and ")}.`,
          );
        else if (type === "amount.divided")
          lines.push(`${who} takes some of ${await named(payload.fromObjectId)}.`);
        else
          lines.push(
            `${who} adds ${await named(payload.fromObjectId)} to ${await named(payload.toObjectId)}.`,
          );
      }
      return saw(lines.join(" "));
    }
    case "trade-offer":
    case "trade-accept":
    case "trade-decline":
    case "trade-withdraw": {
      const offer =
        fact.action === "trade-offer"
          ? fact.offer
          : before.trades?.find(({ tradeId }) => tradeId === fact.tradeId);
      if (!offer) return;
      const { from, to } = tradeParties(offer);
      const direct = sameHolder(from, me) || sameHolder(to, me);
      if (!direct && !seen) return;
      const words = (side: TradeSide) => (direct ? view.side(side) : named(side.objectId));
      const goods = `${await words(offer.give)} for ${await words(offer.want)}`;
      const maker = await called(from);
      const whose = maker === "you" ? "your" : `${maker}'s`;
      const text = {
        "trade-offer": `${who} offers ${await called(to)} ${goods}.`,
        "trade-accept": `${who} accepts ${whose} offer of ${goods}.`,
        "trade-decline": `${who} declines ${whose} offer of ${goods}.`,
        "trade-withdraw": `${who} withdraws the offer to ${await called(to)} of ${goods}.`,
      }[fact.action];
      return { text, direct };
    }
    default: {
      const id = view.plant(fact.plotId);
      const item = id === undefined ? undefined : await shown(id);
      const plot = handlingName(item);
      if (fact.action === "plot-allow") {
        const helper: Holder =
          "helperPersonaId" in fact
            ? personaHolder(fact.helperPersonaId as WorldPersonaId)
            : { kind: "character", objectId: fact.helperActorId as ObjectId };
        const lets = fact.uses.length ? "lets" : "no longer lets";
        return toward(helper, (to) => `${who} ${lets} ${to} help with ${plot}.`);
      }
      if (fact.action === "plot-fill")
        return saw(
          `${who} fills ${await named(fact.toObjectId)} from ${await named(fact.fromObjectId)}.`,
        );
      const does = {
        "plot-claim": "claims",
        "plot-release": "gives up",
        "plot-water": "waters",
        "plot-harvest": "harvests",
        "plot-clear": "clears",
        "plot-plant": "plants",
      }[fact.action];
      return saw(`${who} ${does} ${plot}.`, item?.id);
    }
  }
}

function brokenDrop(event: StoredEvent) {
  const { action, damage } = event.payload as MobilityPayload;
  return (
    action.kind === "drop" &&
    damage &&
    (decodeCanonicalNode(damage) as DamageEffects).changes.some(
      (change) =>
        change.objectId === action.objectId && change.to === "broken" && change.how === "fall",
    )
  );
}

/** A committed act with a resolved thing, never a command's guessed name or a lock id. */
export function thingAct(
  event: StoredEvent,
  before: WorldState,
  after: WorldState,
  policy: VisitorMap,
) {
  const act = (id: string, spaceId: string, past: string, present: string, other?: string) => ({
    id,
    spaceId,
    past,
    present,
    other,
  });
  switch (event.type) {
    case VISITOR_FASTENING: {
      const { latch, targetId: forced, outcome, bar } = event.payload as FasteningPayload;
      if (bar) return act(bar.targetId, bar.spaceId, "barred", "bars", bar.objectId);
      const on = latch && policy.fastenings?.find((one) => one.id === latch.id)?.on;
      const targetId = on && "entityId" in on ? on.entityId : forced;
      const spaceId = visitorsOf(before).body(visitorOf(event.attribution))?.spaceId;
      if (!targetId || !spaceId) return;
      switch (outcome) {
        case "fastened":
          return act(targetId, spaceId, "fastened", "fastens");
        case "open":
          return act(targetId, spaceId, "unfastened", "unfastens");
        case "forced":
          return act(targetId, spaceId, "forced open", "forces open");
        case "held":
          return act(targetId, spaceId, "tried to force open", "tries to force open");
      }
      return;
    }
    case VISITOR_MOBILITY: {
      const { barTarget, spaceId, action, asked } = event.payload as MobilityPayload;
      if (!asked && action.kind === "drop" && brokenDrop(event))
        return act(action.objectId, spaceId, "dropped and broke", "drops and breaks");
      if (!asked && barTarget && action.kind === "drop")
        return act(barTarget, spaceId, "barred", "bars", action.objectId);
      return;
    }
    case VISITOR_BROUGHT:
    case VISITOR_WRITTEN:
    case VISITOR_REPLIED: {
      const { objectId, spaceId, answers } = event.payload as {
        objectId: string;
        spaceId: string;
        answers?: string;
      };
      if (event.type === VISITOR_BROUGHT) return act(objectId, spaceId, "brought", "brings");
      if (event.type === VISITOR_WRITTEN) return act(objectId, spaceId, "wrote on", "writes on");
      if (answers) return act(answers, spaceId, "answered", "answers", objectId);
      return;
    }
    case VISITOR_REFEREE: {
      const { transition } = (event.payload as VisitorRefereePayload).effect;
      if (transition?.condition?.broken)
        return act(transition.targetId, transition.spaceId, "broke", "breaks");
      return;
    }
    case VISITOR_USE: {
      const { use, asked, condition, targetId, spaceId } = event.payload as
        | VisitorUsePayload
        | { use: "hit"; targetId: string; spaceId: string; asked?: never; condition?: never };
      if (asked || !use) return;
      if (use === "shove") return act(targetId, spaceId, "shoved", "shoves");
      if (use === "tear") return act(targetId, spaceId, "tore up", "tears up");
      if (
        condition?.broken ||
        (use === "hit" &&
          before.entities.some((e) => e.objectId === targetId) &&
          !after.entities.some((e) => e.objectId === targetId))
      )
        return act(targetId, spaceId, "broke", "breaks");
      return;
    }
  }
  return undefined;
}

/** Only a placement can supply the answer to who left a thing. */
export function placedThing(event: StoredEvent) {
  if (event.type !== VISITOR_MOBILITY) return;
  const { action, asked } = event.payload as MobilityPayload;
  if (
    asked ||
    (action.kind !== "drop" && action.kind !== "give" && action.kind !== "placeInContainer")
  )
    return;
  return action.objectId;
}

/** The resident a thing is in the hands of. */
export function residentHolding(state: WorldState, objectId: string) {
  const thing = findEntity(state.entities, objectId);
  const holder = thing?.heldBy;
  if (holder) return holder.kind === "character" ? holder.objectId : undefined;
  const on = thing?.containment?.containerId;
  return on && findEntity(state.entities, on)?.actor ? on : undefined;
}

/**
 * The resident whose hands a thing left in this event, and how. Read from the two states, so an
 * asked act, a round, a trade, a belief and a game move all count.
 */
export function residentPlacement(
  event: StoredEvent,
  kernelEvent: WorldEvent | undefined,
  before: WorldState,
  after: WorldState,
  objectId: string,
) {
  if (before.entities === after.entities || event.type === VISITOR_USE) return;
  const by = residentHolding(before, objectId);
  const left = by && findEntity(after.entities, objectId);
  if (!left) return;
  const next = residentHolding(after, objectId);
  if (next === by) return;
  // Taken from them by someone else, it was not theirs to leave.
  if (event.type === VISITOR_MOBILITY) {
    const { action, asked } = event.payload as MobilityPayload;
    if (!asked && (action.kind === "pickup" || action.kind === "removeFromContainer")) return;
  }
  if (kernelEvent?.type === "belief.acted" && kernelEvent.payload.actorId !== by) return;
  const act =
    next || left.heldBy ? "give" : left.containment?.containerId ? "placeInContainer" : "drop";
  return { by, act, to: left.heldBy } as const;
}

export function contactOf(payload: unknown) {
  const fact = (payload as { fact?: { kind?: unknown } })?.fact;
  return fact?.kind === "elements" ? parseVisitorElementFact(fact)?.act : undefined;
}

type Shown = (id: string) => Promise<ReturnType<typeof visitorItem>>;
/** Only successful changes have a door effect. A carried bar is recorded as a drop. */
export function doorChange(event: StoredEvent) {
  if (event.type === VISITOR_MOBILITY)
    return (event.payload as MobilityPayload).barTarget ? "bar" : undefined;
  if (event.type !== VISITOR_FASTENING) return;
  switch ((event.payload as FasteningPayload).outcome) {
    case "open":
      return "unfasten";
    case "fastened":
      return "fasten";
    case "forced":
      return "force";
    case "barred":
      return "bar";
    default:
      return undefined;
  }
}

function latchTarget(change: FasteningPayload, map: VisitorMap, here: SpaceId) {
  const latch = change.latch;
  const on = map.fastenings?.find((f) => f.id === latch?.id)?.on;
  const id = on && "entityId" in on ? on.entityId : change.targetId;
  const exit =
    change.exit ??
    (on && "spaceId" in on
      ? on.spaceId === here
        ? on.exit
        : returnExit(map.spaces, on.spaceId, on.exit)
      : undefined);
  return { id, exit };
}

/** Only for matching an authored effect. Never name the unseen target in a description. */
export function unseenDoorTarget(event: StoredEvent, map: VisitorMap, here: SpaceId) {
  if (event.type === VISITOR_MOBILITY) return (event.payload as MobilityPayload).barTarget;
  const change = event.payload as FasteningPayload;
  if (change.bar) return change.bar.targetId;
  const { id, exit } = latchTarget(change, map, here);
  return exit ?? id;
}

interface Handling {
  exit?: string | undefined;
  text: string;
  targetId?: string | undefined;
  related?: string | undefined;
  resident?: string | undefined;
}

/** The command belongs to the asker, but the handling belongs to the resident. */
export function askedResident(event: StoredEvent) {
  if (event.type === VISITOR_MOBILITY || event.type === VISITOR_USE || event.type === VISITOR_SENSE)
    return (event.payload as { asked?: string }).asked;
  return undefined;
}

/** Name things through this witness's discoveries and groups, never through the doer's receipt. */
export async function describeHandling(
  event: StoredEvent,
  actor: WorldPersonaId,
  here: SpaceId,
  state: WorldState,
  before: WorldState,
  map: VisitorMap,
  shown: Shown,
  person: (id: string) => { name: string },
  lightChanged: boolean,
  claim?: string,
): Promise<Handling | undefined> {
  const sense = event.type === VISITOR_SENSE ? decodeVisitorSense(event) : undefined;
  const asked = askedResident(event);
  const resident = asked ? await shown(asked) : undefined;
  if (asked && !resident) return;
  const who = resident ? subjectName(resident) : person(actor).name;
  if (event.type === VISITOR_REFEREE) {
    const { transition } = (event.payload as VisitorRefereePayload).effect;
    if (!transition?.condition?.broken || transition.spaceId !== here) return;
    const item = await shown(transition.targetId);
    return { text: `${who} breaks ${handlingName(item)}.`, targetId: item?.id };
  }
  if (event.type === VISITOR_USE) {
    const act = await visibleUse(event.payload, here, who, shown, person);
    return act && { ...act, resident: resident?.id };
  }
  const brace = async (objectId: string, exit: string) => {
    const board = await shown(objectId);
    const cover = map.spaces
      .find((room) => room.id === here)
      ?.exits.find((e) => e.name === exit)
      ?.way?.covers?.includes(objectId);
    return {
      text: `${who} ${cover ? "covers" : "braces"} the way ${exit} with ${handlingName(board)}.`,
      targetId: board?.id,
      related: exit,
    };
  };
  const bar = async (id: string, objectId: string) => {
    const target = await shown(id),
      board = await shown(objectId);
    return {
      text: `${who} bars ${handlingName(target)} with ${handlingName(board)}.`,
      targetId: target?.id,
      related: board?.id,
    };
  };
  if (event.type === VISITOR_FASTENING) {
    if (!before.visitors?.some((v) => v.personaId === actor && v.spaceId === here)) return;
    const change = event.payload as FasteningPayload;
    if (change.bar) return bar(change.bar.targetId, change.bar.objectId);
    if (change.tipped) return brace(change.tipped.objectId, change.tipped.exit);
    const { id, exit } = latchTarget(change, map, here);
    if (!id && !exit) return;
    const target = id ? await shown(id) : undefined;
    const tool = change.toolId ? await shown(change.toolId) : undefined;
    const what = exit ? `the way ${exit}` : handlingName(target);
    const withTool = change.toolId ? ` with ${handlingName(tool)}` : "";
    const verb =
      change.outcome === "held"
        ? "tries to force"
        : change.outcome === "forced"
          ? "forces open"
          : change.latch?.condition === "open"
            ? "unfastens"
            : "fastens";
    let text = `${who} ${verb} ${what}${withTool}${change.outcome === "held" ? ", but it holds" : ""}.`;
    for (const displaced of change.displaced ?? []) {
      if (before.entities.some((e) => e.objectId === displaced && e.spaceId === here)) {
        text += ` ${subjectName(await shown(displaced), "Something")} shifts aside.`;
      }
    }
    return { text, exit, targetId: target?.id, related: exit ?? tool?.id };
  }
  if (claim) {
    const thing = await shown(claim);
    if (!thing) return;
    return { text: `${who} claims ${handlingName(thing)}.`, targetId: thing.id };
  }
  if (sense) {
    const fact = sense;
    if (
      fact.kind !== "light-changed" ||
      !state.entities.some((e) => e.objectId === fact.objectId && e.spaceId === here)
    )
      return;
    const thing = await shown(fact.objectId);
    return {
      text: `${who} ${fact.burning ? "lights" : "puts out"} ${handlingName(thing)}.`,
      targetId: thing?.id,
      resident: resident?.id,
    };
  }
  const { action, barTarget, bracedAt, spaceId, personaId, fitPart } =
    event.payload as MobilityPayload;
  if (personaId !== actor) return;
  if (action.kind === "crossSpace") {
    if (here !== spaceId && here !== action.spaceId) return;
    if (!lightChanged) return;
    return {
      resident: resident?.id,
      text: `${who} carries a light ${here === spaceId ? "away" : "in"}.`,
    };
  }
  if (spaceId !== here) return;
  if (barTarget) return bar(barTarget, action.objectId);
  if (bracedAt) return brace(action.objectId, bracedAt);
  const thing = await shown(action.objectId);
  const what = handlingName(thing);
  const targetId = thing?.id;
  switch (action.kind) {
    case "pickup": {
      const cover = before.fastenings?.braces.find(
        (b) => b.objectId === action.objectId && b.spaceId === here && !b.support,
      );
      if (
        cover &&
        map.spaces
          .find((room) => room.id === here)
          ?.exits.find((e) => e.name === cover.exit)
          ?.way?.covers?.includes(action.objectId)
      )
        return {
          text: `${who} uncovers the way ${cover.exit} by lifting ${what}.`,
          targetId,
          resident: resident?.id,
        };
      return { text: `${who} takes ${what}.`, targetId, resident: resident?.id };
    }
    case "drop":
      if (
        fitPart &&
        state.structure?.some(
          (part) => part.id === action.objectId && part.standingAt?.spaceId === here,
        )
      ) {
        return { text: `${who} fits ${what} into place.`, targetId, resident: resident?.id };
      }
      return {
        text: `${who} drops ${what}.${brokenDrop(event) ? " It breaks." : ""}`,
        targetId,
        resident: resident?.id,
      };
    case "placeInContainer": {
      const box = await shown(action.containerId);
      return {
        related: box?.id,
        text: `${who} puts ${what} in ${handlingName(box)}.`,
        targetId,
      };
    }
    case "removeFromContainer":
      return {
        text: `${who} takes ${what} from ${handlingName(await shown(action.containerId))}.`,
        targetId,
      };
    case "give": {
      const to = action.recipient;
      if (asked && to.kind === "character" && to.objectId === asked)
        return { text: `${who} takes ${what}.`, targetId, resident: resident?.id };
      const name =
        to.kind === "persona"
          ? person(to.personaId).name
          : handlingName(await shown(to.objectId), "someone");
      return {
        text: `${who} gives ${what} to ${name ?? "someone"}.`,
        targetId,
        resident: resident?.id,
      };
    }
  }
}
