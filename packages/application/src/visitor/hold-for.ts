import type { ObjectId } from "@clockgrove/contracts";
import {
  applyWayFact,
  createWorldState,
  type PersonEventData,
  parseHoldFact,
  type ResidentHoldFact,
  type WorldState,
} from "@clockgrove/domain";
import { applyHoldFact, decideHoldFor, endHoldFor, mannerOf } from "@clockgrove/kernel";
import { answeredNo, refused, type VisitorAct } from "./act.js";
import { recordTold } from "./bearing.js";
import { causedEvents, followed } from "./causing.js";
import { commonsResults, knownThing } from "./commons-results.js";
import { VISITOR_COMMONS } from "./events.js";
import { recordFact, replayFact } from "./facts.js";
import { findOperands, findPerson, othersIn } from "./finding.js";
import { handsMap } from "./mobility.js";
import { offer, type VisitorScene } from "./offers.js";
import { releasedWays } from "./way-help.js";

export const replayHold = (state: WorldState, payload: unknown) =>
  replayFact(state, payload, parseHoldFact, applyHoldFact);

export function releasedText(
  act: VisitorAct,
  roots: readonly { objectId: string; returned: boolean }[],
  lift: readonly PersonEventData[] = [],
) {
  const sentences = roots.map(({ objectId, returned }) => {
    const name = knownThing(act, objectId, !returned);
    return returned ? `You got ${name} back.` : `${name} was set down.`;
  });
  for (const event of lift) {
    if (event.type === "lift.set-down")
      sentences.push(`You set down ${knownThing(act, event.payload.objectId)} together.`);
    if (event.type === "lift.answered" && !event.payload.agreed)
      sentences.push(`You withdrew from lifting ${knownThing(act, event.payload.objectId)}.`);
  }
  return [...sentences, ...releasedWays(act)].join(" ");
}
function record(act: VisitorAct, fact: ResidentHoldFact) {
  const actText =
    fact.action === "hold-for"
      ? commonsResults["hold-for"](knownThing(act, fact.objectId))
      : releasedText(act, fact.roots);
  return recordFact(
    act,
    { ok: true, state: applyHoldFact(act.state, fact), fact },
    { receipt: { actText } },
  );
}

function asker(act: VisitorAct) {
  return {
    personaId: act.personaId,
    spaceId: act.spaceId,
    senses: act.senses,
    roles: act.standingRoles ?? act.request.authorityDecision.inputs.roles,
    presentPersonas: act.locked.holdings?.presentPersonas ?? [],
  };
}

export function askHold(act: VisitorAct, objectId: ObjectId, personId: string) {
  const helper = findPerson(act, personId);
  if (helper?.kind !== "character")
    return refused({ code: "not-present", reason: "Choose a resident here." });
  const found = findOperands(act, objectId);
  if (!found.ok) return refused(found);
  const decision = decideHoldFor(
    handsMap(act.installed),
    act.current,
    asker(act),
    found.first,
    helper,
  );
  if (!decision.ok) return answeredNo(act, personId, decision);
  return record(act, {
    action: "hold-for",
    by: act.personaId,
    helper: helper.objectId,
    objectId: found.first,
  });
}

export function releaseHolds(act: VisitorAct, lift?: readonly PersonEventData[]) {
  const { state, spaceId, personaId: by } = act;
  if (!state.entities.some((root) => root.heldFor === by)) return;
  // Check the returning load with the asker's hands free of the other commitments.
  const free = lift ? followed(state, causedEvents(act, state, lift)) : state;
  let current = {
    ...act.current,
    state: applyWayFact(free, { action: "way-release", by, spaceId }),
  };
  const roots = [];
  for (const { objectId, heldBy, heldFor } of act.state.entities) {
    if (heldFor !== act.personaId || heldBy?.kind !== "character") continue;
    const result = endHoldFor(handsMap(act.installed), current, objectId, heldBy, asker(act));
    if (result.outcome === "lost") continue;
    roots.push({ objectId, returned: result.outcome === "returned" });
    current = result;
  }
  if (!roots.length) return;
  const fact = { action: "release-holds", by, spaceId, roots } as const;
  if (!lift) return record(act, fact);
  // Commons facts precede lifecycle events in the journal.
  const next = createWorldState({ ...applyHoldFact(state, fact), revision: state.revision + 1n });
  return recordTold(
    {
      ...act,
      state: next,
      current: { ...current, state: next },
      eventAt: (i) => act.eventAt(i + 1),
    },
    lift,
    { receipt: { actText: releasedText(act, roots, lift) } },
    fact,
  );
}

export function holdOffers(scene: VisitorScene) {
  const helpers = othersIn(scene).filter(({ person }) => {
    if (person.kind !== "character") return false;
    const manner = mannerOf(scene.policy, person.objectId);
    return manner?.heeds?.includes("hold") || manner?.declines?.help.includes("hold");
  });
  return scene.things.flatMap(({ id, name, held }) =>
    !held
      ? []
      : helpers.map(({ id: personId, name: who }) => {
          const action = { kind: "hold-for", objectId: id, personId };
          return offer(action, `ask ${who} to hold ${name} for you`, VISITOR_COMMONS, { action });
        }),
  );
}
