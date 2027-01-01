import { decodeOpaqueId } from "@clockgrove/contracts";
import { type PersonEventData, personOf, visitorKey } from "@clockgrove/domain";
import {
  decideLiftAccept,
  feltOnLift,
  firstRousing,
  resolveVisitorTarget,
  sensesOf,
  visitorsOf,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../journal-verification.js";
import type { VisitorAct } from "./act.js";
import { settleRaised } from "./bearing.js";
import { visitorOf } from "./bodies.js";
import { causedEvents, followed } from "./causing.js";
import { commonsResults, knownThing } from "./commons-results.js";
import { confirmFalls } from "./confirming.js";
import { VISITOR_TRANSITION, VISITOR_USE } from "./events.js";
import { installedMap } from "./mobility.js";

/** Judge the reply on the state just after the ask. Commit both together so the clock,
 * observers and shared load see the same joint act as an immediate lift. */
export function advanceLift(
  act: VisitorAct,
  ask: Extract<PersonEventData, { type: "lift.asked" }>,
) {
  const { person, people, objectId, by } = ask.payload;
  const { state, locked, spaceId, policy } = act;
  if (people !== 2 || person.kind !== "persona" || !locked.visitorRoles) return;
  const binding = computePayloadHash([visitorKey(act), objectId]);
  const helper = state.visitors?.find(
    (body) =>
      body.spaceId === spaceId &&
      body.personaId === person.personaId &&
      body.standing &&
      "instruction" in body.standing &&
      body.standing.instruction.kind === "lift" &&
      body.standing.instruction.personaId === act.personaId &&
      body.standing.leader === binding,
  );
  if (!helper?.standing || !("instruction" in helper.standing)) return;
  const { cause, instruction } = helper.standing;
  const roles = locked.visitorRoles[visitorKey(helper)];
  if (!roles || instruction.kind !== "lift") return;
  const asked = causedEvents(act, state, [ask]);
  if (policy.rousing && firstRousing(policy.rousing, asked)) return;
  const afterAsk = followed(state, asked);
  const senses = sensesOf(visitorsOf(afterAsk), helper);
  const current = { ...act.current, state: afterAsk };
  const helperPolicy = policy.gameActor ? { ...policy, gameActor: personOf(helper) } : policy;
  const found = resolveVisitorTarget(
    helperPolicy,
    current,
    { spaceId, senses, personaId: helper.personaId },
    instruction.objectId,
  );
  if (!found.ok || found.objectId !== objectId) return;
  const answer = decideLiftAccept(
    installedMap({ ...act.installed, policy: helperPolicy }),
    current,
    { person, roles, spaceId, senses },
    objectId,
    by,
    {
      // The first asker has just passed admission and is not among prior bearers locked for review.
      [visitorKey(act)]: act.request.authorityDecision.inputs.roles,
    },
  );
  if (!answer.ok) return;
  const { principalId, worldMembershipId, personaId } = helper;
  const attribution = {
    principalId,
    worldMembershipId,
    personaId,
    effectiveActorId: personaId,
    immediateCauseId: cause,
    causalRootActionId: act.attribution.causalRootActionId,
    authorityDecisionId: act.attribution.authorityDecisionId,
  };
  const reply = causedEvents({ ...act, attribution }, afterAsk, answer.events);
  const lifecycle = [...asked, ...reply];
  const after = followed(afterAsk, reply);
  const result = settleRaised(
    {
      ...act,
      principalId,
      worldMembershipId,
      personaId,
      attribution,
      current,
      state: afterAsk,
      policy: helperPolicy,
      senses,
      standingRoles: roles,
      installed: { ...act.installed, policy: helperPolicy },
    },
    lifecycle,
    after,
  );
  if (!result.ok) return;
  const warning = confirmFalls(act, result.record.notices);
  if (warning) return warning;
  const examined = feltOnLift(policy, act.current, act, objectId, "together");
  const append = act.append(VISITOR_TRANSITION, null, {
    ...result.record,
    receipt: {
      actText: commonsResults.lift(
        knownThing(act, objectId),
        answer.events.some((event) => event.type === "lift.raised"),
      ),
      ...(examined && { examined }),
    },
  });
  if (append.outcome !== "committed") return append;
  // The helper's reply is what bears their name, and what falls because the thing went up. The asker's
  // own act may hold more than the ask: its return to play, an offer it ends, or whoever goes after them.
  const replied = append.events.filter(
    (event) => visitorKey(visitorOf(event.attribution)) === visitorKey(helper),
  );
  const answers = new Set<string>(replied.map((event) => event.eventId));
  const fell = append.events.filter(
    ({ type, causationId }) => type === VISITOR_USE && causationId && answers.has(causationId),
  );
  const events = append.events.map((event) =>
    replied.includes(event)
      ? { ...event, principalId, causationId: decodeOpaqueId(cause, "CausationId") }
      : fell.includes(event)
        ? { ...event, principalId, attribution }
        : event,
  );
  const hidden = new Set(append.privateResponses);
  const extra = [...replied, ...fell].filter((event) => !hidden.has(event.eventId));
  const answered = append.stableResult as { readonly eventCount: number };
  return act.perceiveEvents({
    ...append,
    events,
    stableResult: { ...answered, eventCount: answered.eventCount - extra.length },
    privateResponses: [...hidden, ...extra.map((event) => event.eventId)],
  });
}
