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
import { decideVisitorAction, visitorTargetDenial, wayHelperDenial } from "@clockgrove/kernel";
import { answeredNo, refused, type VisitorAct } from "./act.js";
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
function record(act: VisitorAct, fact: WayFact) {
  return recordFact(act, { ok: true, state: applyWayFact(act.state, fact), fact });
}

function involved({ state, personaId, spaceId }: VisitorAct) {
  return state.waySupport?.filter(
    (one) =>
      one.spaceId === spaceId &&
      (one.by === personaId || sameHolder(one.helper, personaHolder(personaId))),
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
  const { exit, personId } = action;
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
        one.exit === exit,
    );
  if (replying && !pending) return refused(staleReply(act, other));
  if (pending && action.kind === "decline")
    return record(act, { action: "way-answer", support: pending });
  const move = decideVisitorAction(policy, spaceId, { kind: "move", exit }, act);
  if (!move.ok) return refused(move);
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
  if (pending) support = { ...pending, agreed: true };
  else {
    support = {
      by: personaId,
      helper: other,
      spaceId,
      exit,
      help,
      agreed: other.kind === "character",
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
  {
    const denied = wayHelperDenial(handsMap(act.installed), act.current, support);
    if (denied) {
      const reason = pending
        ? denied
        : suggestHelper(
            act,
            other,
            denied,
            (helper) =>
              !wayHelperDenial(handsMap(act.installed), act.current, { ...support, helper }),
          );
      return other.kind === "character" ? answeredNo(act, personId, reason) : refused(reason);
    }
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
  const replies = mine.flatMap(({ by, agreed, exit, help }) => {
    const person = others.find((other) => other.id === by);
    if (agreed || !person) return [];
    return (["accept", "decline"] as const).map((kind) => {
      const action = { kind, personId: by, help, exit };
      return offer(
        action,
        `${kind} ${person.name}'s request for ${help} at ${exit}`,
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
          offer({ kind: "let-go" }, `let go at ${held.exit}`, VISITOR_COMMONS, {
            action: { kind: "let-go" },
          }),
        ]
      : []),
  ];
}
