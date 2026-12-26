// test-tier: 0
// test-seconds: 1
// test-claim: A parsed latch, keyed lid and barred passage obey the same sides, keys and brace resistance through successive acts.

import { parseVisitorPolicy, VISITOR_POLICY_TYPE } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  changeFastening,
  doorHold,
  type FasteningState,
  forceFastening,
  holdsFast,
  thingFasteningHold,
} from "../src/index.js";

it("opens a latch from inside and a lid by key, then forces a braced bar from outside", () => {
  const named = (id: string) => ({ id, name: id, description: id });
  const { spaces, game } = parseVisitorPolicy({
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId: "yard",
    spaces: [
      { ...named("yard"), exits: [{ name: "in", to: "hall" }] },
      {
        ...named("hall"),
        exits: [
          { name: "out", to: "yard" },
          { name: "up", to: "loft" },
        ],
      },
      { ...named("loft"), exits: [{ name: "down", to: "hall" }] },
    ],
    entities: ["chest", "key", "chair"].map(named),
    game: {
      fastenings: [
        { id: "gate", kind: "latch", on: { spaceId: "yard", exit: "in" }, withstands: 15 },
        { id: "lid", kind: "lock", on: { entityId: "chest" }, keyId: "key", withstands: 50 },
        { id: "hatch", kind: "bar", on: { spaceId: "loft", exit: "down" }, withstands: 20 },
      ],
    },
  });
  const fastenings = game!.fastenings!;
  let state: FasteningState = {};
  const door = (spaceId: string, exit: string) =>
    doorHold(fastenings, spaces, { ...state, spaceId }, exit)!;
  const hand = { carries: () => false, liesHere: () => true };
  expect(changeFastening(door("hall", "out"), "unfasten", hand)).toEqual({
    ok: false,
    code: "fastened",
  });
  const opened = changeFastening(door("yard", "in"), "unfasten", hand);
  expect(opened).toEqual({ ok: true, by: "hand", fasteningId: "gate", condition: "open" });
  if (!opened.ok) throw new Error(opened.code);
  state = { latches: { [opened.fasteningId]: opened.condition } };
  expect(holdsFast(door("hall", "out"))).toBe(false);
  const lid = thingFasteningHold(fastenings, state, "chest")!;
  expect(changeFastening(lid, "unfasten", hand)).toEqual({ ok: false, code: "fastened" });
  expect(changeFastening(lid, "unfasten", { ...hand, carries: (id) => id === "key" })).toEqual({
    ok: true,
    by: "key",
    fasteningId: "lid",
    condition: "open",
  });
  const chair = { objectId: "chair", spaceId: "loft", exit: "down" };
  state = { ...state, braces: [chair] };
  const facts = [{ subject: "chair", fact: "mass", value: 25000 }];
  const hatch = door("hall", "up");
  expect(changeFastening(hatch, "unfasten", hand)).toEqual({ ok: false, code: "fastened" });
  expect(forceFastening(door("loft", "down"), facts, true)).toEqual({
    ok: false,
    code: "fastened",
  });
  // 20 kgf bar plus 20 kgf from the chair exactly matches an ordinary push.
  expect(forceFastening(hatch, facts, false)).toEqual({ ok: false, code: "fastened" });
  expect(forceFastening(hatch, facts, true)).toEqual({
    ok: true,
    fasteningId: "hatch",
    displaced: [chair],
  });
});
