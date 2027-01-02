import {
  decodeOpaqueId,
  type EventId,
  encodeCanonicalNodeJson,
  type ObjectId,
  type PrincipalId,
  type SpaceId,
  sentenceName,
} from "@clockgrove/contracts";
import {
  type AmountLoss,
  createWorldState,
  discoveryNeedSenses,
  guestLabel,
  isCharacter,
  type LifecyclePolicy,
  samePerson,
  type WorldState,
} from "@clockgrove/domain";
import {
  actingHolder,
  decideVisitorReferee,
  decideVisitorRefereeFound,
  knownByFeel,
  livingLook,
  lookAsVisitor,
  type MobilityState,
  type RefereeTransition,
  refereeDeath,
  replayVisitorReferee,
  replayVisitorRefereeStrike,
  requestSuccessorIntent,
  resolveVisitorTarget,
  sha256Hex,
  thingName,
  usableProperty,
  type VisitorMap,
  type VisitorObserver,
  validSpeechText,
  visitorBodySenses,
  visitorConditionsOf,
  visitorDark,
  visitorHandle,
  visitorInventory,
  visitorItem,
  visitorItemById,
  visitorMatches,
  visitorRefereeChoices,
  visitorRefereeDiscoveryChoices,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import type { WorldCommandAppend } from "../../world-command/types.js";
import { heldBy, refused, settling, type VisitorAct, withPerceptions } from "../act.js";
import { causedEvents } from "../causing.js";
import { confirmationOf, confirming } from "../confirming.js";
import { deedOfUse, perceiveUse, type RecordedDeed } from "../deeds.js";
import type { PerceiveRecorded, RecordedVisitorEvent, VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { afterSupportChange, settlingGone } from "../mobility.js";
import { missingRequirement } from "../needs.js";
import {
  type Named,
  offersFrom,
  type VisitorOffer,
  type VisitorScene,
  visitorScene,
  visitorSight,
} from "../offers.js";
import { takesApart, type VisitorOperands, withOperands } from "../operands.js";
import { HELD_WORDS_ID, joined } from "../reading.js";
import { lightSupplyEmpty } from "../senses.js";
import { tooTired, worked } from "../working.js";

export const VISITOR_REFEREE = "visitor.referee";
/** Refuses an attempt sent `unless` its options are the ones named: the model is not asked. */
export const OPTIONS_UNCHANGED = "options-unchanged";

declare module "../family.js" {
  interface VisitorFamilies {
    attempting: {
      readonly referee: {
        /** Absent when the words are held apart, as the owner is handed them. */
        readonly action?: string;
        readonly onlyNamed?: true;
        readonly toolId?: ObjectId;
        readonly targetId?: ObjectId;
      };
      readonly confirmCommandId?: string;
      /** Asks only when the options differ from these (`optionsOf`): the act chosen on them was refused. */
      readonly unless?: string;
    };
  }
}

interface Context {
  readonly lifecycle?: LifecyclePolicy | undefined;
  readonly policy: VisitorMap;
  readonly current: MobilityState;
  readonly visitor: VisitorObserver & {
    readonly principalId: PrincipalId;
    readonly spaceId: SpaceId | null;
  };
}

export interface VisitorRefereePair {
  readonly toolId: ObjectId;
  readonly targetId: ObjectId;
}

function describePair({ policy, current, visitor }: Context, pair: VisitorRefereePair) {
  const { named } = visitorSight(policy, current.state, visitor);
  return {
    tool: named(visitorItemById(policy, pair.toolId)!),
    target: named(visitorItemById(policy, pair.targetId)!),
  };
}

function candidates({ policy, current, visitor }: Context) {
  const { lit, named } = visitorSight(policy, current.state, visitor);
  const held = new Set(visitorInventory(current.possessions, visitor.personaId));
  const look = lookAsVisitor(policy, visitor.spaceId, current.state, current.possessions, visitor);
  if (!look.ok) return [];
  const visible = new Set(look.entities.map(({ id }) => id));
  return current.state.entities.flatMap((entity) => {
    const { objectId, spaceId } = entity;
    if (spaceId !== visitor.spaceId) return [];
    const item = visitorItemById(policy, objectId);
    if (!item) return [];
    const view = visitorItem(policy, visitor, item, lit, entity);
    return view && (visible.has(view.id) || held.has(objectId) || knownByFeel(visitor, item))
      ? [
          {
            objectId,
            item,
            id: view.id,
            description: named(view),
          },
        ]
      : [];
  });
}

type Effect = ReturnType<typeof visitorRefereeDiscoveryChoices>["offers"][number];
type Offer = Effect & Partial<VisitorRefereePair>;

type Hints = Partial<VisitorRefereePair> & { readonly onlyNamed?: true };

function selectionMenu(context: Context, hints: Hints) {
  const { policy, current, visitor, lifecycle } = context;
  const { conditions, offers: discoveries } = hints.onlyNamed
    ? { conditions: [], offers: [] }
    : visitorRefereeDiscoveryChoices(policy, current, visitor);
  const offers: Offer[] = [...discoveries];
  const items = candidates(context);
  const strikes: Record<number, string> = {};
  const tools = items.filter(
    ({ item, objectId }) =>
      usableProperty(current.state, item, "toolUses")?.includes("strike") &&
      (!hints.toolId || hints.toolId === objectId),
  );
  const targets = items.filter(
    ({ item, objectId }) =>
      usableProperty(current.state, item, "targetUses")?.includes("strike") &&
      (!hints.targetId || hints.targetId === objectId),
  );
  const objects = new Map<ObjectId, string>();
  for (const target of targets) {
    let described = false;
    for (const tool of tools) {
      const pair = { toolId: tool.objectId, targetId: target.objectId };
      const choices = visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
      if (!choices.ok) continue;
      if (!described) {
        described = true;
        for (const fact of choices.conditions)
          if (fact.thing === "target") conditions.push({ ...fact, thing: target.id });
      }
      objects.set(tool.id, tool.description);
      objects.set(target.id, target.description);
      for (const effect of choices.offers)
        if (effect.kind !== "found") {
          if (effect.kind === "kill" || effect.kind === "destroy")
            strikes[offers.length] =
              `try to ${effect.kind === "kill" ? "end the life of" : "break"} ${target.id} with ${tool.id}, only when that is plainly meant and plausible`;
          offers.push({ ...effect, toolId: tool.id, targetId: target.id });
        }
    }
  }
  return {
    offers,
    ...(Object.keys(strikes).length && { strikes }),
    conditions,
    objects: Array.from(objects, ([id, description]) => ({ id, description })),
  };
}

/** Structural subset of the gateway record. Keep the original receipt in private evidence. */
interface Receipt {
  readonly callId: string;
  readonly alias: string;
  readonly attribution: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly principalId?: string;
    readonly personaId?: string;
    readonly actorId: string | null;
    readonly audience?: { readonly kind: string; readonly id: string };
  };
  readonly costMicrousd: number | null;
}

type Reply = {
  /** Start of the next requested act in the original sentence, in UTF-16 units. */
  readonly nextAct?: number;
  readonly record: Receipt;
  /** The second call, which found in the player's words what the chosen act still takes. */
  readonly operandsRecord?: Receipt;
} & (
  | { readonly status: "completed"; readonly value: { readonly proposal: unknown } }
  | { readonly status: "failed"; readonly code?: string; readonly rejectedProposal?: unknown }
);

/** What a player's words alone are asked against: every act open to them, and what is around them. */
export interface VisitorWordsMenu {
  readonly acts: readonly VisitorOffer[];
  readonly place: { readonly name: string; readonly description: string };
  readonly exits: readonly { readonly name: string; readonly description: string }[];
  readonly things: readonly (Named & {
    readonly description: string;
    readonly carried?: boolean;
  })[];
  readonly others?: readonly Named[];
  readonly people: readonly Named[];
}

function wordsMenu(scene: VisitorScene): VisitorWordsMenu {
  const { act, place, exits, things, people } = scene;
  const acts = act.offers(scene);
  const others = new Map<string, Named>();
  for (const { elsewhere } of acts) if (elsewhere) others.set(elsewhere.id, elsewhere);
  return {
    acts,
    ...(others.size && { others: [...others.values()] }),
    place,
    exits,
    things: things.map(({ id, name, description, held }) => ({
      id,
      name,
      description,
      ...(held && { carried: true }),
    })),
    people,
  };
}

/** The caller resolves visitor-facing handles before passing canonical IDs here. */
export function prepareVisitorReferee(
  context: Context,
  call: { readonly alias: string; readonly callId: string; readonly action: string },
  hints: Hints = {},
  /** Given for words that name no thing: they may become any act it lists. */
  menu?: VisitorWordsMenu,
) {
  const { action, alias, callId } = call;
  const { policy, current, visitor, lifecycle } = context;
  // Keep the visitor speech bound and PostgreSQL-safe text rules.
  if (
    typeof action !== "string" ||
    !action.trim() ||
    action.length > 512 ||
    action.includes("\u0000") ||
    !action.isWellFormed()
  )
    return { ok: false, reason: "Describe your action in 1 to 512 characters." } as const;
  if (!visitor.spaceId)
    return { ok: false, code: "not-joined", reason: "Join as a visitor first." } as const;
  const { toolId, targetId } = hints;
  // A constrained selection must carry the public handles back, even for a single possible pair.
  const pair = !hints.onlyNamed && toolId && targetId ? { toolId, targetId } : undefined;
  const eligible = pair && visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
  if (eligible && !eligible.ok) return eligible;
  const { tenantId, worldId, timelineId, partitionId, revision } = current.state;
  return {
    ok: true,
    request: {
      alias,
      callId,
      action,
      tenantId,
      worldId,
      principalId: visitor.principalId,
      personaId: visitor.personaId,
      spaceId: visitor.spaceId,
      ...(eligible && pair
        ? {
            ...describePair(context, pair),
            ...((eligible.conditions.length || !eligible.offers.length) && {
              conditions: eligible.conditions,
              offers: eligible.offers,
            }),
          }
        : selectionMenu(context, hints)),
      ...(menu && { menu }),
      ...(hints.onlyNamed && { onlyNamed: true as const }),
    },
    ...(pair && { pair }),
    ...(eligible && { effects: eligible.offers }),
    timelineId,
    partitionId,
    revision,
  } as const;
}

/**
 * What the player could do when the request was prepared, as one digest. How things look and who has
 * acted since are left out: a ruling holds until an act or effect it was picked from changes.
 */
function optionsOf({ request, pair, effects }: Prepared): string {
  const { spaceId, offers = [], menu } = request;
  const listed = [
    ...(effects ?? offers),
    ...(menu?.acts ?? []).map(({ hint: _, suggestion: _suggestion, ...act }) => act),
  ].map((option) => encodeCanonicalNodeJson(option));
  return sha256Hex(
    new TextEncoder().encode(encodeCanonicalNodeJson([spaceId, pair ?? null, listed.sort()])),
  );
}

/** The private record of one ruling: the words, what was chosen for them, and the call's receipt. */
export interface RefereeEvidence {
  /** Route for a refusal before dispatch. */
  readonly partitionId?: string;
  /** Absent when picked for writing: nothing but the thing keeps the writing. */
  readonly action?: string;
  pair?: VisitorRefereePair;
  readonly clarification?: readonly string[];
  /** The act the model picked from the list. */
  readonly chosen?: VisitorOffer["act"];
  /** A ruling made directly, with only the handles its author learned. */
  readonly interpreted?: VisitorOffer["act"];
  readonly modelStatus: "picked" | "off" | "budget" | "unavailable" | "invalid" | "not-asked";
  readonly refusal?: { readonly code: string; readonly reason?: string };
  /** The exact admission answer that withheld the call. Never the player's to read. */
  readonly cause?: string;
  /** No model receipt exists when dispatch itself was refused. */
  readonly receipt?: Receipt;
  /** The call that found what the act takes from the player's words, when it takes any. */
  readonly operandsReceipt?: Receipt;
}

/** The act of the menu a reply picked, though its call may have failed after that. */
function pickedOf(menu: VisitorWordsMenu | undefined, reply: Reply): VisitorOffer | undefined {
  const picked = reply.status === "completed" ? reply.value.proposal : reply.rejectedProposal;
  return picked && typeof picked === "object" && "kind" in picked && picked.kind === "act"
    ? menu?.acts["offer" in picked ? Number(picked.offer) : -1]
    : undefined;
}

function isClarification(proposal: unknown) {
  return (
    !!proposal && typeof proposal === "object" && "kind" in proposal && proposal.kind === "which"
  );
}

/** What the evidence keeps of the words and of the calls they took. */
function askedOf({ request: { action, menu } }: Prepared, reply: Reply): RefereeEvidence {
  const { record, operandsRecord } = reply;
  const picked = pickedOf(menu, reply);
  const apart = picked
    ? takesApart(picked)
    : (reply.status === "failed" || isClarification(reply.value.proposal)) &&
      menu?.acts.some(takesApart);
  return {
    ...(!apart && { action }),
    modelStatus:
      reply.status === "completed"
        ? "picked"
        : reply.code === "invalid_output" || reply.code === "refused"
          ? "invalid"
          : reply.code === "budget_exceeded" || reply.code === "spend-cap-reached"
            ? "budget"
            : "unavailable",
    receipt: record,
    ...(operandsRecord && { operandsReceipt: operandsRecord }),
  };
}

type Prepared = Extract<ReturnType<typeof prepareVisitorReferee>, { ok: true }>;

export interface RecordedRefereeEffect {
  readonly lifecycleFollows?: true;
  readonly transition:
    | (Pick<RefereeTransition, "toolId"> & Omit<PublicTransition, "toolId">)
    | null;
  readonly revision: string;
  readonly simulationTime: string;
}

/** Refuses a receipt that is not this request's own, or a context it was not prepared in. */
function verifyReply({ current, visitor }: Context, prepared: Prepared, { record }: Reply) {
  const { request } = prepared;
  const a = record.attribution;
  if (
    record.callId !== request.callId ||
    record.alias !== request.alias ||
    a.tenantId !== request.tenantId ||
    a.worldId !== request.worldId ||
    a.principalId !== request.principalId ||
    a.personaId !== request.personaId ||
    a.actorId !== null ||
    a.audience?.kind !== "space" ||
    a.audience.id !== request.spaceId
  )
    throw new TypeError("Visitor referee receipt does not match the prepared request.");
  const { state } = current;
  if (
    state.tenantId !== request.tenantId ||
    state.worldId !== request.worldId ||
    state.timelineId !== prepared.timelineId ||
    state.partitionId !== prepared.partitionId ||
    visitor.principalId !== request.principalId ||
    visitor.personaId !== request.personaId
  )
    throw new TypeError("Visitor referee settlement context does not match the prepared request.");
}

/** An act the player's words fit, though they leave out something it takes, or ask too much. */
interface Unfit {
  readonly offer: VisitorOffer;
  readonly operands: Exclude<VisitorOperands, { given: unknown }>;
}

// Resolve only a unique, visible way. Travel offers can include remembered exits.
function wayEnquiry(menu: VisitorWordsMenu, action: string) {
  const name = /^look\s+(?:along|down|up|through)\s+(.+?)[?.!]*$/iu.exec(action.trim())?.[1];
  if (!name) return;
  const ways = menu.acts.flatMap((offer) => {
    const { kind, target } = offer.act;
    return kind === "examine" &&
      offer.act.sense === "look" &&
      typeof target === "string" &&
      target.startsWith("way:")
      ? [{ id: target, name: target.slice(4), offer }]
      : [];
  });
  const matches = visitorMatches(ways, name);
  return matches.length === 1 ? matches[0]?.offer : undefined;
}

function lookEnquiry(menu: VisitorWordsMenu, action: string, offer?: VisitorOffer) {
  if (
    /^(?:(?:look|listen|feel)(?: around| here| around here)?|where am i|what(?: is|['’]s) here)[?.!]*$/iu.test(
      action.trim(),
    )
  )
    return menu.acts.find(
      ({ act }) => act.kind === "examine" && act.target === "here" && !act.sense,
    );
  const look = offer ?? menu.acts.find(({ act }) => act.kind === "examine" && !act.target);
  const targets = look?.asks?.target;
  if (!look || targets?.kind !== "one") return;
  const name =
    /^(?:(?:take a closer )?look(?: closely)?\s+(?:at|down|through|up|along)|inspect|examine)\s+(.+?)[?.!]*$/iu.exec(
      action.trim(),
    )?.[1];
  if (name) {
    const choices = targets.of.map(({ value, says }) => ({ id: value, name: says }));
    if (!visitorMatches(choices, name).length)
      return {
        ...look,
        refusal: { code: "no-effect", reason: "You cannot look closely at that here." },
      };
  }
  if (offer || /^(?:look|inspect|examine)\b/iu.test(action.trim()))
    return { offer: look, operands: { missing: [targets.says] } };
  return undefined;
}

function asksForDirection(action: string) {
  return /^what (?:do|should|can) i do(?: now| next| here)?[?.!]*$/iu.test(
    action.trim().replace(/\s+/gu, " "),
  );
}

/** Only direct speech reaches the listener. Reported speech repeats the same resident. */
function directionTo(menu: VisitorWordsMenu, text: string) {
  const listeners = menu.acts.filter(
    ({ resident, whole, act }) => resident && whole && !act.speech,
  );
  if (listeners.length !== 1) return undefined;
  const { whole: _, ...talk } = listeners[0]!;
  return { ...talk, payload: { ...talk.payload, text } };
}

/** What the model chose of a words menu: an act of the list, or none. A strike or find is neither. */
function chosenOf(
  { request }: Prepared,
  reply: Reply,
  original?: string | null,
):
  | VisitorOffer
  | Unfit
  | "none"
  | "guidance"
  | "inventory"
  | "time"
  | { alternatives: string[] }
  | undefined {
  const { menu } = request;
  if (!menu || reply.status !== "completed") return undefined;
  const { proposal } = reply.value;
  if (!proposal || typeof proposal !== "object" || !("kind" in proposal)) return undefined;
  if (proposal.kind === "guidance" || asksForDirection(request.action))
    return directionTo(menu, request.action) ?? "guidance";
  if (proposal.kind === "inventory" || proposal.kind === "time") return proposal.kind;
  const way = wayEnquiry(menu, request.action);
  if (way) return way;
  if (proposal.kind === "none") return lookEnquiry(menu, request.action) ?? "none";
  if (proposal.kind === "which" && "offers" in proposal && Array.isArray(proposal.offers)) {
    const names = new Set<string>();
    for (const index of proposal.offers.slice(0, SUGGESTED)) {
      if (!Number.isSafeInteger(index)) return undefined;
      if (index < 0) {
        const strike = "strikes" in request && request.strikes?.[-1 - index];
        if (!strike) return undefined;
        names.add(strike);
        continue;
      }
      const offer = menu.acts[index];
      if (!offer || offer.unseen) return undefined;
      names.add(offer.says);
    }
    return names.size ? { alternatives: [...names] } : "none";
  }
  const offer = pickedOf(menu, reply);
  if (!offer) return undefined;
  if (offer.says === request.action && original === null && (offer.whole || offer.asks))
    return { offer, operands: { missing: ["the original words"] } };
  const action = offer.says === request.action ? (original ?? request.action) : request.action;
  const { whole, ...rest } = offer;
  if (whole) {
    const line = reply.nextAct ? action.slice(0, reply.nextAct).trimEnd() : action;
    const report = offer.act.speech === "report";
    const text =
      report && !offer.resident && /^(ask|tell|say)\s/iu.test(line)
        ? `I ${line[0]!.toLowerCase()}${line.slice(1)}${/[.!?]$/u.test(line) ? "" : "."}`
        : line;
    if (
      !validSpeechText(text) ||
      (report && offer.resident && !validSpeechText(`[Reported speech] ${text}`))
    )
      return { offer, operands: { over: ["a shorter description of the speech"] } };
    return { ...rest, payload: { ...rest.payload, [whole]: text } };
  }
  if (!offer.asks) return offer;
  const operands = "operands" in proposal ? (proposal.operands as VisitorOperands) : undefined;
  if (!operands) return undefined;
  if (!("given" in operands)) {
    if (offer.act.kind === "examine" && "missing" in operands)
      return lookEnquiry(menu, action, offer) ?? { offer, operands };
    return { offer, operands };
  }
  if (offer.act.speech === "excerpt") {
    const range = operands.given.text;
    if (!range || typeof range !== "object" || !("from" in range)) return undefined;
    const text = action.slice(range.from, range.to);
    if (!validSpeechText(text)) return undefined;
    const { asks: _, ...chosen } = offer;
    return { ...chosen, payload: { ...offer.payload, text } };
  }
  const filled = withOperands(offer, operands, action, "typed");
  return filled.writes && action !== request.action
    ? { ...filled, clarifiedWriting: true }
    : filled;
}

const inWords = (parts: readonly string[], joint: string) =>
  parts.length > 1 ? `${parts.slice(0, -1).join("; ")}; ${joint} ${parts.at(-1)}` : parts[0];

/** The refusal of words that fit an act but leave out what it takes, or ask more than it could. */
const unfit = ({ offer, operands }: Unfit) =>
  refused({
    code: "no-effect",
    reason: `You could ${offer.says}, but your words ${
      "over" in operands
        ? `ask for too much. Say it again with ${inWords(operands.over, "and")}`
        : `leave something out. Say it again with ${inWords(operands.missing, "and")}`
    }.`,
  });

/** How many local acts a refusal names: enough to show the sort of thing, few enough to read. */
const SUGGESTED = 4;

function answerQuestion(act: VisitorAct, question: "inventory" | "time") {
  const {
    policy,
    spaceId,
    state,
    current: { possessions },
  } = act;
  const view = lookAsVisitor(policy, spaceId, state, possessions, act);
  if (!view.ok) return "You can’t tell from here.";
  const { carried, lighting } = livingLook({
    state,
    view,
    sight: { policy, observer: act, possessions, anchor: spaceId },
  });
  if (question === "inventory") {
    const names = carried.map((thing) => sentenceName(thing));
    return names.length ? `You’re carrying ${inWords(names, "and")}.` : "You’re carrying nothing.";
  }
  return (
    lighting.visibleFacts?.find(({ subject, fact }) => subject === "here" && fact === "light")
      ?.words ?? "You can’t tell the time from here."
  );
}

/** Smell and taste offers depend on hidden contents. Even naming the act would give them away. */
function darkSuggestions({ acts, things }: VisitorWordsMenu, visitor: VisitorAct) {
  const { policy, current, behavior } = visitor;
  const body = visitorBodySenses(policy);
  const carried = new Set(things.filter((thing) => thing.carried).map((thing) => thing.id));
  const available = new Set<string>();
  for (const { act, unseen, ending, refusal } of acts) {
    if (unseen || ending || refusal) continue;
    if (act.kind === "light") {
      if (typeof act.target !== "string" || !carried.has(act.target) || available.has("light"))
        continue;
      const target = resolveVisitorTarget(policy, current, visitor, act.target);
      if (!target.ok || lightSupplyEmpty(current.state, behavior.policy.processes, target.objectId))
        continue;
    }
    available.add(act.kind);
  }
  const suggestions = [];
  if (body.includes("hearing") && available.has("listen")) suggestions.push("listen");
  if (body.includes("touch") && available.has("touch")) suggestions.push("feel around");
  if (available.has("light")) suggestions.push("light a light you carry");
  return suggestions;
}

function localSuggestions({ acts }: VisitorWordsMenu) {
  const kinds = new Map<string, string>();
  for (const { act, says, suggestion, unseen, everywhere, ending, refusal } of acts)
    if (suggestion && !unseen && !everywhere && !ending && !refusal && !kinds.has(act.kind))
      kinds.set(act.kind, suggestion === true ? says : suggestion);
  return [...kinds.values()].slice(0, SUGGESTED);
}

/** The refusal of words that fit no act, naming a few of different kinds that are open now. */
function fitsNone(menu: VisitorWordsMenu, visitor: VisitorAct, guidance: boolean) {
  const { policy, spaceId, state, senses } = visitor;
  const dark = visitorDark(policy, spaceId, state, senses);
  const local = localSuggestions(menu);
  const open = inWords(dark ? [...darkSuggestions(menu, visitor), ...local] : local, "or");
  const goals = guidance
    ? (visitor.state.games?.open ?? []).flatMap(({ game, players }) => {
        if (!players.some((player) => player.status === "playing" && samePerson(player, visitor)))
          return [];
        const declared = visitor.policy.games?.find(({ id }) => id === game);
        return declared ? [`${declared.name}: ${declared.about}`] : [];
      })
    : [];
  const reason = guidance
    ? goals.join(" ") || (dark ? "It is too dark to see." : "Look around to see what’s here.")
    : "Nothing you can do here matches that.";
  return refused({
    code: "no-effect",
    reason: open ? `${reason} You could ${open}.` : reason,
  });
}

/** Record only a listed choice or a validated strike, even if the scene has since changed. */
function interpretation(
  policy: VisitorMap,
  { request, pair }: Prepared,
  reply: Reply,
): VisitorOffer["act"] {
  const undecided = { kind: "undecided" };
  if (reply.status !== "completed") {
    const picked = pickedOf(request.menu, reply);
    return picked && takesApart(picked) ? picked.act : undecided;
  }
  const { proposal } = reply.value;
  if (!proposal || typeof proposal !== "object" || !("kind" in proposal)) return undecided;
  if (proposal.kind === "none") return { kind: "none" };
  if (proposal.kind === "act") return pickedOf(request.menu, reply)?.act ?? undecided;
  const offered = request.offers?.find(
    (offer: Offer) =>
      Object.keys(offer).length === Object.keys(proposal).length &&
      Object.entries(offer).every(
        ([key, value]) => Object.hasOwn(proposal, key) && Reflect.get(proposal, key) === value,
      ),
  );
  // Discovery offers name hidden things by list position. Only success reveals a handle.
  if (offered?.kind === "found") return { kind: "found" };
  if (!pair) return offered ? { ...offered } : undecided;
  if (request.offers && !offered) return undecided;
  const { kind } = proposal;
  const grade = "grade" in proposal && proposal.grade;
  if (
    kind !== "kill" &&
    kind !== "destroy" &&
    !(kind === "mark" && (grade === 1 || grade === 2 || grade === 3))
  )
    return undecided;
  return {
    kind,
    ...(kind === "mark" && typeof grade === "number" && { grade }),
    toolId: visitorHandle(policy, visitorItemById(policy, pair.toolId)!),
    targetId: visitorHandle(policy, visitorItemById(policy, pair.targetId)!),
  };
}

export function settleVisitorReferee(
  context: Context,
  prepared: Prepared,
  reply: Reply,
  eventId: EventId,
) {
  verifyReply(context, prepared, reply);
  const { policy, current, visitor, lifecycle } = context;
  const { request } = prepared;
  const { state } = current;
  let { pair } = prepared;
  let operands: VisitorRefereePair | undefined;
  let evidence: RefereeEvidence = {
    ...askedOf(prepared, reply),
    interpreted: interpretation(policy, prepared, reply),
    ...(pair && { pair }),
  };
  const interpretedAs = (interpreted: VisitorOffer["act"]): RefereeEvidence => ({
    ...evidence,
    interpreted,
  });
  const disclosure = { voiceMode: "interpreted", text: "AI decision" } as const;
  // A ruling with a code says the action can't be done here, or was no answer: that is no try.
  const unchanged = (reason: string, code?: string, takesNoTime = code !== undefined) =>
    ({
      state,
      evidence: code ? { ...evidence, refusal: { code, reason } } : evidence,
      ...(takesNoTime && { takesNoTime: true as const }),
      outcome: { changed: false, reason, disclosure, ...(code && { code }) },
      effect: {
        transition: null,
        revision: state.revision.toString(),
        simulationTime: state.simulationTime.toString(),
      },
    }) as const;
  const later = state.revision !== prepared.revision;
  if (visitor.spaceId && visitor.spaceId !== request.spaceId)
    return unchanged("You are no longer in the place where you tried that.", "unknown-target");
  if (visitor.spaceId !== request.spaceId)
    return unchanged("The scene changed before the action could take effect.", undefined, true);
  const notOffered = () => unchanged("That change was not offered to the referee.", "not-offered");
  if (reply.status === "failed") {
    const proposal = reply.rejectedProposal;
    if (pair && reply.code === "invalid_output" && request.conditions && proposal) {
      const ruling =
        decideVisitorRefereeFound(policy, current, visitor, proposal) ??
        decideVisitorReferee(policy, current, visitor, pair, eventId, proposal, lifecycle);
      return ruling.changed ? notOffered() : unchanged(ruling.reason, ruling.code, true);
    }
    return unchanged("The referee could not decide this action.", reply.code);
  }

  let { proposal } = reply.value;
  const discovery = decideVisitorRefereeFound(policy, current, visitor, proposal);
  if (discovery) {
    if (
      !request.offers?.some(
        (offer) =>
          offer.kind === "found" &&
          proposal &&
          typeof proposal === "object" &&
          "thing" in proposal &&
          proposal.thing === offer.thing,
      )
    )
      return notOffered();
    if (!discovery.changed)
      return unchanged(
        discovery.code === "no-effect"
          ? "That discovery is no longer available here."
          : discovery.reason,
        discovery.code,
      );
    if (pair) {
      const eligible = visitorRefereeChoices(policy, current, visitor, pair, lifecycle);
      if (!eligible.ok) return unchanged(eligible.reason, eligible.code);
    }
    return {
      state,
      evidence: interpretedAs({ kind: "found", thing: discovery.found.id }),
      discovery: discovery.fact,
      outcome: { changed: true, reason: "You discovered something.", disclosure },
      effect: {
        transition: null,
        revision: state.revision.toString(),
        simulationTime: state.simulationTime.toString(),
      },
    } as const;
  }
  if (!pair) {
    if (!proposal || typeof proposal !== "object" || !("kind" in proposal)) return notOffered();
    if (proposal.kind === "none") return unchanged("That action has no supported effect here.");
    if (!("toolId" in proposal) || !("targetId" in proposal) || Array.isArray(proposal))
      return notOffered();
    const { toolId, targetId, ...effect } = proposal;
    const selected: Offer | undefined = request.offers?.find(
      (offer: Offer) =>
        offer.toolId === toolId &&
        offer.targetId === targetId &&
        offer.kind === effect.kind &&
        Object.keys(offer).length === Object.keys(effect).length + 2 &&
        (offer.kind !== "mark" || ("grade" in effect && effect.grade === offer.grade)),
    );
    if (!selected?.toolId || !selected.targetId) return notOffered();
    const items = candidates(context);
    const tool = items.find((item) => item.id === toolId);
    const target = items.find((item) => item.id === targetId);
    if (!tool || !target) {
      // A thing taken away may have dropped out of sight. Explain the same
      // denial as a named use, without authorizing a substitute by name.
      const found = findOperands(
        { policy, current, ...visitor, spaceId: request.spaceId },
        selected.toolId,
        selected.targetId,
      );
      if (!found.ok) return unchanged(found.reason, found.code);
      const check = decideVisitorReferee(
        policy,
        current,
        visitor,
        { toolId: found.first, targetId: found.other! },
        eventId,
        effect,
        lifecycle,
      );
      if (!check.changed && check.code) return unchanged(check.reason, check.code);
      if (later)
        return unchanged(
          tool ? "You can no longer see the target." : "You can no longer see the tool.",
          "unknown-target",
        );
      return notOffered();
    }
    pair = { toolId: tool.objectId, targetId: target.objectId };
    operands = { toolId: tool.id, targetId: target.id };
    evidence = { ...evidence, pair, interpreted: { ...selected, ...operands } };
    proposal = effect;
  }
  const result = decideVisitorReferee(policy, current, visitor, pair, eventId, proposal, lifecycle);
  if (!result.changed)
    return unchanged(result.reason, result.code ?? (later ? "no-effect" : undefined));
  if (
    prepared.pair &&
    request.offers &&
    !request.offers.some(
      (offer) =>
        proposal &&
        typeof proposal === "object" &&
        "kind" in proposal &&
        offer.kind === proposal.kind &&
        (offer.kind !== "mark" || ("grade" in proposal && proposal.grade === offer.grade)),
    )
  )
    return notOffered();
  const { personaId: _persona, ...transition } = result.transition;
  const { condition, lost } = transition;
  const told: { mark?: 1 | 2 | 3; lost?: AmountLoss } = lost
    ? { lost }
    : { mark: condition!.mark! };
  const next = createWorldState({ ...result.state, revision: state.revision + 1n });
  return {
    state: next,
    evidence,
    ...(operands && { publicTargetId: operands.targetId, publicToolId: operands.toolId }),
    outcome: {
      changed: true,
      reason: transition.killed
        ? `The blow ended ${thingName(policy, transition.targetId)}’s life.`
        : lost
          ? `The blow took ${lost.quantity} of them.`
          : condition?.broken
            ? "The tool broke the target."
            : "The tool left a mark on the target.",
      ...told,
      disclosure,
    },
    effect: {
      transition,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    },
  } as const;
}

type PublicTransition = Pick<
  RefereeTransition,
  "spaceId" | "targetId" | "condition" | "lost" | "killed"
> & {
  readonly toolId?: never;
};

export interface VisitorRefereePayload {
  /** Journal only. History resolves this operand under the reader's sight and ownership. */
  readonly historyTool?: ObjectId;
  readonly effect: Omit<RecordedRefereeEffect, "transition"> & {
    readonly transition: PublicTransition | null;
  };
  readonly outcome: ReturnType<typeof settleVisitorReferee>["outcome"] & {
    readonly confirmed?: true;
    readonly mark?: 1 | 2 | 3;
    readonly lost?: AmountLoss;
  };
  readonly deed?: RecordedDeed;
}

export function publicVisitorRefereePayload({
  effect: { revision, simulationTime, transition },
  outcome,
}: ReturnType<typeof settleVisitorReferee>): VisitorRefereePayload {
  return {
    outcome,
    effect: {
      revision,
      simulationTime,
      ...(transition?.killed && { lifecycleFollows: true }),
      transition: transition && {
        spaceId: transition.spaceId,
        targetId: transition.targetId,
        ...(transition.condition && { condition: transition.condition }),
        ...(transition.lost && { lost: transition.lost }),
        ...(transition.killed && { killed: transition.killed }),
      },
    },
  };
}

export function replayRecordedReferee(
  state: WorldState,
  effect: RecordedRefereeEffect | VisitorRefereePayload["effect"],
): WorldState {
  const revision = effect.transition ? state.revision + 1n : state.revision;
  const simulationTime = BigInt(effect.simulationTime) as WorldState["simulationTime"];
  if (effect.revision !== revision.toString() || simulationTime < state.simulationTime)
    throw new PartitionStateIntegrityError("revision-mismatch");
  if (!effect.transition && simulationTime === state.simulationTime) return state;
  const at = { ...state, simulationTime };
  // Public journal entries carry the death in the following lifecycle event.
  const apply = effect.lifecycleFollows ? replayVisitorRefereeStrike : replayVisitorReferee;
  return createWorldState({
    ...(effect.transition ? apply(at, effect.transition) : at),
    revision,
  });
}

export type PreparedReferee = Parameters<typeof settleVisitorReferee>[1];

export type RefereeAnswer =
  | {
      readonly ok: false;
      readonly pickedOffer?: number;
      readonly nextAct?: number;
      readonly code?: "referee-off" | "referee-budget" | "referee-paused" | "referee-unavailable";
      readonly cause?: string;
      readonly reason: string;
    }
  | { readonly ok: true; readonly reply: Parameters<typeof settleVisitorReferee>[2] };

export class RefereePrepared extends Error {
  constructor(
    readonly prepared: PreparedReferee,
    readonly anchor: SpaceId,
    /** Whether the words are kept apart, so that no record may hold them. */
    private readonly held = false,
  ) {
    super("Referee prepared");
  }

  /** The request as its pending receipt keeps it; the settling step puts held words back. */
  get recorded(): PreparedReferee {
    const { prepared, held } = this;
    return held ? { ...prepared, request: { ...prepared.request, action: "" } } : prepared;
  }
}

/**
 * The kernel's own events of a death the referee settled, and of the successor it names: `before`
 * the death there is still what is lost in it, and `state` is after it.
 */
function refereeDeathEvents(
  act: VisitorAct,
  before: WorldState,
  state: WorldState,
  objectId: ObjectId,
): readonly WorldSemanticEvent[] {
  const intent = requestSuccessorIntent(state, act.behavior.policy, objectId);
  return causedEvents(act, state, [
    { type: "lifecycle.died", payload: refereeDeath(before, objectId) },
    ...("successorId" in intent
      ? [
          {
            type: "lifecycle.successor-intended" as const,
            payload: { objectId, successorId: intent.successorId, rule: intent.rule },
          },
        ]
      : []),
  ]);
}

const off = { code: "referee-off", reason: "The referee is off for this game." };
const unavailable = {
  code: "unavailable",
  reason: "The referee is unavailable for this action.",
};

/** Finds what the visitor names and all they could do with it now, or says why it can't be asked. */
function preparing(
  act: VisitorAct,
  context: Context,
  { action, toolId, targetId, onlyNamed }: Hints & { action: string },
): { readonly prepared: Prepared } | { readonly refusal: WorldCommandAppend } {
  const no = (refusal: { code: string; reason: string }) => ({ refusal: refused(refusal) });
  const resolve = (operand: ObjectId) =>
    resolveVisitorTarget(context.policy, context.current, act, operand);
  const tool = toolId && resolve(toolId);
  const target = targetId && resolve(targetId);
  if (target && !target.ok && target.code === "group") return no(target);
  if (tool && !tool.ok && tool.code === "group") return no(tool);
  if (!act.referee) return no(toolId || targetId ? unavailable : off);
  if (tool && !tool.ok) return no(tool);
  if (target && !target.ok) return no(target);
  const { alias, words } = act.referee;
  const alone = toolId === undefined && targetId === undefined;
  if (alone && !words) return no(off);
  const scene = alone && words && visitorScene(act, action, words.around);
  const prepared = prepareVisitorReferee(
    context,
    { alias: alone && words ? words.alias : alias, action, callId: act.eventId },
    {
      ...(onlyNamed && { onlyNamed }),
      ...(tool && { toolId: tool.objectId }),
      ...(target && { targetId: target.objectId }),
    },
    scene ? wordsMenu(scene) : undefined,
  );
  if (!prepared.ok)
    return no({
      code: "code" in prepared ? prepared.code : "invalid-input",
      reason: prepared.reason,
    });
  return { prepared };
}

const again = {
  code: "scene-changed",
  reason:
    "What you could do here changed before that was decided, so nothing happened. Look again.",
};

/** Whether what the player could do has changed since `asked`. */
function changedSince(
  act: VisitorAct,
  context: Context,
  named: Hints & { action: string },
  asked: Prepared,
) {
  // With no referee nothing can be asked again: the acts' own rules judge the ruling.
  if (!act.referee) return false;
  const now = preparing(act, context, named);
  return "refusal" in now || optionsOf(now.prepared) !== optionsOf(asked);
}

/** A longer request, a way or an authored use still belongs to the referee. */
function namesUnavailablePerson(action: string, menu: VisitorWordsMenu, act: VisitorAct) {
  const phrase = action.trim().toLowerCase();
  if (!phrase.startsWith("follow ")) return false;
  const fallback = phrase.replace(/[.!?]$/u, "");
  const matches = (label: string) =>
    label.toLowerCase() === phrase || label.toLowerCase() === fallback;
  if (menu.acts.some(({ says }) => matches(says))) return false;
  const named = (name: string | undefined) => name !== undefined && matches(`follow ${name}`);
  return (
    act.locked.players?.some(({ playerName, personaId }) =>
      named(playerName ?? guestLabel(personaId)),
    ) ||
    act.state.entities.some(
      (entity) => isCharacter(entity) && named(visitorItemById(act.policy, entity.objectId)?.name),
    )
  );
}

/** Leaves the attempt to the referee, or says why it can't. */
function ask(
  act: VisitorAct,
  context: Context,
  named: Hints & { action: string },
  unless: string | undefined,
  confirm?: string,
) {
  const found = preparing(act, context, named);
  if ("refusal" in found) return found.refusal;
  const { prepared } = found;
  if (unless === optionsOf(prepared))
    return {
      ...refused({ code: OPTIONS_UNCHANGED, reason: "Nothing you could do has changed." }),
      visitorDenial: "policy-denied",
    };
  const { offers, menu } = prepared.request;
  const direct = act.referee?.words?.direct;
  const guidance = menu && direct && confirm === undefined && asksForDirection(named.action);
  const chosen = guidance
    ? directionTo(menu, named.action)
    : menu && direct?.(named.action, menu.acts, act, confirm);
  if (chosen?.refusal)
    return { ...refused(chosen.refusal), visitorDenial: "policy-denied" as const };
  if (
    !chosen &&
    menu &&
    direct &&
    confirm === undefined &&
    namesUnavailablePerson(named.action, menu, act)
  )
    return {
      ...refused({ code: "no-effect", reason: "You can only follow another player who is here." }),
      visitorDenial: "policy-denied" as const,
    };
  if (guidance && !chosen)
    return { ...fitsNone(menu, act, true), visitorDenial: "policy-denied" as const };
  if (chosen)
    return {
      ...act.append(VISITOR_REFEREE, null, { receipt: { chosen, directPhrase: true } }),
      takesNoTime: true as const,
    };
  if (confirm !== undefined)
    return refused({
      code: "invalid-input",
      reason: "This confirmation does not match the warned act.",
    });
  if (offers?.length === 0 && !menu?.acts.length)
    return {
      ...refused({
        code: named.onlyNamed ? "invalid_output" : "no-effect",
        reason: "That action has no supported effect here.",
      }),
      visitorDenial: "policy-denied",
    };
  throw new RefereePrepared(
    prepared,
    act.spaceId,
    act.referee?.held !== undefined || act.referee?.words?.held !== undefined,
  );
}

const REFEREE_FIELDS = [
  "schemaVersion",
  "action",
  "held",
  "toolId",
  "targetId",
  "onlyNamed",
  "confirmCommandId",
  "unless",
];

/** Whether a saved ruling is this player's own, made in this part of the world. */
function asksFor({ current: { state }, visitor }: Context, { request, ...at }: Prepared) {
  return (
    request.principalId === visitor.principalId &&
    request.personaId === visitor.personaId &&
    request.worldId === state.worldId &&
    at.timelineId === state.timelineId &&
    at.partitionId === state.partitionId
  );
}

function perceived(event: Omit<RecordedVisitorEvent, "type">): PerceiveRecorded {
  const { effect, deed } = event.payload as VisitorRefereePayload;
  const { transition } = effect;
  if (!transition) return () => undefined;
  return perceiveUse(event, { ...transition, ...(deed && { deed }) });
}

function discoverySenses(policy: VisitorMap, objectId: string) {
  const actions = visitorConditionsOf(policy, objectId).find(
    (rule) => rule.state === "found",
  )?.actions;
  return discoveryNeedSenses(visitorItemById(policy, objectId)?.discoverBy, actions);
}

export const attemptingFamily: VisitorFamily<"attempting"> = {
  id: "attempting",
  commands: [VISITOR_REFEREE],
  events: [VISITOR_REFEREE],
  receipt(event) {
    const { historyTool, ...payload } = event.payload as VisitorRefereePayload;
    return historyTool ? { ...event, payload, payloadHash: computePayloadHash(payload) } : event;
  },
  perceived: true,
  decode({ payload }) {
    const { action, held } = payload;
    const confirmation = confirmationOf(payload);
    if (
      !Object.keys(payload).every((key) => REFEREE_FIELDS.includes(key)) ||
      ("onlyNamed" in payload &&
        (payload.onlyNamed !== true || !("toolId" in payload || "targetId" in payload))) ||
      (held === undefined
        ? !validSpeechText(action)
        : typeof held !== "string" || !HELD_WORDS_ID.test(held) || "action" in payload) ||
      ("unless" in payload && typeof payload.unless !== "string")
    )
      return undefined;
    const referee = {
      ...(typeof action === "string" && { action }),
      ...(payload.onlyNamed === true && { onlyNamed: true as const }),
      ...("toolId" in payload && { toolId: decodeOpaqueId(payload.toolId, "ObjectId") }),
      ...("targetId" in payload && { targetId: decodeOpaqueId(payload.targetId, "ObjectId") }),
    };
    return joined({
      referee,
      ...confirmation,
      ...("unless" in payload && { unless: payload.unless as string }),
    });
  },
  // Its own strikes and finds are ruled by this step itself, beside the acts the others offer.
  offers: offersFrom(() => []),
  run(act, { referee: named, confirmCommandId, unless }) {
    const { commandId } = act;
    const action = named.action ?? act.referee?.held ?? act.referee?.words?.held;
    if (action === undefined) return refused(act.referee?.words ? unavailable : off);
    const decision = act.locked.refereeDecision;
    // A refusal before the first choice cannot rule out writing. Prefer the original
    // offers, even if the thing has since left the player's hands.
    const undecided = (): RefereeEvidence => {
      const words = act.referee?.words;
      const scene =
        !decision &&
        !named.toolId &&
        !named.targetId &&
        words &&
        visitorScene(act, action, words.around);
      const menu = decision ? decision.prepared.request.menu : scene ? wordsMenu(scene) : undefined;
      return {
        modelStatus: "not-asked",
        ...(!menu?.acts.some(takesApart) && { action }),
        interpreted: { kind: "undecided" },
        ...(act.request.route && { partitionId: act.request.route.partitionId }),
      };
    };
    const held = heldBy(act);
    if (!held.ok) return { ...held.refusal, referee: undecided() };
    const context: Context = {
      policy: act.policy,
      current: act.current,
      lifecycle: act.behavior.policy.lifecycle,
      visitor: act,
    };
    const referee = { ...named, action };
    const confirmed = confirmCommandId !== undefined;
    const mismatch = () => ({
      ...refused({
        code: "invalid-input",
        reason: "This confirmation does not match the warned act.",
      }),
      referee: undecided(),
    });
    if (
      confirmed &&
      (decision ? !asksFor(context, decision.prepared) : !act.referee?.words?.direct)
    )
      return mismatch();
    if (!decision) {
      // Words alone may ask for what is no work, so only a strike at something named is one yet.
      const tired =
        (referee.toolId ?? referee.targetId) !== undefined && tooTired(act, actingHolder(act));
      const result = tired || ask(act, context, referee, unless, confirmCommandId);
      return result.outcome === "committed" ? result : { ...result, referee: undecided() };
    }
    const { answer } = decision;
    if (!answer.ok) {
      const picked =
        answer.pickedOffer === undefined
          ? undefined
          : decision.prepared.request.menu?.acts[answer.pickedOffer];
      return {
        ...refused({ code: answer.code ?? "unavailable", reason: answer.reason }),
        referee: {
          ...(picked
            ? {
                modelStatus: "unavailable" as const,
                chosen: picked.act,
                ...(!takesApart(picked) && { action }),
              }
            : undecided()),
          ...(answer.cause && { cause: answer.cause }),
        },
        visitorDenial: answer.code ?? "unavailable",
      };
    }
    const { reply } = answer;
    const { request } = decision.prepared;
    const prepared = { ...decision.prepared, request: { ...request, action } };
    const chosen = chosenOf(prepared, reply, act.referee?.words?.original);
    const askAgain = (): WorldCommandAppend => {
      const picked = pickedOf(prepared.request.menu, reply);
      return {
        ...refused(again),
        visitorDenial: "policy-denied",
        referee: {
          ...askedOf(prepared, reply),
          ...(picked
            ? { chosen: picked.act }
            : { interpreted: interpretation(context.policy, prepared, reply) }),
        },
      };
    };
    const changed = () => !decision.unchanged && changedSince(act, context, referee, prepared);
    // A confirmed act stands or falls by its warned effect alone, compared once that is known.
    if (!confirmed && reply.status === "completed" && changed()) {
      verifyReply(context, prepared, reply);
      return askAgain();
    }
    if (chosen) {
      verifyReply(context, prepared, reply);
      const { menu } = prepared.request;
      const evidence: RefereeEvidence = askedOf(prepared, reply);
      if (typeof chosen === "string" || "alternatives" in chosen)
        return {
          ...(chosen === "inventory" || chosen === "time"
            ? refused({ code: "no-effect", reason: answerQuestion(act, chosen) })
            : typeof chosen === "string"
              ? fitsNone(menu!, act, chosen === "guidance")
              : refused({
                  code: "no-effect",
                  reason: `Which do you mean: ${inWords(chosen.alternatives, "or")}?`,
                })),
          visitorDenial: "policy-denied",
          referee: {
            ...evidence,
            ...(typeof chosen !== "string" && { clarification: chosen.alternatives }),
            interpreted: { kind: typeof chosen === "string" ? "none" : "undecided" },
          },
        };
      if ("operands" in chosen)
        return {
          ...unfit(chosen),
          visitorDenial: "policy-denied",
          referee: { ...evidence, chosen: chosen.offer.act },
        };
      if (chosen.refusal)
        return {
          ...refused(chosen.refusal),
          visitorDenial: "policy-denied",
          referee: { ...evidence, chosen: chosen.act },
        };
      if (chosen.ending) {
        const confirm = confirming(act, { referee, chosen: chosen.act }, confirmed, {
          anyScene: true,
        });
        if (!confirm.matches()) return mismatch();
        if (!confirmed)
          return {
            ...confirm.warn(chosen.ending),
            referee: { ...evidence, chosen: chosen.act },
          };
      }
      // The act is the sender's own next command, judged then as any other they send. Here only the
      // choice is recorded: it changes nothing and says nothing in the world.
      return {
        ...act.append(VISITOR_REFEREE, null, {
          receipt: { chosen, ...(!confirmed && { refereeOptions: optionsOf(prepared) }) },
        }),
        referee: { ...evidence, chosen: chosen.act },
        takesNoTime: true,
      };
    }
    const settled = settleVisitorReferee(context, prepared, answer.reply, act.eventId);
    const { transition } = settled.effect;
    const discovery = "discovery" in settled ? settled.discovery : undefined;
    const denial = missingRequirement(
      act,
      transition
        ? { kind: "use", use: "strike", targetId: transition.targetId }
        : discovery
          ? { kind: "discovery", senses: discoverySenses(act.policy, discovery.objectId) }
          : undefined,
    );
    const support = transition?.condition?.broken
      ? afterSupportChange(
          act,
          settled.state,
          act.current.possessions,
          act.eventId,
          transition.targetId,
        )
      : undefined;
    // The warning holds for these words, this effect on this thing and what it brings down.
    const confirm = confirming(
      act,
      {
        referee,
        ...(transition && {
          targetId: transition.targetId,
          killed: transition.killed === true,
          broken: transition.condition?.broken === true,
        }),
        falls: support?.ok
          ? support.notices
              .filter(({ change }) => change.to === "fallen")
              .map(({ change }) => change.objectId)
          : [],
      },
      confirmed,
      { anyScene: true },
    );
    if (confirmed && !(transition && confirm.matches())) return changed() ? askAgain() : mismatch();
    if (denial) return { ...denial, referee: settled.evidence };
    if (support && !support.ok) return { ...refused(support), referee: settled.evidence };
    const person = actingHolder(act);
    if (transition) {
      const tired = tooTired(act, person);
      if (tired) return { ...tired, referee: settled.evidence };
      const warned = confirm.warning(
        transition.targetId,
        transition.condition,
        {
          use: "strike",
          ...(transition.killed && { killed: true }),
        },
        support?.notices,
      );
      if (warned) return { ...warned, referee: settled.evidence };
    }
    const deed =
      transition &&
      deedOfUse(
        { ...act, after: support?.state ?? settled.state },
        { ...transition, use: "strike" },
      );
    const payload = {
      ...publicVisitorRefereePayload(settled),
      ...(transition && { historyTool: transition.toolId }),
      ...(deed && { deed }),
    };
    const lifecycle = transition?.killed
      ? refereeDeathEvents(act, context.current.state, settled.state, transition.targetId)
      : [];
    const next = lifecycle.length
      ? createWorldState({
          ...settled.state,
          revision: settled.state.revision + BigInt(lifecycle.length),
        })
      : (support?.state ?? settled.state);
    // Death ends both the actor's decisions and any outstanding region dwells.
    const { schedules } = act.locked.document;
    const remaining = transition?.killed
      ? schedules.filter((item) => item.payload.objectId !== transition.targetId)
      : schedules;
    const settlement = settling(act);
    const doing = transition
      ? worked(act, person, { use: "strike", targetId: transition.targetId })
      : act;
    const append = {
      ...doing.append(
        VISITOR_REFEREE,
        confirmed && transition
          ? { ...payload, outcome: { ...payload.outcome, confirmed: true } }
          : payload,
        {
          simulationTime: next.simulationTime,
          ...("discovery" in settled
            ? {
                settlement: {
                  ...settlement,
                  action: { kind: "referee", discovery: settled.discovery },
                },
              }
            : transition && {
                settlement: { ...settlement, action: { kind: "referee", after: next } },
              }),
          lifecycle,
          receipt: {
            ...("publicTargetId" in settled && {
              refereeTargetId: settled.publicTargetId,
              refereeToolId: settled.publicToolId,
            }),
            ...(transition?.lost && { lost: transition.lost }),
          },
          ...(support?.notices.length
            ? { ...settlingGone(act, next), notices: support.notices }
            : { changed: next, remaining }),
        },
      ),
      referee: settled.evidence,
      ...("takesNoTime" in settled && { takesNoTime: true as const }),
    };
    if (!transition || append.outcome === "rejected") return append;
    if ((lifecycle.length || support?.notices.length) && act.perception)
      return act.perceiveEvents(append);
    const recorded = {
      payload,
      eventId: act.eventId,
      commandId,
      attribution: act.attribution,
    };
    return withPerceptions(
      act,
      append,
      next,
      (policy, options) => perceived(recorded)(next, policy, options) ?? [],
    );
  },
  replay: {
    [VISITOR_REFEREE]: (state, payload) =>
      replayRecordedReferee(state, (payload as VisitorRefereePayload).effect),
  },
  recover: (event) => (event.privacyClass === "public_scene" ? perceived(event) : null),
};
