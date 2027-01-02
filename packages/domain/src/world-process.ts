// package-export: *

import {
  type CommandId,
  decodeOpaqueId,
  type PrincipalId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import {
  CONTAINMENT_PAYLOAD_SCHEMAS,
  type ContainmentPayload,
} from "./commands/containment-commands.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import { type Attempt, stopAtFirst, together } from "./faults.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

/** A declared off-screen principal performs an ordinary inventory command, or takes a rule's turn, on a fixed cadence. */
export interface WorldProcess {
  readonly id: string;
  readonly principalId: PrincipalId;
  readonly firstAtMs: bigint;
  readonly periodMs: bigint;
  readonly command: WorldProcessCommand;
}
/** What a process may do: move an amount, or take a turn of a rule that makes or uses one up. */
export const PROCESS_COMMAND_TYPES = Object.freeze(["resource.transfer", "amount.settle"] as const);
export type WorldProcessCommand = {
  [T in (typeof PROCESS_COMMAND_TYPES)[number]]: Readonly<{
    type: T;
    payload: ContainmentPayload<T>;
  }>;
}[(typeof PROCESS_COMMAND_TYPES)[number]];
/** Reads a process's command; `bad` is given the path of what is wrong with it. */
export function parseProcessCommand(
  { type, payload }: { readonly type?: unknown; readonly payload?: unknown },
  bad: (path: "type" | "payload") => never,
): WorldProcessCommand {
  const known = PROCESS_COMMAND_TYPES.find((each) => each === type) ?? bad("type");
  const parsed = CONTAINMENT_PAYLOAD_SCHEMAS[known].safeParse(payload);
  if (!parsed.success) return bad("payload");
  return { type: known, payload: parsed.data } as WorldProcessCommand;
}
export interface WorldProcessState {
  readonly processId: string;
  /** Null only when the next occurrence would exceed the simulation-time range. */
  readonly nextAt: SimTimeMs | null;
}
export interface ProcessCommandEventData {
  readonly type: "process.command-attempted";
  readonly payload: Readonly<{
    processId: string;
    commandId: CommandId;
    nextAt: SimTimeMs | null;
    refusal: Readonly<{ code: string; path: string; check?: string }> | null;
  }>;
}
// Existing simulation-time range and ecology duration range; processes share these bounds.
const MAX_TIME = (1n << 63n) - 1n;
const MAX_DURATION = 1n << 53n;
function bad(path: string): never {
  throw new EnvironmentValidationError(path, "invalid declared process");
}
function record(
  value: unknown,
  keys: readonly string[],
  path: string,
  attempt: Attempt = stopAtFirst,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) bad(path);
  const raw = value as Record<string, unknown>;
  const wrong = [
    ...Object.keys(raw).filter((key) => !keys.includes(key)),
    ...keys.filter((key) => !Object.hasOwn(raw, key)),
  ];
  // The record is named as it always was, then each of its fields at fault.
  if (wrong.length > 0) attempt(() => bad(path));
  for (const key of wrong) attempt(() => bad(`${path}.${key}`));
  return raw;
}
// Decision: use the existing command object-id text bound for process ids.
function name(value: unknown, path: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value
  )
    bad(path);
}
// Decision: at most 64 processes, matching each ecology policy list, bounds per-instant work.
export function validateWorldProcesses(value: unknown): asserts value is readonly WorldProcess[] {
  if (!Array.isArray(value) || value.length > 64) bad("policy.processes");
  const ids = new Set<string>();
  together<void>((attempt) => {
    value.forEach((candidate, i) => attempt(() => checkProcess(candidate, i, ids)));
  });
}
function checkProcess(candidate: unknown, i: number, ids: Set<string>): void {
  together<void>((attempt) => {
    const path = `policy.processes[${i}]`;
    const fields = ["id", "principalId", "firstAtMs", "periodMs", "command"];
    const raw = record(candidate, fields, path, attempt);
    attempt(() => {
      name(raw.id, `${path}.id`);
      if (ids.has(raw.id as string)) bad(`${path}.id`);
      ids.add(raw.id as string);
    });
    try {
      decodeOpaqueId(raw.principalId, "PrincipalId");
    } catch {
      attempt(() => bad(`${path}.principalId`));
    }
    for (const key of ["firstAtMs", "periodMs"] as const)
      if (typeof raw[key] !== "bigint" || raw[key] <= 0n || raw[key] > MAX_DURATION)
        attempt(() => bad(`${path}.${key}`));
    const command = record(raw.command, ["type", "payload"], `${path}.command`, attempt);
    parseProcessCommand(command, (at) => bad(`${path}.command.${at}`));
  });
}
export function validateWorldProcessState(
  value: unknown,
): asserts value is readonly WorldProcessState[] {
  if (!Array.isArray(value) || value.length > 64) bad("state.processes");
  const ids = new Set<string>();
  value.forEach((candidate, i) => {
    const path = `state.processes[${i}]`;
    const raw = record(candidate, ["processId", "nextAt"], path);
    name(raw.processId, `${path}.processId`);
    if (ids.has(raw.processId as string)) bad(`${path}.processId`);
    ids.add(raw.processId as string);
    if (
      raw.nextAt !== null &&
      (typeof raw.nextAt !== "bigint" || raw.nextAt < 0n || raw.nextAt > MAX_TIME)
    )
      bad(`${path}.nextAt`);
  });
}
export function nextProcessTime(process: WorldProcess, after: bigint): SimTimeMs | null {
  const time = after + process.periodMs;
  return time > MAX_TIME ? null : (time as SimTimeMs);
}
/** No occurrences precede world birth, including worlds whose clock epoch is nonzero. */
export function initialWorldProcesses(
  processes: readonly WorldProcess[],
  epoch: SimTimeMs,
): readonly WorldProcessState[] {
  return processes.map((process) => {
    const elapsed = epoch - process.firstAtMs;
    const next =
      elapsed <= 0n
        ? process.firstAtMs
        : process.firstAtMs +
          ((elapsed + process.periodMs - 1n) / process.periodMs) * process.periodMs;
    return { processId: process.id, nextAt: next > MAX_TIME ? null : (next as SimTimeMs) };
  });
}
export function worldProcessDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  if (policy.processes === undefined)
    return state.processes === undefined ? undefined : "state.processes";
  if (state.processes?.length !== policy.processes.length) return "state.processes";
  for (const [i, process] of policy.processes.entries()) {
    const entry = state.processes[i]!;
    if (entry.processId !== process.id) return `state.processes[${i}].processId`;
    const time = entry.nextAt;
    if (
      time !== null &&
      (time < state.simulationTime ||
        time < process.firstAtMs ||
        (time - process.firstAtMs) % process.periodMs !== 0n)
    )
      return `state.processes[${i}].nextAt`;
    if (time === null && state.simulationTime <= MAX_TIME - process.periodMs)
      return `state.processes[${i}].nextAt`;
  }
  return undefined;
}
