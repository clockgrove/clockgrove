import {
  applyWayFact,
  borneBy,
  parseWayFact,
  personaHolder,
  sameHolder,
  standsIn,
  type WayFact,
  type WaySupport,
  type WorldState,
} from "@clockgrove/domain";
import {
  decideVisitorAction,
  knownWays,
  visitorRoomSight,
  visitorTargetDenial,
  wayHelperDenial,
} from "@clockgrove/kernel";
import { answeredNo, refused, type VisitorAct } from "./act.js";
import { commonsResults } from "./commons-results.js";
import { VISITOR_COMMONS } from "./events.js";
import { recordFact, replayFact } from "./facts.js";
import { findPerson, othersIn } from "./finding.js";
import { staleReply, suggestHelper } from "./help-requests.js";
import { handsMap } from "./mobility.js";
import { offer, type VisitorScene } from "./offers.js";
import { decodeAction } from "./reading.js";

type Help = WaySupport["help"];
export type WayAction = { readonly personId: string; readonly exit: string } & (
  | { readonly kind: Help }
  | { readonly kind: "accept" | "decline"; readonly help: Help }
);
const kinds = ["leg-up", "steady", "hold-open"] as const;
const ask = ["personId", "exit"];
const answer = [...ask, "help"];
export function readWayAction(action: unknown) {
  return decodeAction<WayAction>(
    { "leg-up": ask, steady: ask, "hold-open": ask, accept: answer, decline: answer },
    action,
    (key, value) =>
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= 512 &&
      (key !== "help" || kinds.some((kind) => kind === value)),
  );
}

export const replayWay = (state: WorldState, payload: unknown) =>
  replayFact(state, payload, parseWayFact, applyWayFact);
function wayName(act: VisitorAct, support: WaySupport) {
  if (support.by === act.personaId) return support.exit;
  const { policy, state, spaceId, senses } = act;
  const room = policy.spaces.find((one) => one.id === spaceId);
  const { visible } = visitorRoomSight(policy, spaceId, state, senses);
  return room &&
    support.spaceId === spaceId &&
    knownWays(policy, room, act, visible).some((one) => one.name === support.exit)
    ? support.exit
    : "a way";
}

export function releasedWays(act: VisitorAct) {
  return (involved(act) ?? []).flatMap((one) => {
    if (one.by === act.personaId) return [`You withdrew your request for help at ${one.exit}.`];
    return one.agreed ? [commonsResults["let-go"](`your support at ${wayName(act, one)}`)] : [];
  });
}

function record(act: VisitorAct, fact: WayFact) {
  const actText =
    fact.action === "way-release"
      ? releasedWays(act).join(" ")
      : fact.action === "way-answer"
        ? commonsResults[fact.support.agreed ? "accept" : "decline"](
            `at ${wayName(act, fact.support)}`,
          )
        : commonsResults[fact.support.help](fact.support.exit);
  return recordFact(
    act,
    { ok: true, state: applyWayFact(act.state, fact), fact },
    { receipt: { actText } },
  );
}

function involved({ state, personaId, spaceId }: VisitorAct) {
  return state.waySupport?.filter(
    (one) =>
      one.by === personaId ||
      ((one.agreed || one.spaceId === spaceId) && sameHolder(one.helper, personaHolder(personaId))),
  );
}
export function releaseWay(act: VisitorAct) {
  const mine = involved(act)?.find((one) => one.agreed || one.by === act.personaId);
  return mine && record(act, { action: "way-release", by: act.personaId, spaceId: act.spaceId });
}
const needs = (way: { high?: true; steady?: true } | undefined, kind: Help) =>
  kind === "leg-up" ? way?.high : way?.steady;
export function helpAtWay(act: VisitorAct, action: WayAction) {
  const { policy, spaceId, personaId, state } = act;
  const { personId } = action;
  const self = personaHolder(personaId);
  const other = findPerson(act, personId);
  if (!other || sameHolder(self, other) || !standsIn(state, other, spaceId))
    return refused({ code: "not-present", reason: "Choose another person here." });
  const replying = "help" in action;
  const help = replying ? action.help : action.kind;
  const pending =
    replying &&
    involved(act)?.find(
      (one) =>
        !one.agreed &&
        one.by === personId &&
        sameHolder(one.helper, self) &&
        one.help === help &&
        (one.exit === action.exit || one.reply === action.exit),
    );
  if (replying && !pending) return refused(staleReply(act, other));
  if (pending && action.kind === "decline")
    return record(act, { action: "way-answer", support: pending });
  const exit = pending ? pending.exit : action.exit;
  const guided = pending && pending.reply === action.exit;
  const move = decideVisitorAction(
    policy,
    spaceId,
    { kind: "move", exit },
    act,
    guided ? action.exit : undefined,
  );
  if (!move.ok)
    return refused(guided ? { code: move.code, reason: "You cannot help at that way now." } : move);
  const way = policy.spaces
    .find((room) => room.id === spaceId)
    ?.exits.find((e) => e.name === exit)?.way;
  if (!needs(way, help))
    return refused({ code: "no-exit", reason: "That way does not need that help." });
  if (other.kind === "character") {
    const denied = visitorTargetDenial(policy, state, spaceId, other.objectId, act);
    if (denied) return refused(denied);
  }
  const ready = state.waySupport?.filter(
    (one) => one.spaceId === spaceId && one.exit === exit && one.help === help && one.agreed,
  );
  let support: WaySupport;
  if (pending) {
    const { reply: _, ...accepted } = pending;
    support = { ...accepted, agreed: true };
  } else {
    support = {
      by: personaId,
      helper: other,
      spaceId,
      exit,
      help,
      agreed: other.kind === "character",
      ...(other.kind === "persona" && { reply: "pending-way-" + state.revision }),
    };
    if (ready?.some((one) => one.by === personaId && !one.forCharacterId)) {
      const bearer =
        help === "leg-up" &&
        borneBy(state, self, spaceId)?.bearers.find(
          (person) =>
            person.kind === "character" &&
            !ready.some((one) => one.forCharacterId === person.objectId),
        );
      if (!bearer || bearer.kind !== "character")
        return refused({ code: "already-asked", reason: "You have that help already." });
      support = { ...support, forCharacterId: bearer.objectId };
    }
  }
  const map = handsMap(act.installed);
  const denied = wayHelperDenial(map, act.current, support);
  if (denied) {
    const reason = pending
      ? denied
      : suggestHelper(
          act,
          other,
          denied,
          (helper) => !wayHelperDenial(map, act.current, { ...support, helper }),
        );
    return other.kind === "character" ? answeredNo(act, personId, reason) : refused(reason);
  }
  return record(act, { action: pending ? "way-answer" : "way-ask", support });
}

export function wayOffers(scene: VisitorScene) {
  const { act, exits, spaceId, policy } = scene;
  const ways = policy.spaces.find((room) => room.id === spaceId)?.exits;
  if (!ways?.some(({ way }) => way?.steady || way?.high) && !act.state.waySupport) return [];
  const others = othersIn(scene);
  const ask = exits.flatMap(({ name: exit }) =>
    kinds
      .filter((kind) => needs(ways?.find((e) => e.name === exit)?.way, kind))
      .flatMap((kind) =>
        others.map(({ id: personId, name }) => {
          const action = { kind, personId, exit };
          const says =
            kind === "leg-up"
              ? "give you a leg up"
              : kind === "steady"
                ? "steady the way"
                : "hold the way open";
          return offer(action, `ask ${name} to ${says} at ${exit}`, VISITOR_COMMONS, { action });
        }),
      ),
  );
  const mine = involved(act) ?? [];
  const replies = mine.flatMap(({ by, agreed, exit: name, help, reply }) => {
    const person = others.find((other) => other.id === by);
    if (agreed || by === act.personaId) return [];
    const known = exits.some((one) => one.name === name);
    const exit = known ? name : reply;
    if (!exit) return [];
    return (["accept", "decline"] as const).map((kind) => {
      const action = { kind, personId: by, help, exit };
      return offer(
        action,
        `${kind} ${person?.name ?? "someone"}'s request for ${help} at ${known ? name : "a way"}`,
        VISITOR_COMMONS,
        { action },
      );
    });
  });
  const held = mine.find((one) => one.agreed || one.by === act.personaId);
  return [
    ...ask,
    ...replies,
    ...(held
      ? [
          offer(
            { kind: "let-go" },
            "let go of all your requests and commitments",
            VISITOR_COMMONS,
            {
              action: { kind: "let-go" },
            },
          ),
        ]
      : []),
  ];
}
