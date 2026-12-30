// package-export: *

import type { ObjectId, SimTimeMs, SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";
import { findEntity } from "./entity-list.js";
import { relocated, withContents } from "./relocation.js";
import type { WorldEntity, WorldState } from "./world.js";

/** What the world itself does for the promisor at the deadline: they go, with what they carry. */
export interface PromisedTask {
  readonly kind: "go";
  /** The accepted way for a named walk. A destination alone leaves the way open. */
  readonly exit?: string;
  readonly spaceId: SpaceId;
  readonly frameId: SpatialFrameId;
  /** The things the promisor holds. */
  readonly carried: readonly ObjectId[];
  /** All that was inside any of those who go or what they hold, when promised: no more may go. */
  readonly inside: readonly ObjectId[];
  /** Who was on a lead among `carried`, with what each holds. They go only if still on it. */
  readonly led: readonly { readonly objectId: ObjectId; readonly carried: readonly ObjectId[] }[];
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
    | "social.promise-expired"]: Readonly<{ type: T; payload: WorldPromise }> &
    (T extends "social.promise-kept"
      ? { readonly tracks?: readonly import("./footprints.js").Track[] }
      : {});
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

const namesOnce = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(named) && new Set(value).size === value.length;

function isPromisedTask(value: unknown): value is PromisedTask {
  if (typeof value !== "object" || value === null) return false;
  const task = value as Record<string, unknown>;
  return (
    Object.keys(task)
      .filter((key) => key !== "exit")
      .sort()
      .join(",") === "carried,frameId,inside,kind,led,spaceId" &&
    (!Object.hasOwn(task, "exit") || named(task.exit)) &&
    task.kind === "go" &&
    named(task.spaceId) &&
    named(task.frameId) &&
    namesOnce(task.carried) &&
    namesOnce(task.inside) &&
    Array.isArray(task.led) &&
    task.led.every(
      (each) =>
        typeof each === "object" &&
        each !== null &&
        Object.keys(each).sort().join(",") === "carried,objectId" &&
        named(each.objectId) &&
        namesOnce(each.carried),
    ) &&
    namesOnce(task.led.map(({ objectId }) => objectId))
  );
}

/** Whether `payload` is the pending `promise` itself. */
export function samePromise(promise: WorldPromise, payload: WorldPromise): boolean {
  const told = ({ task, ...words }: WorldPromise) =>
    JSON.stringify([
      ...Object.entries(words)
        .map(([key, value]) => [key, String(value)])
        .sort(),
      task && [
        task.kind,
        task.exit,
        task.spaceId,
        task.frameId,
        task.carried,
        task.inside,
        task.led.map(({ objectId, carried }) => [objectId, carried]),
      ],
    ]);
  return told(promise) === told(payload);
}

/** Everyone and everything a promised task names, whether or not it still moves them. */
export const taskThings = ({ promisorId, task }: WorldPromise): readonly ObjectId[] => [
  promisorId,
  ...(task?.carried ?? []),
  ...(task?.inside ?? []),
  ...(task?.led ?? []).flatMap(({ objectId, carried }) => [objectId, ...carried]),
];

/** Those of a promised task still on the promisor's lead, in the same room. */
function followers({ promisorId, task }: WorldPromise, entities: readonly WorldEntity[]) {
  if (!task?.led.length) return [];
  const spaceId = findEntity(entities, promisorId)?.spaceId;
  return task.led.filter((each) => {
    const body = findEntity(entities, each.objectId);
    const lead = body?.useCondition?.lead;
    return (
      lead !== undefined &&
      task.carried.some((id) => id === lead) &&
      body?.spaceId === spaceId &&
      (!body?.lifecycle || body.lifecycle.status === "active")
    );
  });
}

/** Who and what a promised task moves as things stand: one let off the lead since stays. */
export const taskBodies = (
  promise: WorldPromise,
  entities: readonly WorldEntity[],
): readonly ObjectId[] => [
  promise.promisorId,
  ...(promise.task?.carried ?? []),
  ...followers(promise, entities).flatMap(({ objectId, carried }) => [objectId, ...carried]),
];

/** The promise to go somewhere that `id` made, or that will take it along, if one is pending. */
export const pendingTaskOf = (
  { promises = [], entities }: Pick<WorldState, "promises" | "entities">,
  id: string,
): WorldPromise | undefined =>
  promises.find(
    (promise) => promise.task && taskBodies(promise, entities).some((body) => body === id),
  );

/**
 * The entities once a promised task is done, or undefined when it no longer can be: they cannot go,
 * or something put in them since, which nobody judged fit to leave, would go too.
 */
export function taskDone(
  state: Pick<WorldState, "entities" | "spatialFrames">,
  promise: WorldPromise,
): readonly WorldEntity[] | undefined {
  if (!promise.task) return undefined;
  const bodies = taskBodies(promise, state.entities);
  const judged = new Set<string>(taskThings(promise));
  for (const id of withContents(state.entities, bodies)) if (!judged.has(id)) return undefined;
  return relocated(state, bodies, promise.task);
}

/** A pending promise was made by `time` and is not past its deadline. */
export function validatePromisesAt(promises: readonly WorldPromise[], time: SimTimeMs): void {
  for (const [index, promise] of promises.entries())
    if (promise.createdAt > time || promise.deadline < time)
      throw new DomainValidationError(`state.promises[${index}].deadline`, "invalid promise");
}
