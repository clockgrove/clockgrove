import type { CommandId, SimTimeMs } from "@clockgrove/contracts";
import {
  type ContainmentCommand,
  type ContainmentCommandType,
  createWorldState,
  nextProcessTime,
  type WorldBehaviorPolicy,
  type WorldEvent,
  type WorldProcess,
  type WorldState,
  worldProcessDisagreement,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { createDeterministicIdSource } from "../deterministic-id.js";
import { type Refusal, refusal } from "../execute/refusal.js";
import { reduceOnce } from "../reducers/world.js";
import { settleAmount } from "./amount-rules.js";
import type { WorldPrecondition } from "./checks.js";
import { withoutVersion } from "./events.js";
import { executing } from "./executing.js";
import type { WorldKernelInput, WorldSemanticEvent } from "./input.js";
import { checkWorldInvariants, worldKernel } from "./nested.js";

export function processWorldIdentity(state: WorldState): string {
  return canonicalSerialize([state.tenantId, state.worldId, state.timelineId, state.partitionId]);
}
/**
 * The event a process's command journals from `before`, as the command itself would decide it; a
 * command that would be refused gets the event's shape all the same, for its checks to refuse.
 */
function processEvent(
  before: WorldState,
  { command }: WorldProcess,
  attempted: WorldSemanticEvent,
): WorldSemanticEvent | undefined {
  if (command.type === "resource.transfer")
    return {
      ...attempted,
      type: "resource.transferred",
      payload: withoutVersion(command.payload),
    } as WorldSemanticEvent;
  const settled = settleAmount(before, command.payload);
  return settled.ok ? ({ ...attempted, ...settled.change } as WorldSemanticEvent) : undefined;
}

/** The first precondition a command inside the world's own time fails, if any. */
export function commandRefusal(
  policy: WorldBehaviorPolicy,
  before: WorldState,
  type: ContainmentCommandType,
  payload: unknown,
  attribution?: { readonly effectiveActorId: string },
  work?: Pick<WorldKernelInput, "people" | "buyingWork">,
): Refusal | undefined {
  const world = worldKernel();
  if (!world.ok) return world.error;
  // The outer command already validates the pack archetypes; replay retains its physical state.
  const input = {
    pack: { pack: { policy, archetypes: before.entities.map((entity) => entity.archetypeId) } },
    attribution,
    ...work,
  } as unknown as WorldKernelInput;
  const command = { type, payload } as unknown as ContainmentCommand;
  const subject = { state: before, input, command, payload, versions: {} } as WorldPrecondition;
  for (const check of world.kernel.definition.preconditions.ordered(type)) {
    const name = `${check.name}@${check.version}`;
    try {
      const path = check.check(subject);
      if (path !== undefined) return refusal("precondition-failed", path, name);
    } catch {
      return refusal("check-error", "precondition", name);
    }
  }
  return undefined;
}

function processRefusal(
  policy: WorldBehaviorPolicy,
  before: WorldState,
  { command: { type, payload } }: WorldProcess,
  attempted: WorldSemanticEvent,
  event: WorldSemanticEvent | undefined,
): Refusal | undefined {
  const refused = commandRefusal(policy, before, type, payload, attempted.attribution);
  if (refused !== undefined) return refused;
  if (event === undefined) return refusal("handler-failed", "command");
  try {
    const after = reduceOnce(before, event);
    return checkWorldInvariants(before, after, [event], type, policy);
  } catch {
    return refusal("reducer-failed", "events[0]");
  }
}

export function processCommandId(state: WorldState, processId: string, at: SimTimeMs): CommandId {
  return createDeterministicIdSource({
    commandId: canonicalSerialize([
      state.worldId,
      state.timelineId,
      state.partitionId,
      processId,
      at,
    ]) as CommandId,
    eventIndex: 0,
    randomStream: "world-process",
  }).next("CommandId");
}
export function isProcessCommandEvent(events: readonly WorldEvent[], index: number): boolean {
  const event = events[index];
  if (event?.type === "process.command-attempted") return true;
  const previous = events[index - 1];
  return (
    (event?.type === "resource.transferred" || event?.type === "amount.settled") &&
    previous?.type === "process.command-attempted" &&
    previous.payload.refusal === null &&
    previous.simulationTime === event.simulationTime
  );
}
export function processJournalDisagreement(
  policy: WorldBehaviorPolicy,
  initial: WorldState,
  state: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const mismatch = worldProcessDisagreement(policy, state);
  if (mismatch !== undefined) return mismatch;
  const firstAttempt = events.findIndex((event) => event.type === "process.command-attempted");
  if (policy.processes === undefined)
    return firstAttempt < 0 ? undefined : `events[${firstAttempt}].payload.processId`;
  if (firstAttempt < 0)
    return canonicalSerialize(initial.processes) === canonicalSerialize(state.processes)
      ? undefined
      : "state.processes";
  const cursors = initial.processes?.map((entry) => ({ ...entry }));
  const scope = processWorldIdentity(initial);
  let before: WorldState | undefined =
    executing.processVerdicts === undefined ? initial : undefined;
  const replayed = (count: number) =>
    events.slice(0, count).reduce((prior, each) => reduceOnce(prior, each), initial);
  for (const [index, event] of events.entries()) {
    if (event.type !== "process.command-attempted") {
      if (before !== undefined) before = reduceOnce(before, event);
      continue;
    }
    const process = policy.processes?.find((entry) => entry.id === event.payload.processId);
    const cursor = cursors?.find((entry) => entry.processId === event.payload.processId);
    if (process === undefined || cursor?.nextAt !== event.simulationTime)
      return `events[${index}].payload.processId`;
    const commandId = processCommandId(initial, process.id, event.simulationTime);
    if (
      event.payload.commandId !== commandId ||
      event.attribution.principalId !== process.principalId ||
      event.attribution.effectiveActorId !== `process:${process.id}` ||
      event.attribution.immediateCauseId !== commandId
    )
      return `events[${index}].attribution`;
    const nextAt = nextProcessTime(process, event.simulationTime);
    if (event.payload.nextAt !== nextAt) return `events[${index}].payload.nextAt`;
    cursor.nextAt = nextAt;
    const validated = executing.processVerdicts?.get(commandId);
    // Each native reducer increments revision once, so a matching verdict identifies this prefix.
    // Standalone verification has no cache and independently replays every event.
    let expectedRefusal: Refusal | undefined;
    let expected: Pick<WorldSemanticEvent, "type" | "payload"> | undefined;
    if (
      validated !== undefined &&
      validated.scope === scope &&
      validated.revision === initial.revision + BigInt(index) &&
      validated.at === event.simulationTime &&
      validated.payload === canonicalSerialize(process.command.payload)
    ) {
      expectedRefusal = validated.refusal;
      expected = validated.done;
    } else {
      before ??= replayed(index);
      const at = createWorldState({ ...before, simulationTime: event.simulationTime });
      const done = processEvent(at, process, event);
      expected = done;
      expectedRefusal = processRefusal(policy, at, process, event, done);
    }
    if (canonicalSerialize(event.payload.refusal) !== canonicalSerialize(expectedRefusal ?? null))
      return `events[${index}].payload.refusal`;
    if (event.payload.refusal === null) {
      const done = events[index + 1];
      if (
        done?.type !== expected?.type ||
        done?.simulationTime !== event.simulationTime ||
        canonicalSerialize(done?.payload) !== canonicalSerialize(expected?.payload) ||
        canonicalSerialize(done?.attribution) !== canonicalSerialize(event.attribution)
      )
        return `events[${index + 1}]`;
    }
    if (before !== undefined) before = reduceOnce(before, event);
  }
  if (canonicalSerialize(cursors ?? null) !== canonicalSerialize(state.processes ?? null))
    return "state.processes";
  return undefined;
}
