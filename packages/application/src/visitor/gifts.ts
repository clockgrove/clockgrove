import { sentenceName } from "@clockgrove/contracts";
import {
  createWorldState,
  findEntity,
  type GiftFact,
  isCharacter,
  type VisitorIdentity,
  visitorKey,
  type WorldState,
} from "@clockgrove/domain";
import {
  actingHolder,
  type MobilityAction,
  sensesOf,
  visitorDark,
  visitorItem,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../journal-verification.js";
import { type Held, refused, type VisitorAct } from "./act.js";
import { characterHands } from "./bodies.js";
import { VISITOR_MOBILITY } from "./events.js";
import { recordFact } from "./facts.js";
import { exchange } from "./handling.js";
import { movePossessions, moveThing, publicVisitorInventory, refusedMovement } from "./mobility.js";
import { offer, type VisitorScene } from "./offers.js";

type Gift = NonNullable<WorldState["gifts"]>[number];
type Give = Extract<MobilityAction, { kind: "give" }>;
export type Reply = { kind: "accept-gift" | "decline-gift" | "withdraw-gift"; giftId: string };

const identity = ({ principalId, worldMembershipId, personaId }: VisitorIdentity) => ({
  principalId,
  worldMembershipId,
  personaId,
});
const same = (a: VisitorIdentity, b: VisitorIdentity) => visitorKey(a) === visitorKey(b);
function keeping(state: WorldState, gifts: readonly Gift[]) {
  if (gifts.length) return createWorldState({ ...state, gifts });
  const { gifts: _, ...rest } = state;
  return createWorldState(rest);
}
export function applyGift(state: WorldState, { action, gift }: GiftFact) {
  const others = (state.gifts ?? []).filter(
    (g) => !same(g.from, gift.from) || !same(g.to, gift.to),
  );
  return keeping(state, action === "offer" ? [...others, gift] : others);
}

export function propose(act: VisitorAct, held: Held, give: Give) {
  const { recipient, objectId } = give;
  if (recipient.kind !== "persona") throw new TypeError("visitor gift expected");
  const target = held.holdings.presentRecipient;
  const to = target
    ? {
        principalId: target.recipientPrincipalId,
        worldMembershipId: target.recipientWorldMembershipId,
        personaId: target.recipientPersonaId,
      }
    : visitorsOf(act.state)
        .using(recipient.personaId)
        .find((b) => b.spaceId === act.spaceId);
  if (
    !to ||
    to.personaId !== recipient.personaId ||
    !held.holdings.presentPersonas.includes(to.personaId) ||
    to.personaId === act.personaId
  )
    return refused({ code: "absent", reason: "Choose another visitor in this room." });
  const check = movePossessions(act, held, give);
  // A recipient may free their hands before saying yes.
  if (!check.ok && check.code !== "too-much") return refusedMovement(check);
  return {
    evidence: check.evidence,
    gift: {
      from: identity(act),
      to: identity(to),
      id: computePayloadHash(act.eventId),
      objectId,
      spaceId: act.spaceId,
    },
  };
}

function tell(
  act: VisitorAct,
  gift: Gift,
  action: GiftFact["action"],
  mobility?: ReturnType<typeof movePossessions>["evidence"],
) {
  const fact: GiftFact = { kind: "gift", action, gift };
  const item = visitorItemById(act.policy, gift.objectId);
  const lit = !visitorDark(act.policy, act.spaceId, act.state, act.senses);
  const view = item && visitorItem(act.policy, act, item, lit);
  const name = view ? sentenceName(view) : "something";
  const other =
    (lit && visitorsOf(act.state).body(action === "decline" ? gift.from : gift.to)?.playerName) ||
    "another visitor";
  const actText = {
    offer: `You offer ${name} to ${other}.`,
    decline: `You decline ${name} from ${other}.`,
    withdraw: `You withdraw your offer of ${name} to ${other}.`,
  }[action];
  const answer = recordFact(
    act,
    { ok: true, state: applyGift(act.state, fact), fact },
    {
      ...(action === "offer" && { acts: exchange(act, gift.objectId, gift.to) }),
      receipt: {
        giftId: gift.id,
        actText,
        inventory: publicVisitorInventory(act.policy, act.current, act.spaceId, act),
      },
    },
  );
  return mobility ? { ...answer, mobility } : answer;
}
export function offerGift(act: VisitorAct, held: Held, give: Give) {
  const proposal = propose(act, held, give);
  return "outcome" in proposal ? proposal : tell(act, proposal.gift, "offer", proposal.evidence);
}

/** There can be one open offer from this visitor to each recipient. */
export function outgoingGifts({ state, act, spaceId }: VisitorScene) {
  return new Map(
    (state.gifts ?? []).flatMap((gift) =>
      gift.spaceId === spaceId && same(gift.from, act)
        ? [[String(gift.to.personaId), gift.objectId] as const]
        : [],
    ),
  );
}

export function replies({ state, act, people, policy, spaceId }: VisitorScene) {
  return (state.gifts ?? []).flatMap(({ from, to, objectId, id, spaceId: here }) => {
    const incoming = same(to, act);
    if (here !== spaceId || (!incoming && !same(from, act))) return [];
    const other = incoming ? from : to;
    const name = people.find((p) => p.id === other.personaId)?.name ?? "someone";
    const item = visitorItemById(policy, objectId);
    const what =
      item && visitorItem(policy, act, item, !visitorDark(policy, spaceId, state, act.senses));
    const reply = (kind: Reply["kind"], verb: string) =>
      offer(
        { kind, personId: other.personaId },
        `${verb} ${what?.name ?? "something"} ${incoming ? "from" : "to"} ${name}`,
        VISITOR_MOBILITY,
        { action: { kind, giftId: id } },
      );
    return incoming
      ? [reply("accept-gift", "accept"), reply("decline-gift", "decline")]
      : [reply("withdraw-gift", "withdraw the offer of")];
  });
}
export function answerGift(act: VisitorAct, held: Held, reply: Reply) {
  const gift = act.state.gifts?.find((g) => g.id === reply.giftId);
  const ended = () => refused({ code: "gift-refused", reason: "That offer is no longer open." });
  const withdraw = reply.kind === "withdraw-gift";
  if (!gift || gift.spaceId !== act.spaceId || !same(withdraw ? gift.from : gift.to, act))
    return ended();
  if (reply.kind !== "accept-gift") return tell(act, gift, withdraw ? "withdraw" : "decline");
  const { from, to, objectId } = gift;
  const visitors = visitorsOf(act.state);
  const holder = actingHolder(from);
  let current = act.current;
  let roles = act.locked.visitorRoles?.[visitorKey(from)];
  if (holder.kind === "character") {
    const actor = findEntity(act.state.entities, holder.objectId);
    if (!isCharacter(actor) || actor.spaceId !== act.spaceId) return ended();
    roles = [];
    current = characterHands(act.state, held.holdings.possessions, holder.objectId);
  } else {
    const body = visitors.body(from);
    if (act.locked.players && !act.locked.players.some((p) => same(p, from))) return ended();
    if (!roles && act.policy.mobility?.bindings.some((b) => b.scopeType === "role")) return ended();
    if (
      !body ||
      body.spaceId !== act.spaceId ||
      body.steppedOut ||
      body.needs?.diedBy ||
      (act.locked.visitorRoles && !roles)
    )
      return ended();
  }
  const giver = {
    ...act,
    ...from,
    current,
    standingRoles: roles ?? [],
    senses: sensesOf(visitors, from),
  };
  const holdings = {
    ...held.holdings,
    possessions: current.possessions,
    presentPersonas: [to.personaId],
    presentRecipient: {
      recipientPersonaId: to.personaId,
      recipientPrincipalId: to.principalId,
      recipientWorldMembershipId: to.worldMembershipId,
    },
  };
  return moveThing(
    giver,
    { ...held, holdings },
    { kind: "give", objectId, recipient: { kind: "persona", personaId: to.personaId } },
    undefined,
    { recipient: act, giftId: gift.id },
  );
}
