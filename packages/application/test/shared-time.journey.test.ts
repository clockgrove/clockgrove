// test-tier: 0
// test-seconds: 0.1
// test-claim: Replaying the last clock record after each act suffices to share only the current interval.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  clockChange,
  createTimelineClockPolicy,
  decodeTimelineClockPolicy,
  encodeCanonicalNode,
  playedClockPolicy,
  transitionTimelineClockPolicy,
} from "../src/index.js";
import { afterTimedAct } from "../src/world-command/play-time.js";

it("recovers overlapping minutes from each recorded policy", () => {
  const minute = 60_000n;
  const genesis = {
    epoch: 0n,
    wallEpoch: "1970-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: 100n,
    time: "play" as const,
  };
  function elapsed(players: string, first = 1n) {
    let clock = createTimelineClockPolicy(genesis, 0n, 0n);
    for (const player of players) {
      const length = clock.version === 0n ? first : 1n;
      const next = afterTimedAct(clock, clock.simulationAnchor, length * minute, [player]);
      const event = clockChange("visitor.move", clock, next);
      clock = decodeTimelineClockPolicy(decodeCanonicalNode(event.clockPolicy));
    }
    return clock.simulationAnchor;
  }
  const born = createTimelineClockPolicy(genesis, 0n, 0n);
  const long = afterTimedAct(born, 0n, 5n * minute, ["a"]);
  const short = afterTimedAct(long, 5n * minute, 2n * minute, ["b"]);
  const extended = afterTimedAct(short, 5n * minute, 4n * minute, ["b"]);
  expect(extended.simulationAnchor).toBe(6n * minute);
  expect(extended.shared?.start).toBe(2n * minute);
  expect(afterTimedAct(extended, 6n * minute, 2n * minute, ["a"]).simulationAnchor).toBe(
    7n * minute,
  );
  expect(playedClockPolicy(extended, 10n * minute, "sleep")).not.toHaveProperty("shared");
  // An owner's control closes the interval and keeps the slowest speed they chose.
  const owned = { ...extended, slowestSpeedPercent: 50 };
  expect(decodeTimelineClockPolicy(decodeCanonicalNode(encodeCanonicalNode(owned)))).toEqual(owned);
  const paused = transitionTimelineClockPolicy(
    owned,
    { type: "PauseWorld", schemaVersion: 1 },
    6n * minute,
    1n,
  );
  expect(paused).toMatchObject({ running: false, slowestSpeedPercent: 50 });
  expect(paused).not.toHaveProperty("shared");
  expect(elapsed("ab".repeat(6))).toBe(6n * minute);
  expect(elapsed("abcd".repeat(6))).toBe(6n * minute);
  expect(elapsed("a".repeat(60) + "b".repeat(60))).toBe(119n * minute);
  expect(elapsed("a" + "b".repeat(30), 30n)).toBe(30n * minute);
});
