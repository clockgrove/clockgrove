import { decodePerceptionRecorded } from "@clockgrove/contracts";
import { entityIsActive, findEntity } from "@clockgrove/domain";
import {
  characterRooms,
  DEFAULT_RELATIONSHIP_POLICY,
  deedChoices,
  executeWorldKernel,
  holdsDeed,
  visitorsOf,
} from "@clockgrove/kernel";
import { type Acting, withActs } from "./acting.js";
import { runKernel } from "./kernel-step.js";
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
  const actors = learners
    .filter((id) => {
      const actor = resident(id);
      return actor?.needs && entityIsActive(actor);
    })
    .sort();
  const beliefs = Map.groupBy(evidence.beliefs, (b) => b.provenance.ownerActorId);
  const ties = Map.groupBy(evidence.relationships, (edge) => edge.fromActorId);
  const known = new Map(
    actors.map((id) => [
      id,
      new Set(
        (beliefs.get(id) ?? []).filter((b) => holdsDeed(b, id)).map((b) => b.proposition.subject),
      ),
    ]),
  );
  const respond = (
    id: string,
    type: "character.call" | "character.go" | "social.tell",
    payload: object,
    cause = step.events[0]!.eventId,
  ) => {
    const act = residentResponse(acting, after, state, events.length, id, type, payload, cause);
    if (!act.after || !act.state || act.continuation || !act.events.length) return;
    after = act.after;
    state = act.state;
    events.push(...act.events);
    acts.push(act);
    return act;
  };
  const policy = perception.relationships ?? DEFAULT_RELATIONSHIP_POLICY;
  const choices = (holderId: string, away: ReadonlySet<string>, listenerId?: string) =>
    deedChoices({
      beliefs: beliefs.get(holderId) ?? [],
      relationships: ties.get(holderId) ?? [],
      holderId,
      deeds,
      policy,
      at: Number(after.state.simulationTime),
      away,
      quiet: new Set(resident(holderId)?.quietFor),
      ...(listenerId && { listenerId }),
    });
  // A helper must recognize the caller through ordinary perception before choosing to move.
  const called = new Set<string>();
  if (installed?.spaceDefinitions && deeds.encounters?.includes("fetch")) {
    const rooms = characterRooms(installed.policy, installed.spaceDefinitions, after.state);
    const exits = new Map(rooms.map((room) => [room.id, room.exits]));
    for (const holder of actors) {
      if (!known.get(holder)?.size) continue;
      const toSpaceId = resident(holder)!.spaceId;
      const away = new Set(
        actors.filter((id) => {
          const from = resident(id)!.spaceId;
          return !called.has(id) && from !== toSpaceId && exits.get(from)?.includes(toSpaceId);
        }),
      );
      const { fetchId } = choices(holder, away);
      if (!fetchId) continue;
      called.add(fetchId);
      const call = respond(holder, "character.call", {
        schemaVersion: 1,
        text: "Please come and help!",
      });
      const summons = call?.events.find((event) => event.type === "character.called");
      if (
        summons &&
        call?.perceptions?.perceptions?.some(({ draft }) => {
          if (draft.type !== "PerceptionRecorded" || draft.actorId !== fetchId) return false;
          const { sourceEventType, perceived } = decodePerceptionRecorded(draft.payload);
          return (
            sourceEventType === "character.called" &&
            (perceived?.actorId === holder || perceived?.recognizedId === holder)
          );
        })
      )
        respond(
          fetchId,
          "character.go",
          {
            schemaVersion: 1,
            toSpaceId,
            reason: "Answering a call for help",
          },
          summons.eventId,
        );
    }
  }
  const nobody = new Set<string>();
  for (const holder of actors) {
    if (!known.get(holder)?.size) continue;
    for (const listener of actors) {
      if (holder === listener || resident(holder)?.spaceId !== resident(listener)?.spaceId)
        continue;
      const heard = known.get(listener)!;
      for (const { payload } of choices(holder, nobody, listener).words) {
        if (!heard.has(payload.subjectId) && respond(holder, "social.tell", payload))
          heard.add(payload.subjectId);
      }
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
    { offset, map: installed },
    undefined,
    perception,
  );
}
