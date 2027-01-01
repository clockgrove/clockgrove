import { decodeOpaqueId, sentenceName } from "@clockgrove/contracts";
import {
  findEntity,
  fitPart,
  type HoldFact,
  type HoldFor,
  holdFact,
  personaHolder,
  remainingGifts,
  type VisitorIdentity,
  visitorKey,
  type WorldState,
  withHolds,
} from "@clockgrove/domain";
import {
  decideHoldFor,
  endHoldFor,
  mannerOf,
  recordDiscovery,
  recordHolder,
  sensesOf,
  visitorDark,
  visitorsOf,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../journal-verification.js";
import { answeredNo, refused, type VisitorAct } from "./act.js";
import { commonsResults } from "./commons-results.js";
import { VISITOR_COMMONS } from "./events.js";
import { recordFact, replayFact } from "./facts.js";
import { findOperands, findPerson, othersIn } from "./finding.js";
import { installedMap } from "./mobility.js";
import { namedApart, offer, type VisitorScene } from "./offers.js";
import { decodeAction } from "./reading.js";

export type HoldAction =
  | { kind: "ask-hold"; objectId: string; personId: string }
  | { kind: "accept-hold" | "decline-hold" | "end-hold"; holdId: string };

export function readHold(action: unknown) {
  return decodeAction<HoldAction>(
    {
      "ask-hold": ["objectId", "personId"],
      "accept-hold": ["holdId"],
      "decline-hold": ["holdId"],
      "end-hold": ["holdId"],
    },
    action,
    (_, v) => typeof v === "string" && v.length > 0 && v.length <= 512,
  );
}

const identity = ({ principalId, worldMembershipId, personaId }: VisitorIdentity) => ({
  principalId,
  worldMembershipId,
  personaId,
});
const same = (a: VisitorIdentity | undefined, b: VisitorIdentity) =>
  !!a && visitorKey(a) === visitorKey(b);

function applyHold(state: WorldState, { action, hold }: HoldFact) {
  const { objectId, helper, asker } = hold;
  const left = (state.holdsFor ?? []).filter((h) => h.id !== hold.id);
  if (action === "asked" || action === "accepted") left.push(hold);
  const next = withHolds(state, left);
  switch (action) {
    case "accepted": {
      const held = remainingGifts(state, recordHolder(next, objectId, helper));
      return hold.player ? recordDiscovery(held, hold.player, objectId) : held;
    }
    case "returned":
      return recordHolder(next, objectId, personaHolder(asker.personaId));
    case "set-down":
      return fitPart(recordHolder(next, objectId, null), objectId, true);
    default:
      return next;
  }
}
export const replayHold = (state: WorldState, payload: unknown) =>
  replayFact(state, payload, holdFact, applyHold);
function tell(act: VisitorAct, hold: HoldFor, action: HoldFact["action"]) {
  const lit = !visitorDark(act.policy, act.spaceId, act.state, act.senses);
  const held = same(hold.asker, act) ? !hold.agreed || action === "accepted" : hold.agreed;
  const view = namedApart(act.policy, act, hold.objectId, lit, held);
  const name = view ? sentenceName(view.item) : "something";
  const actText =
    action === "asked" || (action === "accepted" && hold.asker.personaId === act.personaId)
      ? commonsResults["ask-hold"](name, hold.agreed)
      : action === "accepted" || action === "declined"
        ? commonsResults[action === "accepted" ? "accept-hold" : "decline-hold"](name)
        : commonsResults["end-hold"](name, action);
  const fact: HoldFact = { kind: "holding-for", action, hold };
  return recordFact(
    act,
    { ok: true, state: applyHold(act.state, fact), fact },
    { receipt: { actText, holdId: hold.id, holding: action } },
  );
}
export const keptDenial = {
  ok: false,
  code: "unavailable",
  reason: "That is being held for someone. End the holding first.",
} as const;
const stale = () =>
  refused({
    code: "unavailable",
    reason: "That request is not open to you. Ask again while together.",
  });
export function holdingFor(act: VisitorAct, action: HoldAction) {
  const { state, current, spaceId, personaId, locked } = act;
  const map = installedMap(act.installed);
  const visitors = visitorsOf(state);
  const presentPersonas = [personaId, ...(locked.holdings?.presentPersonas ?? [])];
  const asking = action.kind === "ask-hold";
  let hold: HoldFor;
  if (asking) {
    const helper = findPerson(act, action.personId);
    const recipient = locked.holdings?.presentRecipient;
    const player =
      helper?.kind === "persona"
        ? visitors
            .using(helper.personaId)
            .find(
              (b) =>
                b.spaceId === spaceId &&
                !b.steppedOut &&
                !b.needs?.diedBy &&
                (!recipient ||
                  (recipient.recipientPrincipalId === b.principalId &&
                    recipient.recipientWorldMembershipId === b.worldMembershipId)),
            )
        : undefined;
    if (!helper || (helper.kind === "persona" && (!player || helper.personaId === personaId)))
      return refused({
        code: "not-present",
        reason: "Choose someone else standing here with you.",
      });
    const found = findOperands(act, decodeOpaqueId(action.objectId, "ObjectId"));
    if (!found.ok) return refused(found);
    if (
      state.holdsFor?.some((h) => h.objectId === found.first) &&
      current.possessions.some(
        (p) =>
          p.objectId === found.first &&
          p.holder.kind === "persona" &&
          p.holder.personaId === personaId,
      )
    )
      return refused(keptDenial);
    hold = {
      id: computePayloadHash(act.eventId),
      objectId: found.first,
      helper,
      spaceId,
      asker: identity(act),
      ...(player && { player: identity(player) }),
      agreed: !player,
    };
  } else {
    const existing = state.holdsFor?.find((h) => h.id === action.holdId);
    if (!existing) return stale();
    hold = existing;
    const mine = same(hold.asker, act);
    const theirs = same(hold.player, act);
    if (action.kind === "end-hold") {
      if (!hold.agreed) return mine ? tell(act, hold, "withdrawn") : stale();
      if (!mine && !theirs) return stale();
      const body = visitors.body(hold.asker);
      const ended = endHoldFor(
        map,
        current,
        hold.objectId,
        hold.helper,
        body?.spaceId
          ? {
              ...hold.asker,
              spaceId: body.spaceId,
              senses: sensesOf(visitors, body),
              roles: [],
              presentPersonas,
            }
          : undefined,
      );
      return ended.outcome === "lost" ? stale() : tell(act, hold, ended.outcome);
    }
    if (!theirs || hold.agreed || spaceId !== hold.spaceId) return stale();
    if (action.kind === "decline-hold") return tell(act, hold, "declined");
  }
  const { asker, objectId, helper } = hold;
  const roles = asking
    ? act.request.authorityDecision.inputs.roles
    : locked.visitorRoles?.[visitorKey(asker)];
  const body = visitors.body(asker);
  if (
    !body ||
    body.spaceId !== spaceId ||
    body.steppedOut ||
    body.needs?.diedBy ||
    (!asking && locked.players && !locked.players.some((p) => same(p, asker))) ||
    (!roles && map.mobility?.bindings.some((b) => b.scopeType === "role"))
  )
    return stale();
  const result = decideHoldFor(
    map,
    current,
    { ...asker, spaceId, roles: roles ?? [], presentPersonas, senses: sensesOf(visitors, body) },
    objectId,
    helper,
  );
  if (!result.ok)
    return asking && helper.kind === "character"
      ? answeredNo(act, action.personId, result)
      : refused(result);
  return asking && hold.player
    ? tell(act, hold, "asked")
    : tell(act, { ...hold, agreed: true }, "accepted");
}

export function holdOffers(scene: VisitorScene) {
  const { act, things, policy, state } = scene;
  const others = othersIn(scene);
  const helpers = others.filter(({ person }) => {
    if (person.kind === "persona") return true;
    const manner = mannerOf(policy, person.objectId);
    return manner?.heeds?.includes("hold") || manner?.declines?.help.includes("hold");
  });
  const lit = !visitorDark(policy, act.spaceId, state, act.senses);
  const listed = (action: HoldAction, says: string) =>
    offer(action, says, VISITOR_COMMONS, { action });
  return [
    ...things.flatMap(({ held, id, name, objectId }) =>
      !held || state.holdsFor?.some((h) => h.objectId === objectId)
        ? []
        : helpers.map((person) =>
            listed(
              { kind: "ask-hold", personId: person.id, objectId: id },
              `ask ${person.name} to hold ${name} for you`,
            ),
          ),
    ),
    ...(state.holdsFor ?? []).flatMap((h) => {
      const mine = same(h.asker, act);
      if (!mine && !same(h.player, act)) return [];
      const who = others.find((p) => p.id === h.asker.personaId)?.name ?? "someone";
      const what = namedApart(policy, act, h.objectId, lit, h.agreed && !mine)?.name ?? "something";
      const holdId = h.id;
      return h.agreed || mine
        ? [
            listed(
              { kind: "end-hold", holdId },
              h.agreed
                ? `end holding ${what} for ${mine ? "you" : who}`
                : `withdraw the request to hold ${what}`,
            ),
          ]
        : [
            listed({ kind: "accept-hold", holdId }, `agree to hold ${what} for ${who}`),
            listed({ kind: "decline-hold", holdId }, `decline to hold ${what} for ${who}`),
          ];
    }),
  ];
}

export function spendsHeld(before: WorldState, after: WorldState) {
  return before.holdsFor?.some(({ agreed, objectId }) => {
    if (!agreed) return false;
    const was = findEntity(before.entities, objectId);
    if (!was) return false;
    const now = findEntity(after.entities, objectId);
    return (
      !now ||
      (!was.useCondition?.consumed && now.useCondition?.consumed) ||
      (was.resource?.quantity ?? 0) > (now.resource?.quantity ?? 0)
    );
  });
}
