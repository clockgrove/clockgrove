// test-tier: 0
// test-seconds: 0
// test-claim: Round-trips every canonical node tag, and a graph rebuild keeps to its pages

import { canonicalSerialize } from "@clockgrove/kernel";
import { expect, it } from "vitest";

import { decodeCanonicalNode, encodeCanonicalNode, rebuildWorldGraph } from "../src/index.js";

it("round-trips every canonical node tag and matches the kernel encoding exactly", () => {
  const value = { b: [1, "x", null, true], a: 10n, m: new Map([["k", 2]]), s: new Set([3]) };
  const node = encodeCanonicalNode(value);
  expect(JSON.stringify(node)).toBe(
    '["record",[["a",["bigint","10"]],["b",["array",[["integer","1"],["string","x"],["null"],["boolean",true]]]],["m",["map",[[["string","k"],["integer","2"]]]]],["s",["set",[["integer","3"]]]]]]',
  );
  expect(canonicalSerialize(decodeCanonicalNode(node))).toBe(canonicalSerialize(value));
});

it("bounds a graph rebuild by its pages, also where an undo took events back", async () => {
  const run = async (at: Record<string, string>) => {
    const readPartition = async (_: unknown, { from, to }: { from: bigint; to: bigint }) =>
      Array.from({ length: Number(to - from) + 1 }, (_, index) => from + BigInt(index))
        .filter((position) => position < 500n || position > 519n)
        .map((partitionSequence) => ({ partitionSequence, simulationTime: 0n, commandId: "act" }));
    const scope = { partitions: Object.keys(at).map((partitionId) => ({ partitionId })) } as never;
    const ports = { events: { readPartition, partitionHead: async () => 2_010n } } as never;
    const options = { cursor: at, maxPages: 1 };
    const { cursor, done } = await rebuildWorldGraph({} as never, scope, ports, options);
    return [cursor, done];
  };
  expect(await run({ a: "2" })).toEqual([{ a: "2002" }, false]);
  expect(await run({ a: "2002" })).toEqual([{ a: "2011" }, true]);
  // Two places get two pages between them, as either may hold what comes next.
  expect(await run({ a: "2", b: "2" })).toEqual([{ a: "2011", b: "2" }, false]);
});
