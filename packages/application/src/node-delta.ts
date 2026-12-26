import { type CanonicalNode, CanonicalNodeError } from "@clockgrove/contracts";

/**
 * How one canonical node differs from another, as steps over its items in order. What follows the
 * last step is kept. JSON holds it exactly, since a node holds only arrays, strings and booleans.
 *
 * - `n` keeps the next n items, and `-n` drops them.
 * - `[0, ...items]` puts these items here.
 * - `[1, ...steps]` changes the next item, itself a list, by these steps.
 */
export type NodeDelta = readonly NodeStep[];
type NodeStep = number | readonly [0, ...unknown[]] | readonly [1, ...unknown[]];

/**
 * How far past an item that differs the same item is looked for, when one was put in or taken out.
 * Decision: 16, more than one act adds to a collection. A longer run is still written exactly.
 */
const LOOKAHEAD = 16;

const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/** Nodes that share their unchanged parts (`encodeSharedCanonicalNode`) are compared at once there. */
function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!isList(left) || !isList(right) || left.length !== right.length) return false;
  return left.every((item, index) => same(item, right[index]));
}

/** Whether both hold a list and are the same kind of node, or the same named field of a record. */
const nests = (left: unknown, right: unknown): boolean =>
  isList(left) &&
  isList(right) &&
  isList(left.at(-1)) &&
  isList(right.at(-1)) &&
  (typeof left[0] !== "string" || left[0] === right[0]);

/** The steps that make `after` of `before`. */
export function nodeDelta(before: CanonicalNode, after: CanonicalNode): NodeDelta {
  const steps: NodeStep[] = [];
  let kept = 0;
  let dropped = 0;
  let put: unknown[] = [];
  const settle = () => {
    if (kept > 0) steps.push(kept);
    if (dropped > 0) steps.push(-dropped);
    if (put.length > 0) steps.push([0, ...put]);
    kept = 0;
    dropped = 0;
    put = [];
  };
  let from = 0;
  let to = 0;
  while (from < before.length || to < after.length) {
    if (from === before.length) {
      if (kept > 0) settle();
      put.push(...after.slice(to));
      break;
    }
    if (to < after.length && same(before[from], after[to])) {
      if (dropped > 0 || put.length > 0) settle();
      kept += 1;
      from += 1;
      to += 1;
      continue;
    }
    if (kept > 0) settle();
    if (to === after.length) {
      dropped += before.length - from;
      break;
    }
    const [taken, added] = before.length === after.length ? [0, 0] : gap(before, from, after, to);
    if (taken > 0 || added > 0) {
      dropped += taken;
      put.push(...after.slice(to, to + added));
      from += taken;
      to += added;
      continue;
    }
    if (nests(before[from], after[to])) {
      settle();
      steps.push([1, ...nodeDelta(before[from] as CanonicalNode, after[to] as CanonicalNode)]);
    } else {
      dropped += 1;
      put.push(after[to]);
    }
    from += 1;
    to += 1;
  }
  // What is only kept to the end needs no step.
  if (dropped > 0 || put.length > 0) settle();
  return steps;
}

/** How many items were taken out of `before`, or put into `after`, until the two agree again. */
function gap(
  before: CanonicalNode,
  from: number,
  after: CanonicalNode,
  to: number,
): readonly [taken: number, added: number] {
  for (let ahead = 1; ahead <= LOOKAHEAD; ahead += 1) {
    if (to + ahead < after.length && same(before[from], after[to + ahead])) return [0, ahead];
    if (from + ahead < before.length && same(before[from + ahead], after[to])) return [ahead, 0];
  }
  return [0, 0];
}

/** What `delta` makes of `before`: `applyNodeDelta(a, nodeDelta(a, b))` is `b`. */
export function applyNodeDelta(before: CanonicalNode, delta: unknown): CanonicalNode {
  if (!isList(delta)) throw new CanonicalNodeError("malformed node delta");
  const after: unknown[] = [];
  let from = 0;
  const take = (count: number): readonly unknown[] => {
    if (!Number.isSafeInteger(count) || count < 1 || from + count > before.length)
      throw new CanonicalNodeError("node delta does not fit its node");
    from += count;
    return before.slice(from - count, from);
  };
  for (const step of delta as readonly unknown[]) {
    if (typeof step === "number") {
      const items = take(Math.abs(step));
      if (step > 0) for (const item of items) after.push(item);
    } else if (isList(step) && step[0] === 0) {
      for (const item of step.slice(1)) after.push(item);
    } else if (isList(step) && step[0] === 1) {
      const [item] = take(1);
      if (!isList(item)) throw new CanonicalNodeError("node delta does not fit its node");
      after.push(applyNodeDelta(item, step.slice(1)));
    } else throw new CanonicalNodeError("malformed node delta");
  }
  for (const item of before.slice(from)) after.push(item);
  return after;
}
