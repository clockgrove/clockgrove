// test-tier: 0
// test-seconds: 0
// test-claim: Every kind of visitor act has a length, which a pack may change unless its family marks it timeless, and a wait ends at the time its words name or at the first marked event.
import { describe, expect, it } from "vitest";
import {
  decideVisitorWait,
  firstRousing,
  TIMED_ACT_KINDS,
  VISITOR_ACT_KINDS,
  visitorActLength,
} from "../src/index.js";

import { collectActLengths } from "../src/visitor/lengths.js";
import { visitorFamilies } from "../src/visitor/registered.js";

const HOUR = 3_600_000n;
const day = {
  dayLengthMs: 24n * HOUR,
  phases: [
    { name: "night", startMs: 0n, lightBand: "dark" },
    { name: "dawn", startMs: 6n * HOUR, lightBand: "pale", morning: true },
    { name: "Dusk", startMs: 20n * HOUR, lightBand: "dim" },
  ],
} as unknown as Parameters<typeof decideVisitorWait>[1];
const marks = [{ event: "weather.changed", text: "Rain.", when: { rainIntensity: 10_000 } }];

describe("an act's length", () => {
  it("respects pack overrides except for timeless acts", () => {
    const families = visitorFamilies();
    const kinds = families.flatMap(({ lengths }) => Object.keys(lengths)).sort();
    expect(VISITOR_ACT_KINDS).toEqual(kinds);
    for (const { lengths } of families) {
      for (const [kind, length] of Object.entries(lengths)) {
        expect(visitorActLength({}, kind), kind).toBe(length);
        const override = { actLengths: { [kind]: 5 } };
        expect(visitorActLength(override, kind), kind).toBe(TIMED_ACT_KINDS.includes(kind) ? 5 : 0);
      }
    }
    expect(visitorActLength({ actLengths: { say: 5 } }, "say")).toBe(0);
    expect(visitorActLength({}, "plot-water")).toBe(180_000);
    for (const kind of ["tear", "write"]) expect(visitorActLength({}, kind)).toBe(10_000);
    expect(visitorActLength({ actLengths: { "plot-water": 0 } }, "plot-water")).toBe(0);
    expect(visitorActLength({ actLengths: { join: 5 } }, "join")).toBe(5);
    expect(() => visitorActLength({}, "juggle")).toThrow("no length for the visitor act juggle");
  });

  it("allows exactly the overrides declared by each family", () => {
    const timed = visitorFamilies().flatMap(({ lengths, timeless }) =>
      Object.keys(lengths).filter((kind) => !timeless?.includes(kind)),
    );
    expect(TIMED_ACT_KINDS).toEqual(timed.sort());
  });

  it.each(["write", "say"])("rejects invalid timeless act %s in its declaring family", (kind) => {
    expect(() =>
      collectActLengths([
        { id: "speech", lengths: { say: 0 } },
        { id: "marking", lengths: { write: 10_000 }, timeless: [kind] },
      ]),
    ).toThrow(`marking marks ${kind} timeless`);
  });
});

describe("a wait", () => {
  it.each([
    [{ until: "morning" }, 30n * HOUR],
    [{ until: " dusk " }, 20n * HOUR],
    [{ until: "7:30" }, 7n * HOUR + HOUR / 2n],
    // The very time it is now comes next tomorrow.
    [{ until: "07:00" }, 31n * HOUR],
    [{ minutes: 5 }, 7n * HOUR + 300_000n],
    [{}, 31n * HOUR],
  ])("%j ends at %s", (wait, until) => {
    expect(decideVisitorWait({ rousing: marks }, day, 7n * HOUR, wait)).toEqual({
      ok: true,
      until,
    });
  });

  it.each([
    [{}, day, {}, "nothing-rouses"],
    [{}, undefined, { until: "morning" }, "no-day"],
    [{}, day, { until: "25:00" }, "unknown-time"],
    [{}, { ...day!, dayLengthMs: 48n * HOUR }, { until: "06:00" }, "too-long"],
  ])("refuses what it can't wait for: %#", (map, environment, wait, code) => {
    expect(decideVisitorWait(map, environment, 7n * HOUR, wait)).toMatchObject({ ok: false, code });
  });

  it("is cut short by the earliest event the pack marks", () => {
    const rain = (rainIntensity: number, simulationTime: bigint) => ({
      type: "weather.changed",
      payload: { rainIntensity },
      simulationTime,
    });
    const events = [rain(0, 1n), rain(10_000, 9n), rain(10_000, 4n)];
    expect(firstRousing(marks, events)).toEqual({ event: events[2], index: 2, text: "Rain." });
    expect(firstRousing(marks, events.slice(0, 1))).toBeUndefined();
  });
});
