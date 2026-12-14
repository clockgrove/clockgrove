import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";

/** Pending commitments only; terminal outcomes remain in the world journal. */
export interface WorldPromise {
  readonly promiseId: string;
  readonly promisorId: ObjectId;
  readonly recipientId: ObjectId;
  readonly text: string;
  readonly createdAt: SimTimeMs;
  readonly deadline: SimTimeMs;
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
    const at = `state.promises[${index}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) fail(at);
    const p = item as Record<string, unknown>;
    if (
      Object.keys(p).sort().join(",") !== "createdAt,deadline,promiseId,promisorId,recipientId,text"
    )
      fail(at);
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
      p.deadline > (1n << 63n) - 1n
    )
      fail(`${at}.deadline`);
    if (
      simulationTime !== undefined &&
      (p.createdAt > simulationTime || p.deadline < simulationTime)
    )
      fail(`${at}.deadline`);
    if (ids.has(p.promiseId as string)) fail(`${at}.promiseId`);
    ids.add(p.promiseId as string);
  }
}
