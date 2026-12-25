import type { ObjectId, SimTimeMs, SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";

/** What the world itself does for the promisor at the deadline: they go, with what they carry. */
export interface PromisedTask {
  readonly kind: "go";
  readonly spaceId: SpaceId;
  readonly frameId: SpatialFrameId;
  /** The things the promisor holds, each with everything inside it. */
  readonly carried: readonly ObjectId[];
}

/** Pending commitments only; terminal outcomes remain in the world journal. */
export interface WorldPromise {
  readonly promiseId: string;
  readonly promisorId: ObjectId;
  /** An actor of the world; with a `task`, the persona of the visitor who asked. */
  readonly recipientId: ObjectId;
  readonly text: string;
  readonly createdAt: SimTimeMs;
  readonly deadline: SimTimeMs;
  /** Absent, the promisor keeps or breaks their word; present, it is kept at the deadline. */
  readonly task?: PromisedTask;
}
export type PromiseEventData = {
  [T in
    | "social.promised"
    | "social.promise-kept"
    | "social.promise-broken"
    | "social.promise-expired"]: Readonly<{ type: T; payload: WorldPromise }>;
}["social.promised" | "social.promise-kept" | "social.promise-broken" | "social.promise-expired"];

export function validateWorldPromises(
  value: unknown,
  simulationTime?: SimTimeMs,
): asserts value is readonly WorldPromise[] {
  const fail = (path: string): never => {
    throw new DomainValidationError(path, "invalid promise");
  };
  if (!Array.isArray(value)) fail("state.promises");
  const ids = new Set<string>();
  for (const [index, item] of (value as unknown[]).entries()) {
    validateWorldPromise(item, index, simulationTime);
    if (ids.has(item.promiseId)) fail(`state.promises[${index}].promiseId`);
    ids.add(item.promiseId);
  }
}

export function validateWorldPromise(
  item: unknown,
  index: number,
  simulationTime?: SimTimeMs,
): asserts item is WorldPromise {
  const fail = (path: string): never => {
    throw new DomainValidationError(path, "invalid promise");
  };
  const at = `state.promises[${index}]`;
  if (typeof item !== "object" || item === null || Array.isArray(item)) fail(at);
  const p = item as Record<string, unknown>;
  const { task, ...rest } = p;
  if (
    Object.keys(rest).sort().join(",") !==
    "createdAt,deadline,promiseId,promisorId,recipientId,text"
  )
    fail(at);
  if (Object.hasOwn(p, "task") && !isPromisedTask(task)) fail(`${at}.task`);
  for (const key of ["promiseId", "promisorId", "recipientId", "text"]) {
    const text = p[key];
    if (
      typeof text !== "string" ||
      !text.length ||
      text.trim() !== text ||
      text.includes("\u0000") ||
      !text.isWellFormed()
    )
      fail(`${at}.${key}`);
  }
  if ((p.text as string).length > 512 || p.promisorId === p.recipientId) fail(at);
  if (
    typeof p.createdAt !== "bigint" ||
    p.createdAt < 0n ||
    typeof p.deadline !== "bigint" ||
    p.deadline <= p.createdAt ||
    p.deadline > (1n << 63n) - 1n ||
    (simulationTime !== undefined && (p.createdAt > simulationTime || p.deadline < simulationTime))
  )
    fail(`${at}.deadline`);
}

const named = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function isPromisedTask(value: unknown): value is PromisedTask {
  if (typeof value !== "object" || value === null) return false;
  const task = value as Record<string, unknown>;
  return (
    Object.keys(task).sort().join(",") === "carried,frameId,kind,spaceId" &&
    task.kind === "go" &&
    named(task.spaceId) &&
    named(task.frameId) &&
    Array.isArray(task.carried) &&
    task.carried.every(named) &&
    new Set(task.carried).size === task.carried.length
  );
}

/** Whether `payload` is the pending `promise` itself. */
export function samePromise(promise: WorldPromise, payload: WorldPromise): boolean {
  const told = ({ task, ...words }: WorldPromise) =>
    JSON.stringify([
      ...Object.entries(words)
        .map(([key, value]) => [key, String(value)])
        .sort(),
      task && [task.kind, task.spaceId, task.frameId, ...task.carried],
    ]);
  return told(promise) === told(payload);
}

/** Who and what a promised task moves. */
export const taskBodies = ({ promisorId, task }: WorldPromise): readonly ObjectId[] => [
  promisorId,
  ...(task?.carried ?? []),
];
