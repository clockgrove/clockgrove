import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  createWorldState,
  isCharacter,
  movementCompletionTime,
  openExchanges,
  replayWorldEvents,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  createDeterministicIdSource,
  executeWorldKernel,
  restoreNamedRandomState,
  type WorldKernelInput,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import type { ControlRecord } from "../world-command/record.js";
import { WORLD_COMMAND_ID_STREAM } from "../world-command/types.js";
import type { VisitorAct } from "./act.js";

/** How long an exchange stays open after its last word, in a player's own time. */
export const EXCHANGE_LAPSE_MS = 5 * 60 * 1000;

type ActEvents = Pick<VisitorAct, "commandId" | "attribution" | "behavior">;

/** World events an act caused, following one another from `state`. */
export function causedEvents(
  { commandId, attribution, behavior }: ActEvents,
  { tenantId, worldId, timelineId, partitionId, simulationTime, revision }: WorldState,
  events: readonly Pick<WorldEvent, "type" | "payload">[],
): WorldSemanticEvent[] {
  return events.map((event, offset) => {
    const eventIndex = Number(revision) + offset;
    if (!Number.isSafeInteger(eventIndex)) throw new RangeError("Event index exhausted");
    return {
      schemaVersion: 1 as const,
      tenantId,
      worldId,
      timelineId,
      partitionId,
      simulationTime,
      attribution,
      commandId,
      eventIndex,
      eventId: createDeterministicIdSource({
        commandId,
        eventIndex,
        randomStream: WORLD_COMMAND_ID_STREAM,
      }).next("EventId"),
      policyVersions: { routine: behavior.policy.version },
      ...event,
    } as WorldSemanticEvent;
  });
}

const followed = (state: WorldState, events: readonly WorldSemanticEvent[]) =>
  replayWorldEvents(state, events as readonly WorldEvent[]);

/** What an act's record adds for the events it caused. */
type Caused = Required<Pick<ControlRecord, "lifecycle" | "changed" | "remaining">>;

/** Stops the walk a character is on, so it stays where it was spoken to. */
function standStill(act: VisitorAct, state: WorldState, actorId: ObjectId): Caused {
  const { schedules, randomState } = act.locked.document;
  const none = { lifecycle: [], changed: state, remaining: schedules };
  const actor = state.entities.find(({ objectId }) => objectId === actorId);
  if (actor?.movement?.status !== "active") return none;
  const { behavior } = act;
  // A walk that ends this very moment is left to end: its arrival is due.
  if (movementCompletionTime(actor.movement.segment) <= state.simulationTime) return none;
  const stopped = executeWorldKernel({
    partition: {
      schemaVersion: 1,
      partitionId: state.partitionId,
      revision: state.revision,
      state,
    },
    input: {
      kind: "command",
      command: {
        ...act.request.command,
        type: "movement.interrupt",
        expected: { partitionRevision: state.revision },
        payload: { schemaVersion: 1, objectId: actorId, at: state.simulationTime },
      },
    },
    simulationTime: state.simulationTime,
    attribution: act.attribution,
    policies: {
      schemaVersion: 1,
      policyVersions: { routine: behavior.policy.version },
      policy: behavior.policy,
    },
    pack: {
      schemaVersion: 1,
      packId: behavior.packId,
      packVersion: behavior.packVersion,
      pack: behavior,
    },
    randomState: restoreNamedRandomState(randomState),
    ids: createDeterministicIdSource({
      commandId: act.commandId,
      eventIndex: Number(state.revision),
      randomStream: WORLD_COMMAND_ID_STREAM,
    }),
    schedules,
  } as unknown as WorldKernelInput);
  if (!stopped.ok)
    throw new Error(`a walk could not be stopped: ${stopped.error.code} at ${stopped.error.path}`);
  return {
    lifecycle: stopped.result.events,
    changed: stopped.result.state,
    remaining: stopped.result.schedules,
  };
}

/**
 * The exchanges a visitor's words keep open: with the character they are said to, which stops where
 * it stands, and with whoever in the room the visitor was already talking with. Each lasts
 * `EXCHANGE_LAPSE_MS` more; none is kept with a character dead or elsewhere. `undefined` when the words are part of no exchange.
 */
export function keepExchanges(
  act: VisitorAct,
  addressed: ObjectId | undefined,
): Caused | undefined {
  const { state, spaceId, personaId, locked } = act;
  const here = (id: ObjectId) => {
    const entity = state.entities.find(({ objectId }) => objectId === id);
    return isCharacter(entity) && entity.spaceId === spaceId;
  };
  const listener = addressed !== undefined && here(addressed) ? addressed : undefined;
  const actors = new Set(
    openExchanges(state)
      .filter((exchange) => exchange.personaId === personaId && here(exchange.actorId))
      .map(({ actorId }) => actorId),
  );
  if (listener !== undefined) actors.add(listener);
  if (actors.size === 0) return undefined;
  const pace = locked.clockPolicy?.simulationMillisecondsPerWallMillisecond ?? 1;
  const until = (state.simulationTime + BigInt(EXCHANGE_LAPSE_MS * pace)) as SimTimeMs;
  const { lifecycle, changed, remaining } =
    listener === undefined
      ? { lifecycle: [], changed: state, remaining: locked.document.schedules }
      : standStill(act, state, listener);
  const opened = causedEvents(
    act,
    changed,
    [...actors].sort().map((actorId) => ({
      type: "exchange.opened",
      payload: { actorId, personaId, until },
    })),
  );
  return {
    lifecycle: [...lifecycle, ...opened],
    changed: followed(changed, opened),
    remaining,
  };
}

/** Ends every exchange of a visitor who walks away, on the state their act left. */
export function endExchanges(act: VisitorAct, after: WorldState): Caused | undefined {
  const ended = openExchanges(act.state).flatMap(({ actorId, personaId }) =>
    personaId === act.personaId
      ? [
          {
            type: "exchange.ended" as const,
            payload: { actorId, personaId, by: "player" as const },
          },
        ]
      : [],
  );
  if (ended.length === 0) return undefined;
  // Moving what the visitor carries leaves the world's clock where it was.
  const at =
    after.simulationTime < act.state.simulationTime
      ? createWorldState({ ...after, simulationTime: act.state.simulationTime })
      : after;
  const lifecycle = causedEvents(act, at, ended);
  return {
    lifecycle,
    changed: followed(at, lifecycle),
    remaining: act.locked.document.schedules,
  };
}
