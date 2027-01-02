import { ContractDecodeError, decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { invitation, openLifts, sameHolder } from "@clockgrove/domain";
import {
  actingHolder,
  decideLetGo,
  decideLiftAccept,
  decideLiftAsk,
  decideLiftDecline,
  feltByBearer,
  feltOnLift,
  type Lifter,
  mannerOf,
  PENDING_LIFT,
  pendingLift,
  peopleToLift,
  visitorRoomSight,
} from "@clockgrove/kernel";
import { answeredNo, refused, type VisitorAct } from "../act.js";
import { advanceLift } from "../advance-lift.js";
import { recordTold } from "../bearing.js";
import { commonsResults, knownThing } from "../commons-results.js";
import { withoutConfirmation } from "../confirming.js";
import { VISITOR_COMMONS } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands, findPerson, othersIn } from "../finding.js";
import { staleReply, suggestHelper } from "../help-requests.js";
import {
  askHold,
  releasedText,
  releaseHolds,
  replayHold as replayResidentHold,
  holdOffers as residentHoldOffers,
} from "../hold-for.js";
import { type HoldAction, holdingFor, holdOffers, readHold, replayHold } from "../holding-for.js";
import { guardedPickup, installedMap } from "../mobility.js";
import { already, movable, namedApart, offer, offersFrom } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import {
  helpAtWay,
  readWayAction,
  releaseWay,
  replayWay,
  type WayAction,
  wayOffers,
} from "../way-help.js";

type LiftingAction =
  | { readonly kind: "lift" | "hold-for"; readonly objectId: ObjectId; readonly personId: string }
  | {
      readonly kind: "accept" | "decline";
      readonly personId: string;
      readonly help: "lift";
      readonly objectId: ObjectId;
    }
  | { readonly kind: "let-go" };

declare module "../family.js" {
  interface VisitorFamilies {
    lifting: { readonly lifting: LiftingAction | WayAction | HoldAction };
  }
}

const ANSWER = ["personId", "help", "objectId"] as const;
const FIELDS = {
  "hold-for": ["objectId", "personId"],
  lift: ["objectId", "personId"],
  accept: ANSWER,
  decline: ANSWER,
  "let-go": [],
} as const;

const lifterOf = (act: VisitorAct): Lifter => ({
  person: actingHolder(act),
  spaceId: act.spaceId,
  roles: act.request.authorityDecision.inputs.roles,
  senses: act.senses,
});

export const liftingFamily: VisitorFamily<"lifting"> = {
  id: "lifting",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayHold(state, payload) ?? replayResidentHold(state, payload) ?? replayWay(state, payload),
  },
  perceived: true,
  checksGuards: true,
  decode({ payload, installed }) {
    const { action } = payload;
    if (!holdsOnly(withoutConfirmation(payload), "action") || !isRecord(action)) return undefined;
    const way = readWayAction(action);
    if (way) return joined({ lifting: way });
    if (!installed.spaceDefinitions && action.kind !== "let-go") return undefined;
    const hold = readHold(action);
    if (hold) return joined({ lifting: hold });
    if (typeof action.kind !== "string" || !Object.hasOwn(FIELDS, action.kind)) return undefined;
    const lifting = decodeAction<LiftingAction>(FIELDS, action, (field, value) =>
      field === "help"
        ? value === "lift"
        : typeof value === "string" && value.length > 0 && value.length <= 512,
    );
    if (!lifting) throw new ContractDecodeError("command.payload.action", "expected a lift");
    return joined({
      lifting:
        "objectId" in lifting
          ? { ...lifting, objectId: decodeOpaqueId(lifting.objectId, "ObjectId") }
          : lifting,
    });
  },
  offers: offersFrom((scene) => {
    const { act, policy, state, things } = scene;
    const ways = wayOffers(scene);
    if (!policy.mobility || !act.installed.spaceDefinitions) return ways;
    const map = { ...installedMap(act.installed), spaces: policy.spaces };
    const lifter = lifterOf(act);
    const others = othersIn(scene);
    const lifts = openLifts(state);
    const mine = lifts.find(({ bearers }) => bearers.some((one) => sameHolder(one, lifter.person)));
    const holds = holdOffers(scene);
    const residents = residentHoldOffers(scene);
    const heldForMe = state.entities.some((e) => e.heldFor === act.personaId);
    const canLetGo = ways.some((one) => one.act.kind === "let-go");
    return [
      ...ways,
      ...holds,
      ...residents,
      ...(scene.words &&
      residents.length &&
      !heldForMe &&
      !mine &&
      !canLetGo &&
      !holds.some(({ act }) => act.kind === "end-hold")
        ? [
            already(
              { kind: "let-go" },
              "take back what residents are holding for you",
              VISITOR_COMMONS,
              "Nobody is holding that for you.",
            ),
          ]
        : []),
      ...things.flatMap(({ id, name, objectId, held, entity }) =>
        held || !movable(policy, entity) || peopleToLift(map, objectId) < 2
          ? []
          : others.flatMap(({ id: personId, name: who, person }) => {
              const manner =
                person.kind === "character" ? mannerOf(map, person.objectId) : undefined;
              const authored = manner?.declines?.help.includes("lift");
              if (person.kind === "character" && !authored && !manner?.heeds?.includes("lift"))
                return [];
              const judged = decideLiftAsk(map, act.current, lifter, objectId, person, undefined);
              if (!judged.ok && !(authored && judged.code === "declined")) return [];
              const action = { kind: "lift", objectId: id, personId } as const;
              const says = `ask ${who} to lift ${name} with you`;
              return [offer(action, says, VISITOR_COMMONS, { action })];
            }),
      ),
      ...lifts
        .filter(({ asked }) => asked.some((one) => sameHolder(one, lifter.person)))
        .flatMap((lift) => {
          const { objectId, bearers } = lift;
          const thing = namedApart(
            policy,
            act,
            objectId,
            visitorRoomSight(map, act.spaceId, state, act.senses).visible,
          );
          const by = others.find(({ person }) =>
            sameHolder(invitation(lift, lifter.person)?.by ?? bearers[0]!, person),
          );
          const asker = invitation(lift, lifter.person)?.by;
          const id =
            by?.id ??
            (asker?.kind === "persona" ? asker.personaId : pendingLift(lift, lifter.person));
          if (!id) return [];
          return (["accept", "decline"] as const).map((kind) => {
            const action = {
              kind,
              personId: id,
              help: "lift",
              objectId: thing?.id ?? pendingLift(lift, lifter.person),
            } as const;
            const says = `${kind === "accept" ? "agree" : "say no"} to lifting ${thing?.name ?? "something"} with ${thing && by ? by.name : "someone"}`;
            return offer(action, says, VISITOR_COMMONS, { action });
          });
        }),
      ...((mine || heldForMe) && !canLetGo
        ? [
            offer(
              { kind: "let-go" },
              !mine
                ? "take back what residents are holding for you"
                : ways.length
                  ? "let go of all your requests and commitments"
                  : mine.up
                    ? "let go of what you carry with others"
                    : "say you will not lift it after all",
              VISITOR_COMMONS,
              { action: { kind: "let-go" } },
            ),
          ]
        : []),
    ];
  }),
  reads({ payload }, { world }) {
    if (world.structure) return;
    const named = [...textsIn(payload)];
    return { named, personas: named, localVisitors: true };
  },
  run(act, { lifting }) {
    const { state, current } = act;
    const lifter = lifterOf(act);
    if (lifting.kind === "let-go") {
      const free = decideLetGo(state, lifter);
      const released = releaseHolds(act, free.ok ? free.events : undefined);
      if (released) return released;
      if (!free.ok) return releaseWay(act) ?? refused(free);
      return recordTold(act, free.events, {
        receipt: { actText: releasedText(act, [], free.events) },
      });
    }
    if ("holdId" in lifting || lifting.kind === "ask-hold") return holdingFor(act, lifting);
    if ("exit" in lifting) return helpAtWay(act, lifting);

    if (lifting.kind === "hold-for") return askHold(act, lifting.objectId, lifting.personId);
    const reply = lifting.kind !== "lift";
    // A hidden resident can be addressed only by the invitation to this helper.
    const guided =
      reply && /^pending-lift-\d+$/u.test(lifting.personId)
        ? openLifts(state).find((lift) => pendingLift(lift, lifter.person) === lifting.personId)
        : undefined;
    const inviter = guided && invitation(guided, lifter.person)?.by;
    const other = inviter?.kind === "character" ? inviter : findPerson(act, lifting.personId);
    if (!other) return refused({ code: "not-present", reason: "That person is not here." });
    const request = reply
      ? openLifts(state).find((lift) => {
          const ask = invitation(lift, lifter.person);
          return ask && sameHolder(ask.by, other);
        })
      : undefined;
    if (reply && !request) return refused(staleReply(act, other));
    if (reply && lifting.objectId === PENDING_LIFT) return refused(staleReply(act, other));
    const anonymous = reply && /^pending-lift-\d+$/u.test(lifting.objectId);
    const pending = anonymous ? request : undefined;
    if (pending && lifting.objectId !== pendingLift(pending, lifter.person))
      return refused(staleReply(act, other));
    const found = pending
      ? { ok: true as const, first: pending.objectId }
      : findOperands(act, lifting.objectId);
    if (!found.ok) return refused(request ? staleReply(act, other) : found);
    if (request && found.first !== request.objectId) return refused(staleReply(act, other));
    const map = installedMap(act.installed);
    const rolesOf = act.locked.visitorRoles ?? {};
    const decided =
      lifting.kind === "lift"
        ? decideLiftAsk(map, current, lifter, found.first, other, rolesOf)
        : lifting.kind === "accept"
          ? decideLiftAccept(
              map,
              current,
              lifter,
              found.first,
              other,
              rolesOf,
              pending ? PENDING_LIFT : undefined,
            )
          : decideLiftDecline(state, lifter.person, found.first, other);
    const felt = () =>
      anonymous
        ? feltByBearer(map, state, found.first, lifting.objectId)
        : feltOnLift(map, current, act, found.first, "together");
    if (!decided.ok) {
      if (
        lifting.kind !== "decline" &&
        (decided.code === "too-much" || decided.code === "anchored")
      ) {
        const reading = felt();
        if (reading) {
          const reason = anonymous ? "You cannot help lift that now." : decided.reason;
          return refused({ code: decided.code, reason: `${reason} ${reading.text}` });
        }
      }
      if (anonymous)
        return refused({ code: decided.code, reason: "You cannot help lift that now." });
      if (lifting.kind === "lift" && decided.code === "cannot-help")
        return refused(
          suggestHelper(
            act,
            other,
            decided,
            (person) => decideLiftAsk(map, current, lifter, found.first, person, rolesOf).ok,
          ),
        );
      return lifting.kind === "lift" && other.kind === "character"
        ? answeredNo(act, lifting.personId, decided)
        : refused(decided);
    }
    if (lifting.kind !== "decline") {
      const denial = guardedPickup(act, found.first);
      if (denial) return denial;
    }
    const [asked] = decided.events;
    if (
      lifting.kind === "lift" &&
      asked?.type === "lift.asked" &&
      asked.payload.person.kind === "persona"
    ) {
      const joint = advanceLift(act, asked);
      if (joint) return joint;
    }
    const examined = decided.events.some((event) => event.type === "lift.raised") && felt();
    const name = anonymous ? "the load" : knownThing(act, found.first);
    const answered = decided.events.find((event) => event.type === "lift.answered");
    const raised = decided.events.some((event) => event.type === "lift.raised");
    const actText =
      asked?.type === "lift.asked" || raised
        ? commonsResults.lift(name, raised)
        : commonsResults[answered?.payload.agreed ? "accept" : "decline"](`lift ${name}`);
    return recordTold(act, decided.events, { receipt: { actText, ...(examined && { examined }) } });
  },
};
