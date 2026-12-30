// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: Cover screens a close look, a failed gesture, a knock and a forced lid while both sounds reach the resident.
import { expect, it } from "vitest";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { living } from "./living-lighthouse.js";

it("records who sees and hears visitor acts in the open and behind cover", async () => {
  const desk = "beacon.desk";
  const chest = "beacon.chest";
  for (const hidden of [false, true]) {
    const world = await living((policy) => ({
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === desk ? { ...item, cover: "behind" } : item,
      ),
      fastenings: [{ id: "lid", kind: "latch", on: { entityId: chest }, withstands: 1 }],
      games: [
        {
          id: "climb",
          name: "Climb",
          about: "Up.",
          players: { min: 1, max: 2 },
          tests: [{ ...swingTest, act: { kind: "moved", spaceId: "beacon.gallery" } }],
          start: { on: "players" },
          endings: [
            {
              id: "top",
              name: "Top",
              how: "Climb.",
              says: "You are up.",
              result: "win",
              when: { is: "player-in", space: "beacon.tower" },
            },
          ],
        },
      ],
    }));
    await world.join("ada");
    if (hidden) {
      await world.act("ada", "visitor.sense", { action: { kind: "hide", target: desk } });
      expect(world.state().visitors?.[0]?.coverId).toBe(desk);
    }
    const seen = hidden ? [] : ["beacon.master"];
    const act = async (type: string, payload: object) => {
      const result = await world.act("ada", type, payload);
      expect(result.refusal).toBeUndefined();
      return result.events.map((event) => event.payload);
    };
    const look = await act("visitor.examine", { target: "here" });
    const knock = await act("visitor.sound", { action: { kind: "knock" } });
    const force = await act("visitor.force", { target: chest });
    await act("visitor.commons", { action: { kind: "game-start", game: "climb" } });
    const miss = await act("visitor.try", {
      gameId: "game-1",
      result: "poor",
      type: "visitor.move",
      action: { exit: "north" },
    });
    expect.soft(look).toContainEqual(expect.objectContaining({ witnesses: seen }));
    for (const [events, kind] of [
      [knock, "knock"],
      [force, "noise"],
    ] as const) {
      expect
        .soft(events)
        .toContainEqual(expect.objectContaining({ kind, witnesses: ["beacon.master"], saw: seen }));
    }
    expect
      .soft(miss)
      .toContainEqual(
        expect.objectContaining({ miss: expect.objectContaining({ witnesses: seen }) }),
      );
  }
});
