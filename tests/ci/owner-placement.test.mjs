// test-tier: 0
// test-seconds: 1
// test-claim: The owner-placement comparison names the way that brings new owners nearer the database,
//   from each one's data center and round trip, and one setting picks that way

import { expect, it } from "vitest";
import { ownerLocationHint } from "../../apps/runtime/src/owner-creation.ts";
import { compareOwnerPlacement } from "../../scripts/ci/owner-placement.mjs";

/**
 * A fake Cloudflare: an owner asked for with a hint lands in `hinted`, by turns, any other beside its
 * caller in Portland. The Worker creates each as it does on staging: `ownerLocationHint` with the
 * way as its setting.
 */
function cloudflare(hinted, beside = ["PDX", 3.24]) {
  let next = 0;
  const asked = [];
  return {
    asked,
    probe: async (way) => {
      if (way === "caller") return { databaseRoundTripMs: 2.04 };
      const env = { DURABLE_OBJECT_LOCATION_HINT: "wnam", OWNER_CREATION: way };
      const hint = ownerLocationHint(env, true);
      asked.push(hint);
      const at = hint === undefined ? beside : hinted[next++ % hinted.length];
      if (at instanceof Error) throw at;
      return { colo: at[0], databaseRoundTripMs: at[1] };
    },
  };
}

it("creates owners both ways by turns and prints each one's data center and round trip", async () => {
  const { asked, probe } = cloudflare([
    ["DFW", 102],
    ["LAX", 62],
    ["SJC", 55],
  ]);
  const lines = [];
  const record = await compareOwnerPlacement({ probe, owners: 3, print: (l) => lines.push(l) });
  expect(asked).toEqual([undefined, "wnam", undefined, "wnam", undefined, "wnam"]);
  expect(lines).toEqual([
    "Worker beside the database: 2 ms",
    "worker 1: PDX 3.2 ms",
    "hint 1: DFW 102 ms",
    "worker 2: PDX 3.2 ms",
    "hint 2: LAX 62 ms",
    "worker 3: PDX 3.2 ms",
    "hint 3: SJC 55 ms",
    "worker: median 3.2 ms, 3 of 3 near",
    "hint: median 62 ms, 0 of 3 near",
    "Nearer: OWNER_CREATION=worker",
  ]);
  expect(record).toMatchObject({
    status: "passed",
    nearer: "worker",
    ways: { hint: { medianMs: 62 } },
  });
});

it("names the hint when that is nearer, and no way when too few owners answered", async () => {
  const nearer = cloudflare([["SEA", 4]], ["DEN", 31]);
  expect(await compareOwnerPlacement(nearer)).toMatchObject({ status: "passed", nearer: "hint" });
  const down = new Error("HTTP 500");
  const failing = await compareOwnerPlacement(cloudflare([down, down, ["SEA", 1]]));
  expect(failing).toMatchObject({ status: "incomplete", ways: { hint: { measured: 2 } } });
  expect(failing.ways.hint.owners[0]).toEqual({ leftOut: "HTTP 500" });
  expect(failing.nearer).toBeUndefined();
});

it("creates without a hint by default, and only from beside the database", () => {
  const region = { DURABLE_OBJECT_LOCATION_HINT: "wnam" };
  expect(ownerLocationHint(region, true)).toBeUndefined();
  expect(ownerLocationHint({ ...region, OWNER_CREATION: "worker" }, true)).toBeUndefined();
  expect(ownerLocationHint({ ...region, OWNER_CREATION: "hint" }, true)).toBe("wnam");
  // A cron, a Queue consumer or a far owner runs anywhere: "close to me" isn't the database there.
  expect(ownerLocationHint(region, false)).toBe("wnam");
});
