import { describe, expect, it } from "vitest";
import { plotAwayReport } from "../src/index.js";

const at = (hours: number) => BigInt(hours) * 3_600_000n;
const events = [
  {
    type: "growth.stage-changed",
    payload: { objectId: "o1", stageName: "sprout" },
    simulationTime: at(1),
  },
  {
    type: "growth.stage-changed",
    payload: { objectId: "o1", stageName: "sprout" },
    simulationTime: at(2),
  },
  { type: "growth.integrated", payload: { objectId: "o1" }, simulationTime: at(3) },
  {
    type: "resource.weather-integrated",
    payload: { objectId: "o2", collected: 0, evaporated: 1 },
    simulationTime: at(4),
  },
  {
    type: "resource.weather-integrated",
    payload: { objectId: "o2", collected: 3, evaporated: 0 },
    simulationTime: at(5),
  },
  {
    type: "plot.watered",
    payload: { plotId: "p1", actorId: "a1", fromObjectId: "o2", quantity: 2 },
    simulationTime: at(6),
  },
  {
    type: "plot.granted",
    payload: { plotId: "p1", actorId: "a1", granteeActorId: "a2", uses: ["water", "harvest"] },
    simulationTime: at(7),
  },
  {
    type: "plot.granted",
    payload: { plotId: "p1", actorId: "a1", granteeActorId: "a2", uses: [] },
    simulationTime: at(8),
  },
  {
    type: "growth.stage-changed",
    payload: { objectId: "o1", stageName: "ripe", yield: { quantity: 6 } },
    simulationTime: at(24),
  },
  {
    type: "resource.transferred",
    payload: { fromObjectId: "o1", toObjectId: "o3", kind: "food", quantity: 6 },
    simulationTime: at(30),
  },
  {
    type: "growth.stage-changed",
    payload: { objectId: "o1", stageName: "rotten", spoiled: { quantity: 6 } },
    simulationTime: at(31),
  },
  { type: "movement.started", payload: { objectId: "elsewhere" }, simulationTime: at(32) },
  { type: "object.settled", payload: { objectId: "o3" }, simulationTime: at(33) },
  {
    type: "growth.stage-changed",
    payload: { objectId: "o1", stageName: "late" },
    simulationTime: at(50),
  },
];

describe("plot away report scaffold", () => {
  it("narrates the plot's material events in the window", () => {
    const report = plotAwayReport({
      events,
      objectIds: ["o1", "o2", "o3", "p1"],
      since: at(1),
      until: at(48),
      names: { o1: "the bean plant", o2: "the rain barrel", p1: "plot 4", a1: "Mara", a2: "Tom" },
    });
    expect(report.lines).toEqual([
      "Day 1 02:00 the bean plant reached sprout.",
      "Day 1 05:00 the rain barrel collected 3 water from rain.",
      "Day 1 06:00 Mara watered plot 4 with 2 water.",
      "Day 1 07:00 Mara allowed Tom to water and harvest plot 4.",
      "Day 1 08:00 Mara revoked Tom's use of plot 4.",
      "Day 2 00:00 the bean plant ripened, yielding 6 food.",
      "Day 2 06:00 6 food moved from the bean plant to o3.",
      "Day 2 07:00 the bean plant spoiled; 6 food was lost.",
      "Day 2 09:00 object.settled touched o3.",
    ]);
    expect(report.eventCount).toBe(9);
    expect(Object.isFrozen(report) && Object.isFrozen(report.lines)).toBe(true);
  });
});
