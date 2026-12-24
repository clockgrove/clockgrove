// test-tier: 0
// test-seconds: 1
// test-claim: A row store's running fingerprint matches one computed from scratch after random acts
//   and undos, is order-free, changes with any one value, and an act hashes only the rows it writes

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalBytes, fingerprintOfRows, RowStore } from "../src/index.js";

type Rows = Map<string, unknown>;
const address = (table: string, key: string) => `${table}\u0000${key}`;

/** The expected fingerprint, computed apart from the store: node SHA-256 and a BigInt sum. */
function expectedFingerprint(rows: Rows): string {
  let sum = 0n;
  for (const [at, value] of rows) {
    const [table, key] = at.split("\u0000");
    const digest = createHash("sha256")
      .update(canonicalBytes([table, key, value]))
      .digest("hex");
    sum += BigInt(`0x${digest}`);
  }
  return (sum % (1n << 256n)).toString(16).padStart(64, "0");
}

function random(seed: number) {
  let state = seed >>> 0;
  return (below: number): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state % below;
  };
}

const TABLES = ["thing", "plant", "header"] as const;
const value = (next: (below: number) => number) => ({
  place: `room-${next(7)}`,
  count: next(1000),
  weight: BigInt(next(1_000_000)),
  tags: Array.from({ length: next(3) }, () => `tag-${next(5)}`),
});

const rowDigestOf = (rows: Map<string, unknown>, at: string) =>
  rows.has(at) ? fingerprintOfRows([["row", at, rows.get(at)]]) : undefined;

describe("the row store's running fingerprint", () => {
  it("agrees with a fingerprint from scratch after a long random run of acts and undos", () => {
    const next = random(1964);
    const mirror: Rows = new Map();
    for (let index = 0; index < 200; index += 1)
      mirror.set(address(TABLES[index % 3]!, `k${index}`), value(next));
    const store = RowStore.from(
      [...mirror].map(([at, row]) => [...(at.split("\u0000") as [string, string]), row] as const),
    );
    expect(store.fingerprint).toBe(expectedFingerprint(mirror));
    for (let act = 0; act < 3000; act += 1) {
      const transaction = store.begin();
      const staged = new Map(mirror);
      for (let touch = 1 + next(4); touch > 0; touch -= 1) {
        const table = TABLES[next(3)]!;
        const key = `k${next(260)}`;
        expect(transaction.read(table, key)).toEqual(staged.get(address(table, key)));
        const change = next(5) === 0 ? undefined : value(next);
        transaction.write(table, key, change);
        if (change === undefined) staged.delete(address(table, key));
        else staged.set(address(table, key), change);
      }
      if (next(5) === 0) transaction.rollback();
      else {
        transaction.commit();
        mirror.clear();
        for (const [at, row] of staged) mirror.set(at, row);
      }
      if (act % 500 === 499) expect(store.fingerprint).toBe(expectedFingerprint(mirror));
    }
    expect(store.size).toBe(mirror.size);
    expect(fingerprintOfRows(store.rows())).toBe(store.fingerprint);
    expect(store.fingerprint).toBe(expectedFingerprint(mirror));
  });

  it("is the same for the same content however it was reached, and changes with any one value", () => {
    const rows = [
      ["thing", "lamp", { place: "hall", lit: true, fuel: 40n }],
      ["thing", "chest", { place: "hall", holds: ["coin", "map"] }],
      ["plant", "fern", { growth: 3, wet: 12 }],
    ] as const;
    const forward = RowStore.from(rows);
    const backward = RowStore.from([...rows].reverse());
    const built = RowStore.from([]);
    let transaction = built.begin();
    transaction.write("plant", "fern", { growth: 9, wet: 0 });
    transaction.write("thing", "stray", { place: "yard" });
    transaction.commit();
    transaction = built.begin();
    for (const [table, key, row] of rows) transaction.write(table, key, row);
    transaction.write("thing", "stray", undefined);
    transaction.commit();
    expect(backward.fingerprint).toBe(forward.fingerprint);
    expect(built.fingerprint).toBe(forward.fingerprint);

    const changes = [
      ["thing", "lamp", { place: "hall", lit: false, fuel: 40n }],
      ["thing", "lamp", { place: "hall", lit: true, fuel: 41n }],
      ["thing", "lamp", { place: "hal", lit: true, fuel: 40n }],
      ["thing", "chest", { place: "hall", holds: ["map", "coin"] }],
      ["thing", "chest", { place: "hall", holds: ["coin", "map"], open: true }],
      ["plant", "fern", { growth: 3, wet: 13 }],
      ["plant", "fern", { growth: "3", wet: 12 }],
      ["thing", "fern", { growth: 3, wet: 12 }],
    ] as const;
    const seen = new Set([forward.fingerprint]);
    for (const [table, key, row] of changes) {
      const changed = RowStore.from(rows);
      const edit = changed.begin();
      if (table === "thing" && key === "fern") edit.write("plant", "fern", undefined);
      edit.write(table, key, row);
      edit.commit();
      seen.add(changed.fingerprint);
    }
    expect(seen.size).toBe(changes.length + 1);
  });

  it("reports what an act read and changed, hashes none of what it undoes, and undoes it", () => {
    const steps = [128, 12_800].map((size) => {
      const store = RowStore.from(
        Array.from({ length: size }, (_, index) => ["thing", `t${index}`, { at: index }] as const),
      );
      const before = store.fingerprint;
      const start = store.steps();
      const transaction = store.begin();
      transaction.read("thing", "t2");
      transaction.read("thing", "t10");
      transaction.write("thing", "t10", { at: 10 });
      transaction.write("thing", "t1", { at: -1 });
      transaction.write("thing", "new", { at: 0 });
      expect(transaction.rollback()).toEqual({
        reads: [
          ["thing", "t10"],
          ["thing", "t2"],
        ],
        writes: [
          ["thing", "new"],
          ["thing", "t1"],
        ],
      });
      expect(store.fingerprint).toBe(before);
      expect(store.size).toBe(size);
      const end = store.steps();
      return {
        reads: end.reads - start.reads,
        writes: end.writes - start.writes,
        hashed: end.hashed - start.hashed,
        restored: end.restored - start.restored,
      };
    });
    expect(steps).toEqual([
      { reads: 2, writes: 3, hashed: 1, restored: 3 },
      { reads: 2, writes: 3, hashed: 1, restored: 3 },
    ]);
  });

  it("keeps a table and a key apart even when either holds a NUL", () => {
    const first = ["surface", "lamp\u0000heat"] as const;
    const second = ["surface\u0000lamp", "heat"] as const;
    const store = RowStore.from([
      [...first, 1],
      [...second, 2],
    ]);
    const before = store.fingerprint;
    const act = store.begin();
    act.read(...first);
    act.read(...second);
    act.write(...first, 10);
    act.write(...second, 20);
    expect(act.commit()).toEqual({ reads: [first, second], writes: [first, second] });

    const undo = store.begin();
    undo.write(...first, 1);
    undo.write(...second, 2);
    undo.rollback();
    expect([...store.rows()]).toEqual([
      [...first, 10],
      [...second, 20],
    ]);
    const back = store.begin();
    back.write(...first, 1);
    back.write(...second, 2);
    back.commit();
    expect(store.fingerprint).toBe(before);
  });
});

it("holds put back acts that were kept, nested, and list the rows that differ, over a random run", () => {
  const next = random(2_000);
  const seen = new Map<string, unknown>();
  const store = RowStore.from(
    Array.from({ length: 40 }, (_, index) => ["thing", `k${index}`, value(next)] as const),
    (table, key, _before, after) =>
      after === undefined ? seen.delete(address(table, key)) : seen.set(address(table, key), after),
  );
  const rowsNow = () => new Map([...store.rows()].map(([t, k, row]) => [address(t, k), row]));
  const act = () => {
    const transaction = store.begin();
    for (let touch = 1 + next(3); touch > 0; touch -= 1)
      transaction.write("thing", `k${next(50)}`, next(4) === 0 ? undefined : value(next));
    if (next(4) === 0) transaction.rollback();
    else transaction.commit();
  };
  const run = (depth: number) => {
    const before = rowsNow();
    const { fingerprint } = store;
    const hold = store.hold();
    for (let step = next(5); step >= 0; step -= 1) {
      if (depth > 0 && next(3) === 0) run(depth - 1);
      else act();
    }
    const now = rowsNow();
    const differs = [...new Set([...before.keys(), ...now.keys()])]
      .filter((at) => rowDigestOf(before, at) !== rowDigestOf(now, at))
      .sort();
    expect(hold.changes().map(({ table, key }) => address(table, key))).toEqual(differs);
    if (next(2) === 0) hold.keep();
    else {
      hold.undo();
      expect(rowsNow()).toEqual(before);
      expect(store.fingerprint).toBe(fingerprint);
    }
    expect(seen).toEqual(rowsNow());
    expect(fingerprintOfRows(store.rows())).toBe(store.fingerprint);
  };
  for (let round = 0; round < 60; round += 1) run(3);

  // A fork holds the same rows and goes its own way.
  const { fingerprint } = store;
  const fork = store.fork();
  expect(fork.fingerprint).toBe(fingerprint);
  const transaction = fork.begin();
  transaction.write("thing", "only-here", 1);
  transaction.commit();
  expect([store.fingerprint, store.value("thing", "only-here")]).toEqual([fingerprint, undefined]);
  const outer = store.hold();
  store.hold();
  expect(() => outer.keep()).toThrow("innermost first");
});

it("a write whose observer throws is put back by a rollback, and reported", () => {
  let fail = false;
  const store = RowStore.from([["t", "a", 1]], () => {
    if (fail) throw new Error("observer");
  });
  const before = store.fingerprint;
  const transaction = store.begin();
  fail = true;
  expect(() => transaction.write("t", "a", 2)).toThrow("observer");
  fail = false;
  expect(transaction.rollback().writes).toEqual([["t", "a"]]);
  expect(store.fingerprint).toBe(before);
  const check = store.begin();
  expect(check.read("t", "a")).toBe(1);
  check.rollback();
});
