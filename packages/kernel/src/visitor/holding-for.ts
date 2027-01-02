import { playerMap } from "./player-profile.js";
// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import {
  applyWayFact,
  characterHolder,
  findEntity,
  fitPart,
  type Holder,
  handsOnWays,
  personaHolder,
  type ResidentHoldFact,
  sameHolder,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { helperDenial } from "../together.js";
import { isAsh } from "./ash.js";
import { recordHolder } from "./bodies.js";
import { busyWith, characterHere, mannerOf, promisedDenial } from "./characters.js";
import {
  bodyKind,
  bodyOf,
  peopleToLift,
  sharedBy,
  VISITOR_BODY_KIND,
  visitorFact,
} from "./loads.js";
import { decideVisitorMobility } from "./mobility.js";

import type { InstalledMap, MobilityState, Visitor } from "./possessions.js";
import { resolve } from "./possessions.js";

/** Replay the decided handoff without rerunning policy or treating it as a gift. */
export function applyHoldFact(state: WorldState, fact: ResidentHoldFact) {
  if (fact.action === "hold-for")
    return recordHolder(state, fact.objectId, characterHolder(fact.helper), { heldFor: fact.by });
  state = applyWayFact(state, { action: "way-release", by: fact.by, spaceId: fact.spaceId });
  for (const { objectId, returned } of fact.roots) {
    if (!returned) state = fitPart(state, objectId, true);
    state = recordHolder(state, objectId, returned ? personaHolder(fact.by) : null);
  }
  return state;
}

function needsOthers(policy: InstalledMap, { state }: MobilityState, id: ObjectId) {
  return !isAsh(state, id) && (visitorFact(policy, id, "people") ?? 1) !== 1;
}

function burden(
  policy: InstalledMap,
  { state, possessions }: MobilityState,
  person: Holder,
  id: ObjectId,
) {
  const reserved = handsOnWays(state, person);
  if (!policy.carrying && !reserved) return;
  const kind =
    person.kind === "character"
      ? bodyKind(findEntity(state.entities, person.objectId)!)
      : VISITOR_BODY_KIND;
  const held = possessions.filter((p) => sameHolder(p.holder, person)).map((p) => p.objectId);
  return helperDenial(
    policy,
    state,
    bodyOf(person.kind === "persona" ? playerMap(policy, state, person) : policy, kind),
    held,
    "hold",
    id,
    sharedBy(state, person),
    reserved,
  );
}

/** The proposed transfer. The caller takes a player answer before committing it. */
export function decideHoldFor(
  policy: InstalledMap,
  current: MobilityState,
  asker: Visitor,
  objectId: ObjectId,
  helper: Holder,
) {
  const { state } = current;
  if (helper.kind === "character") {
    const met = characterHere(policy, state, asker, helper.objectId);
    if (!met.ok) return met;
    const manner = mannerOf(policy, helper.objectId);
    const decline = (why: string) =>
      ({ ok: false, code: "declined", reason: why + " Ask someone else here." }) as const;
    if (manner?.declines?.help.includes("hold")) return decline(manner.declines.line);
    if (!manner?.heeds?.includes("hold")) return decline("They will not hold things when asked.");
    const promised = promisedDenial(policy, state, helper.objectId);
    if (promised) return decline(promised);
    const busy = busyWith(met.character);
    if (busy || met.character.useCondition?.lead || met.character.containment?.containerId)
      return decline(busy ? "They are " + busy + "." : "They are not free to help.");
  }
  const move = decideVisitorMobility(policy, current, asker, {
    kind: "give",
    objectId,
    recipient: helper,
    hold: true,
  });
  if (!move.ok) {
    switch (move.code) {
      case "too-much":
        return {
          ...move,
          reason: `The helper ${burden(policy, current, helper, objectId)}. Try freeing their hands, lightening the load or asking someone else.`,
        };
      case "fastened":
        return { ...move, reason: move.reason + " Release the fastening first." };
      case "not-held":
        return { ...move, reason: move.reason + " Pick it up first." };
      case "unavailable":
        return { ...move, reason: move.reason + " Choose something you carry alone." };
      case "policy-denied":
      case "anchored": {
        const advice = " Choose something you may hand over here.";
        return {
          ...move,
          reason: move.reason + advice,
          ...("playerReason" in move &&
            move.playerReason && { playerReason: move.playerReason + advice }),
        };
      }
      default:
        return move;
    }
  }
  if (needsOthers(policy, current, objectId))
    return {
      ok: false,
      code: "too-much",
      reason: `It takes ${peopleToLift(policy, objectId)} to lift. Ask for a lift together instead.`,
      versions: move.versions,
      objectIds: move.objectIds,
    } as const;
  return move;
}

/** Carried roots travel with the holder. Removing custody leaves the entire tree there.
 * Supply the agreement's current asker only for a voluntary release. */
export function endHoldFor(
  policy: InstalledMap,
  current: MobilityState,
  objectId: ObjectId,
  helper: Holder,
  asker?: Visitor,
) {
  const { state, possessions } = current;
  const root = possessions.find((p) => p.objectId === objectId);
  if (!root || !sameHolder(root.holder, helper))
    return { outcome: "lost", state, possessions } as const;
  const thing = findEntity(state.entities, objectId);
  if (asker && thing?.spaceId === asker.spaceId && !needsOthers(policy, current, objectId)) {
    const holder = personaHolder(asker.personaId);
    if (!burden(policy, current, holder, objectId))
      return {
        outcome: "returned",
        state,
        possessions: possessions.map((p) => (p === root ? { objectId, holder } : p)),
      } as const;
  }
  return {
    outcome: "set-down",
    state: fitPart(state, objectId, true),
    possessions: possessions.filter((p) => p !== root),
  } as const;
}

/** A room may forbid the handoff even though the helper may walk in carrying the thing. */
export function forbiddenHolds(
  policy: InstalledMap,
  state: MobilityState["state"],
  visitor: Pick<Visitor, "spaceId" | "roles" | "personaId">,
) {
  return (state.holdsFor ?? []).flatMap(({ id, objectId, agreed, helper }) => {
    if (!agreed || helper.kind !== "persona" || helper.personaId !== visitor.personaId) return [];
    const objects = [...withContents(state.entities, [objectId])].flatMap(
      (key) => findEntity(state.entities, key) ?? [],
    );
    return resolve(
      policy,
      visitor,
      { kind: "give", objectId, recipient: helper, hold: true },
      objects,
    ).denial
      ? [id]
      : [];
  });
}
