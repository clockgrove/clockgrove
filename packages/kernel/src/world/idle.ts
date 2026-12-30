import type { SimTimeMs } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { WorldKernelInput } from "./input.js";

/** Private to the executor. A payload cannot grant itself a smaller place. */
export const beforeDeadline = Symbol("beforeDeadline");

// Only the executor can build this projection after checking the owner and all inputs.
export const idleInputs = new WeakMap<
  WorldKernelInput,
  { named: readonly string[]; count: number }
>();

/** A refused crossing waits for traffic from the other place. Local blocks retry on time. */
export function roundDeadline(cursor: NonNullable<WorldState["residentRounds"]>[number]) {
  return cursor.waitForPlaceId === undefined ? (cursor.retryAt ?? cursor.nextAt) : null;
}

export interface ResidentDeadline {
  readonly at: SimTimeMs;
  readonly reserve: number;
}

interface Window extends ResidentDeadline {
  readonly state: WorldState;
  readonly pack: WorldKernelInput["pack"]["pack"];
  readonly schedules: WorldKernelInput["schedules"];
  readonly rounds: NonNullable<WorldKernelInput["search"]>["map"]["residentRounds"];
  readonly planBeliefs: WorldKernelInput["planBeliefs"];
  readonly learned: WorldKernelInput["learnedCognition"];
}

// One prediction per live owner. An undo, other act or replacement queue misses by identity.
const windows = new WeakMap<object, Window>();

export function rememberDeadline(
  owner: object,
  state: WorldState,
  input: WorldKernelInput,
  schedules: WorldKernelInput["schedules"],
  deadline: ResidentDeadline,
) {
  windows.set(owner, {
    ...deadline,
    state,
    pack: input.pack.pack,
    schedules,
    rounds: input.search?.map.residentRounds,
    planBeliefs: input.planBeliefs,
    learned: input.learnedCognition,
  });
}

export function idleWindow(owner: object, input: WorldKernelInput): ResidentDeadline | undefined {
  const window = windows.get(owner);
  if (
    !window ||
    input?.input?.kind !== "command" ||
    input.input.command?.type !== "world.advance" ||
    input.partition?.state !== window.state ||
    input.search?.map.residentRounds !== window.rounds ||
    input.schedules !== window.schedules ||
    input.planBeliefs !== window.planBeliefs ||
    input.learnedCognition !== window.learned ||
    input.pack?.pack !== window.pack ||
    input.continuation !== undefined ||
    input.byCharacter
  )
    return;
  const payload = input.input.command.payload;
  if (
    payload?.schemaVersion !== 1 ||
    payload.lazy !== true ||
    typeof payload.targetTime !== "bigint" ||
    payload.targetTime >= window.at ||
    payload.targetTime < window.state.simulationTime ||
    !Number.isSafeInteger(payload.maxEvents)
  )
    return;
  // Reserve the finalization budget and every possible phase and weather event. A stopped
  // call needs the identity of the entire queue and always takes the ordinary path.
  return enoughEvents(
    window.pack,
    window.state,
    payload.targetTime,
    payload.maxEvents,
    window.reserve,
  )
    ? window
    : undefined;
}

export function enoughEvents(
  pack: Window["pack"],
  state: WorldState,
  target: SimTimeMs,
  max: number,
  reserve: number,
) {
  const env = pack.policy.environment;
  if (!env) return max >= reserve;
  const duration = target - state.simulationTime;
  const days = env.dayLengthMs ? duration / env.dayLengthMs + 1n : 0n;
  const weatherLength = env.weatherSegments?.reduce((sum, segment) => sum + segment.durationMs, 0n);
  const cycles = weatherLength ? duration / weatherLength + 1n : 0n;
  return (
    BigInt(max - reserve) >=
    days * BigInt(env.phases?.length ?? 0) + cycles * BigInt(env.weatherSegments?.length ?? 0)
  );
}
