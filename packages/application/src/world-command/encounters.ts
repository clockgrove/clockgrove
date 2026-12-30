import { decodePerceptionRecorded, isDeedKind, type ObjectId } from "@clockgrove/contracts";
import {
  findEntity,
  guestLabel,
  helpingResidents,
  isCharacter,
  openExchanges,
  orderCarriedBy,
  pendingTaskOf,
} from "@clockgrove/domain";
import {
  attendingCalls,
  characterRooms,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  deedChoices,
  dueWarning,
  encounterResponses,
  executeWorldKernel,
  type HeldDeed,
  handlingAudience,
  hearDeed,
  holdsPlan,
  knownVisitorItem,
  learnDeed,
  relationshipMagnitude,
  sensesOf,
  startingTrust,
  type TellPayload,
  thingName,
  visitorItemById,
  visitorsOf,
  type WorldKernelInput,
  warningWords,
} from "@clockgrove/kernel";
import { type Acting, withActs } from "./acting.js";
import { runKernel } from "./kernel-step.js";
import type { ResidentResponse } from "./record.js";
import type { WorldCommandAppend } from "./types.js";

/** One meeting, from the private evidence held before play. Nothing heard here can cascade. */
export function meetResidents(
  acting: Pick<Acting, "locked" | "request" | "behavior" | "perception"> & {
    readonly installed: Acting["installed"] | undefined;
  },
  step: WorldCommandAppend,
  learners: readonly string[],
) {
  const { locked, installed, perception } = acting;
  const evidence = locked.encounters;
  const deeds = perception?.policy.deeds;
  if (
    !deeds ||
    !evidence?.beliefs.length ||
    !step.after ||
    !step.state ||
    step.continuation ||
    step.outcome !== "committed" ||
    !step.events.length
  )
    return step;
  let after = step.after;
  let state = step.state;
  const events = [...step.events];
  const acts: WorldCommandAppend[] = [];
  const resident = (id: string) => findEntity(after.state.entities, id);
  const actors = learners.filter((id) => isCharacter(resident(id))).sort();
  const beliefs = Map.groupBy(evidence.beliefs, (b) => b.provenance.ownerActorId);
  const ties = Map.groupBy(evidence.relationships, (edge) => edge.fromActorId);
  const known = new Map(
    actors.map((id) => [
      id,
      new Map(
        (beliefs.get(id) ?? []).flatMap(
          ({ proposition, confidence, deed }): [string, HeldDeed][] =>
            deed && proposition.object === id ? [[proposition.subject, { confidence, deed }]] : [],
        ),
      ),
    ]),
  );
  const respond = (
    id: string,
    type: "character.call" | "character.go" | "social.tell",
    payload: object,
    cause = step.events[0]!.eventId,
    answeredCall?: ObjectId,
    warned?: WorldKernelInput["warned"],
  ) => {
    const act = residentResponse(
      acting,
      after,
      state,
      events.length,
      id,
      type,
      payload,
      cause,
      answeredCall,
      "rule",
      warned,
    );
    if (!act.after || !act.state || act.continuation || !act.events.length) return;
    after = act.after;
    state = act.state;
    events.push(...act.events);
    acts.push(act);
    return act;
  };
  const policy = perception.relationships ?? DEFAULT_RELATIONSHIP_POLICY;
  const nobody = new Set<string>();
  const meeting = (holderId: string, listenerId: string) => ({
    beliefs: beliefs.get(holderId) ?? [],
    relationships: ties.get(holderId) ?? [],
    holderId,
    deeds,
    policy,
    at: Number(after.state.simulationTime),
    away: nobody,
    quiet: new Set<string>(resident(holderId)?.quietFor),
    listenerId,
  });
  const testimony = (perception.beliefs ?? DEFAULT_BELIEF_POLICY).testimonyConfidence;
  const trustIn = (listenerId: string, holderId: string, at: number) => {
    const tie = ties
      .get(listenerId)
      ?.find((edge) => edge.type === "trust" && edge.toActorId === holderId);
    return tie
      ? relationshipMagnitude(tie, at, policy)
      : startingTrust(policy, listenerId, holderId);
  };
  /** What `listener` would believe once told, or undefined when the telling would add nothing. */
  const learned = (
    holderId: string,
    listenerId: string,
    { subjectId, relation, deed }: TellPayload,
  ) => {
    if (!deed || !isDeedKind(relation)) return undefined;
    const at = Number(after.state.simulationTime);
    // The same trust the belief fold gives a speaker.
    const trust = trustIn(listenerId, holderId, at);
    const told = { speakerId: holderId, deedId: subjectId, kind: relation, claim: deed };
    const own = beliefs.get(holderId)?.find((b) => b.proposition.subject === subjectId);
    return learnDeed(
      known.get(listenerId)!.get(subjectId),
      hearDeed(told, at, trust, testimony, own),
    );
  };
  // A helper must recognize the caller through ordinary perception before choosing to move.
  if (installed?.spaceDefinitions && deeds.encounters?.includes("fetch")) {
    const called = attendingCalls(after.state, actors, { ...evidence, policy, deeds });
    const answered = new Set(Array.from(called, (id) => resident(id)!.answeredCall?.callerId));
    const busy = helpingResidents(after.state);
    for (const { actorId } of openExchanges(after.state)) busy.add(actorId);
    const rooms = characterRooms(installed.policy, installed.spaceDefinitions, after.state);
    const exits = new Map(rooms.map((room) => [room.id, room.exits]));
    for (const holder of actors) {
      if (!known.get(holder)?.size) continue;
      const caller = resident(holder)!;
      if (answered.has(caller.objectId)) continue;
      const toSpaceId = caller.spaceId;
      const away = new Set(
        actors.filter((id) => {
          const actor = resident(id)!;
          return (
            !called.has(actor.objectId) &&
            !busy.has(actor.objectId) &&
            !actor.heldBy &&
            !actor.containment?.containerId &&
            !actor.useCondition?.lead &&
            actor.movement?.status !== "active" &&
            !orderCarriedBy(after.state, id) &&
            !pendingTaskOf(after.state, id) &&
            actor.spaceId !== toSpaceId &&
            exits.get(actor.spaceId)?.includes(toSpaceId)
          );
        }),
      );
      if (!away.size) continue;
      const { respondents } = encounterResponses({
        ...evidence,
        holderId: holder,
        policy,
        deeds,
        at: Number(after.state.simulationTime),
        away,
        quiet: new Set(),
      });
      if (!respondents?.length) continue;
      const call = respond(holder, "character.call", {
        schemaVersion: 1,
        text: "Please come and help!",
      });
      const summons = call?.events.find((event) => event.type === "character.called");
      if (!call || !summons) continue;
      const heard = new Set<string>();
      for (const { draft } of call.perceptions?.perceptions ?? []) {
        if (draft.type !== "PerceptionRecorded" || !draft.actorId) continue;
        const { sourceEventType, perceived } = decodePerceptionRecorded(draft.payload);
        if (
          sourceEventType === "character.called" &&
          (perceived?.actorId === holder || perceived?.recognizedId === holder)
        )
          heard.add(draft.actorId);
      }
      for (const id of respondents) {
        if (!heard.has(id)) continue;
        const walker = resident(id)!;
        const walk = respond(
          id,
          "character.go",
          {
            schemaVersion: 1,
            toSpaceId,
            reason: "Answering a call for help",
          },
          summons.eventId,
          caller.objectId,
        );
        if (walk?.events.some((event) => event.type === "character.arrived")) {
          called.add(walker.objectId);
          break;
        }
      }
    }
  }
  const now = after.state.simulationTime;
  const reports = new Map(
    actors.map((id) => [
      id,
      new Map(
        (beliefs.get(id) ?? []).flatMap((b) =>
          b.plan
            ? [
                [
                  b.proposition.subject,
                  { status: b.plan.status, confidence: b.confidence },
                ] as const,
              ]
            : [],
        ),
      ),
    ]),
  );
  for (const holder of actors) {
    if (!known.get(holder)?.size && !reports.get(holder)?.size) continue;
    const plans = (beliefs.get(holder) ?? [])
      .filter((b) => b.plan && holdsPlan(b, holder, b.plan, now))
      .sort((a, b) => (a.beliefId < b.beliefId ? -1 : a.beliefId > b.beliefId ? 1 : 0));
    for (const listener of actors) {
      if (holder === listener || resident(holder)?.spaceId !== resident(listener)?.spaceId)
        continue;
      const { words, canTell } = deedChoices(meeting(holder, listener));
      if (canTell && plans.length) {
        const trust = trustIn(listener, holder, Number(now));
        const heard = reports.get(listener)!;
        for (const belief of plans) {
          const { tellerId, ...plan } = belief.plan!;
          if (resident(holder)?.quietFor?.some((id) => id === tellerId)) continue;
          const subjectId = belief.proposition.subject;
          const previous = heard.get(subjectId);
          const confidence = Math.floor((Math.min(testimony, belief.confidence) * trust) / 10000);
          if (
            !confidence ||
            (previous &&
              (previous.status === plan.status
                ? previous.confidence >= confidence
                : previous.status !== "planned"))
          )
            continue;
          if (
            respond(holder, "social.tell", {
              schemaVersion: 1,
              recipientId: listener,
              subjectId,
              relation: "plan",
              plan,
            })
          )
            heard.set(subjectId, { status: plan.status, confidence });
        }
      }
      for (const { payload } of words) {
        const held = learned(holder, listener, payload);
        if (held && respond(holder, "social.tell", payload))
          known.get(listener)!.set(payload.subjectId, held);
      }
    }
  }
  const map = perception.policy.liftMap;
  for (const holder of map && deeds.encounters?.includes("warn") ? actors : []) {
    const speaker = resident(holder)!;
    if (!map || !known.get(holder)?.size) continue;
    const visitors = visitorsOf(after.state);
    // One line a step. What is left waits for the next, oldest first.
    for (const body of visitors.standing(speaker.spaceId)) {
      const due = dueWarning(
        meeting(holder, body.personaId),
        speaker.warned,
        (id) => !resident(id),
      );
      if (!due) continue;
      const { seen, reduced } = handlingAudience(
        after.state,
        speaker.spaceId,
        map,
        sensesOf(visitors, body),
        perception.policy,
        undefined,
        body,
      );
      if (![...seen, ...reduced].includes(speaker.objectId)) continue;
      const { personaId } = due.warned;
      const name = visitors.using(personaId)[0]?.playerName ?? guestLabel(personaId);
      const text = warningWords(due.belief, name ?? "a visitor", (id) => {
        const item = visitorItemById(map, id);
        return item && knownVisitorItem(map, undefined, item) ? thingName(map, id) : "something";
      });
      respond(
        holder,
        "character.call",
        { schemaVersion: 1, text },
        undefined,
        undefined,
        due.warned,
      );
      break;
    }
  }
  if (!acts.length) return step;
  // Triggering a step gives no right to read the other residents’ conversation.
  const combined = withActs(acting, step, acts, {
    after,
    state,
    events,
    privateResponses: [
      ...(step.privateResponses ?? []),
      ...events.slice(step.events.length).map((event) => event.eventId),
    ],
  });
  return withResidentGraphs(combined, acts);
}

export function withResidentGraphs(
  combined: WorldCommandAppend,
  acts: readonly WorldCommandAppend[],
) {
  const graphs = [combined, ...acts].flatMap((act) => (act.graph ? [act.graph] : []));
  return {
    ...combined,
    ...(graphs.length && {
      graph: { nodes: graphs.flatMap((g) => g.nodes), ops: graphs.flatMap((g) => g.ops) },
    }),
  };
}

/** A local response has the resident's authority and the visitor event as its immediate cause. */
export function residentResponse(
  { request, locked, behavior, installed, perception }: Parameters<typeof meetResidents>[0],
  after: NonNullable<WorldCommandAppend["after"]>,
  state: NonNullable<WorldCommandAppend["state"]>,
  offset: number,
  id: string,
  type: "character.call" | "character.go" | "social.tell",
  payload: object,
  cause: string,
  answeredCall?: ObjectId,
  response: ResidentResponse = "rule",
  warned?: WorldKernelInput["warned"],
) {
  const { command } = request;
  const { continuation: _, utilityAnswer: _answer, ...snapshot } = locked;
  return runKernel(
    {
      ...request,
      byActor: true,
      command: {
        ...command,
        schemaVersion: 1,
        simulationTime: after.state.simulationTime,
        type,
        payload,
        expected: { partitionRevision: state.revision },
        attribution: {
          effectiveActorId: id,
          immediateCauseId: cause,
          causalRootActionId: command.attribution.causalRootActionId,
        },
      },
    },
    behavior,
    executeWorldKernel,
    {
      ...snapshot,
      document: after,
      revision: state.revision,
      schedules: state.schedules,
      holdings: { possessions: visitorsOf(after.state).held(), presentPersonas: [] },
    },
    { offset, map: installed, answeredCall, response, ...(warned && { warned }) },
    undefined,
    perception,
  );
}
