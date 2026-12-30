// package-export: *

import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  replayHarm as applyHarm,
  createWorldState,
  findEntity,
  type GameFact,
  type HarmChange,
  type HarmTarget,
  isCharacter,
  samePerson,
  sha256Hex,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { visitorsOf, withBody } from "./bodies.js";
import { characterSeat } from "./game-turns.js";
import type { VisitorMap } from "./map.js";

type Rules = Pick<VisitorMap, "playerNeeds">;
type Steps = NonNullable<NonNullable<Rules["playerNeeds"]>["harmSteps"]>;
export type HarmChoice = "present" | "including-away" | "withdraw";
export type { HarmChange, HarmTarget } from "@clockgrove/domain";
export function replayHarm(
  state: WorldState,
  changes: readonly HarmChange[],
  criticalHealth: number,
) {
  return createWorldState(applyHarm(state, changes, criticalHealth));
}

type Ending = Extract<GameFact, { action: "game-ended" }>;

/** Only verified physical contacts, adjacent water states or newly settled endings enter here. */
export type HarmIncident =
  | {
      readonly kind: "blow";
      readonly actor: HarmTarget;
      readonly target: HarmTarget;
      readonly toolId: ObjectId;
    }
  | {
      readonly kind: "fall" | "collapse";
      readonly objectId: ObjectId;
      readonly spaceId: SpaceId;
      readonly actor?: HarmTarget;
    }
  | { readonly kind: "deepWater"; readonly before: WorldState }
  | { readonly kind: "battle"; readonly ending: Ending };

const deny = (reason: string) => ({ ok: false, code: "no-harm", reason }) as const;

function terms(map: Rules, steps: Steps) {
  const setback = map.playerNeeds?.setback;
  return sha256Hex(
    canonicalBytes({
      steps,
      ...(map.playerNeeds?.finalDeath && { finalDeath: true }),
      ...(setback && { setback }),
    }),
  );
}

/** The command supplies its authenticated actor. There is no target parameter. */
export function chooseHarm(
  state: WorldState,
  map: Rules,
  actor: VisitorIdentity,
  choice: HarmChoice,
  cause: EventId,
) {
  const steps = map.playerNeeds?.harmSteps;
  if (!steps && !(choice === "withdraw" && visitorsOf(state).body(actor)?.harmAgreement))
    return deny("This world has no external harm rules.");
  const digest = steps && choice !== "withdraw" ? terms(map, steps) : undefined;
  const result = replayHarmChoice(state, actor, choice, cause, digest);
  return result.ok ? { ...result, digest } : result;
}

/** Fold the terms accepted then, even when today's pack declares different steps. */
export function replayHarmChoice(
  state: WorldState,
  actor: VisitorIdentity,
  choice: HarmChoice,
  cause: EventId,
  digest: string | undefined,
) {
  const body = visitorsOf(state).body(actor);
  if (!body || !body.needs || body.needs.diedBy)
    return deny("There is no living player body here.");
  if (choice === "withdraw" && body.harmAgreement) {
    const { harmAgreement: _, ...rest } = body;
    return { ok: true, state: withBody(state, rest) } as const;
  }
  if (choice === "withdraw") return { ok: true, state } as const;
  if (!digest || !/^[a-f0-9]{64}$/u.test(digest)) return deny("Missing harm terms.");
  if (choice !== "present" && choice !== "including-away")
    return deny("Choose whether to agree to harm.");
  if (!body.spaceId || body.steppedOut) return deny("Return to play before agreeing to harm.");
  return {
    ok: true,
    state: withBody(state, {
      ...body,
      harmAgreement: { terms: digest, away: choice === "including-away", cause },
    }),
  } as const;
}

function identity(who: HarmTarget): HarmTarget {
  if ("objectId" in who) return { objectId: who.objectId };
  const { principalId, worldMembershipId, personaId } = who;
  return { principalId, worldMembershipId, personaId };
}

function location(state: WorldState, target: HarmTarget) {
  if ("objectId" in target) {
    const actor = findEntity(state.entities, target.objectId);
    return isCharacter(actor) ? actor.spaceId : undefined;
  }
  const body = visitorsOf(state).body(target);
  return body?.needs?.diedBy ? undefined : body?.spaceId;
}

function affected(state: WorldState, incident: HarmIncident) {
  switch (incident.kind) {
    case "blow": {
      const target = incident.target;
      return (who: HarmTarget) =>
        "objectId" in target
          ? "objectId" in who && target.objectId === who.objectId
          : !("objectId" in who) && samePerson(target, who);
    }
    case "fall":
    case "collapse":
      return (_: HarmTarget, space: SpaceId) => space === incident.spaceId;
    case "deepWater": {
      const now = new Map(state.elements?.water);
      const before = new Map(incident.before.elements?.water);
      return (who: HarmTarget, space: SpaceId) => {
        if (now.get(space) !== "deep") return false;
        const old = location(incident.before, who);
        return !old || before.get(old) !== "deep";
      };
    }
    case "battle": {
      const losers = incident.ending.players.filter((p) => p.result === "loss");
      return (who: HarmTarget) =>
        losers.some((p) => samePerson(p, "objectId" in who ? characterSeat(who.objectId) : who));
    }
  }
}

/** Fold one incident against the complete locked partition. A refusal returns no partial state. */
export function settleHarm(
  state: WorldState,
  map: Rules,
  incident: HarmIncident,
  cause: EventId,
  criticalHealth: number,
) {
  const steps = map.playerNeeds?.harmSteps;
  const loss =
    incident.kind === "battle"
      ? steps?.battles?.find((b) => b.gameId === incident.ending.game)?.loss
      : steps?.[incident.kind];
  const changes: HarmChange[] = [];
  const unchanged = { ok: true, state, changes } as const;
  if (!steps || !loss)
    return incident.kind === "blow"
      ? deny("This world does not allow blows to bodies.")
      : unchanged;
  if (incident.kind === "blow") {
    const here = location(state, incident.actor);
    if (
      !here ||
      here !== location(state, incident.target) ||
      (!("objectId" in incident.actor) && visitorsOf(state).body(incident.actor)?.steppedOut)
    )
      return deny("The blow cannot reach that body.");
    if ("objectId" in incident.target && !steps.residents)
      return deny("Nobody who lives here can be hurt.");
  }
  const reaches = affected(state, incident);
  const present = state.visitors?.filter((b) => b.spaceId && !b.needs?.diedBy) ?? [];
  const players = present.filter((b) => reaches(b, b.spaceId!));
  const residents = steps.residents
    ? (state.wellbeing?.entries.filter((e) => {
        const space = location(state, e);
        return space && reaches(e, space);
      }) ?? [])
    : [];
  if (!players.length && !residents.length)
    return incident.kind === "blow" ? deny("That body cannot be hurt.") : unchanged;
  const agreed = terms(map, steps);
  if (present.some((b) => b.harmAgreement?.terms !== agreed)) {
    if (players.length) return deny("Everyone present must agree before a player can be hurt.");
    // Water that nobody chose still rises, and a resident still walks, without the injury.
    if (incident.kind === "deepWater") return unchanged;
    return deny("Everyone present must agree before anyone can be hurt.");
  }
  if (players.length) {
    if (players.some((b) => b.steppedOut && !b.harmAgreement?.away))
      return deny("A player in the way has not agreed to harm while away.");
    if (players.some((b) => !b.needs)) return deny("A player in the way has no health.");
  }
  const record = (target: HarmTarget, spaceId: SpaceId, from: number) => {
    const change: HarmChange = {
      cause,
      kind: incident.kind,
      target,
      spaceId,
      from,
      to: Math.max(0, from - loss),
      ...("actor" in incident && incident.actor && { actor: identity(incident.actor) }),
      ...(incident.kind === "blow" && { objectId: incident.toolId }),
      ...("objectId" in incident && { objectId: incident.objectId }),
      ...(incident.kind === "battle" && { gameId: incident.ending.gameId }),
    };
    changes.push(change);
    return change;
  };
  for (const body of players) record(identity(body), body.spaceId!, body.needs!.health);
  for (const e of residents) record({ objectId: e.objectId }, location(state, e)!, e.health);
  return {
    ok: true,
    changes,
    state: replayHarm(state, changes, criticalHealth),
  } as const;
}
