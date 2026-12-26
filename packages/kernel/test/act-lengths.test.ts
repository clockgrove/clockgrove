// test-tier: 0
// test-seconds: 0
// test-claim: Every kind of visitor act has a length, which a pack may change unless it is talk, an order, a close look, a game's or an undo, and a wait ends at the time its words name or at the first marked event.
import { describe, expect, it } from "vitest";
import {
  decideVisitorWait,
  firstRousing,
  TIMED_ACT_KINDS,
  VISITOR_ACT_KINDS,
  visitorActLength,
} from "../src/index.js";

const HOUR = 3_600_000n;
const day = {
  dayLengthMs: 24n * HOUR,
  phases: [
    { name: "night", startMs: 0n, lightBand: "dark" },
    { name: "dawn", startMs: 6n * HOUR, lightBand: "bright" },
    { name: "Dusk", startMs: 20n * HOUR, lightBand: "dim" },
  ],
} as unknown as Parameters<typeof decideVisitorWait>[1];
const marks = [{ event: "weather.changed", text: "Rain.", when: { rainIntensity: 10_000 } }];

describe("an act's length", () => {
  it("is nothing for talk, orders, close looks, a game's acts and undo, and the pack's where it says so", () => {
    const free = VISITOR_ACT_KINDS.filter((kind) => visitorActLength({}, kind) === 0);
    expect(free).toEqual(
      "answer ask decline detain draw-card emote examine game-account game-agree game-choose game-give-up game-invite game-join game-orders game-pass game-start game-withdraw hear join keep lay leave listen order own-keep own-release pass play-piece plot-release question release reply say show sound stand touch undo undo-agree undo-decline whisper withdraw"
        .split(" ")
        .sort(),
    );
    expect(visitorActLength({}, "plot-water")).toBe(180_000);
    for (const kind of ["tear", "write"]) expect(visitorActLength({}, kind)).toBe(10_000);
    expect(visitorActLength({ actLengths: { "plot-water": 0 } }, "plot-water")).toBe(0);
    expect(visitorActLength({ actLengths: { join: 5 } }, "join")).toBe(5);
    const always = VISITOR_ACT_KINDS.filter((kind) => !TIMED_ACT_KINDS.includes(kind));
    expect(always).toEqual(
      "answer ask detain draw-card emote examine game-account game-agree game-choose game-give-up game-invite game-join game-orders game-pass game-start game-withdraw hear lay listen order pass play-piece question reply say show sound touch undo undo-agree undo-decline whisper".split(
        " ",
      ),
    );
    for (const kind of always)
      expect(visitorActLength({ actLengths: { [kind]: 5 } }, kind)).toBe(0);
    expect(() => visitorActLength({}, "juggle")).toThrow("no length for the visitor act juggle");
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
