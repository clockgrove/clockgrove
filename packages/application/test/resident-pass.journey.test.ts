// test-tier: 0
// test-seconds: 1
// test-claim: An ordered resident takes and drops a hammer, passing only if its named ending is unavailable.
import { expect, it } from "vitest";
import { living } from "./living-lighthouse.js";

const objectId = "beacon.hammer";

async function play(end: "accept-gift" | "drop") {
  const world = await living((policy) => ({
    ...policy,
    games: [
      {
        id: "table",
        name: "Table",
        about: "Play.",
        players: { min: 2, max: 2 },
        start: { on: "players" },
        turns: {
          acts: ["take", "drop", "accept-gift"],
          pieces: [objectId],
          leaveOnExit: false,
          characters: [{ actorId: "beacon.master", fallback: ["take", "drop"] }],
          phases: [{ id: "turn", rule: "ordered", end: { act: end } }],
        },
        endings: [
          {
            id: "late",
            name: "Late",
            how: "Wait.",
            says: "Over.",
            when: { is: "elapsed", ms: 900000 },
            result: "neither",
          },
        ],
      },
    ],
  }));
  await world.join("ada");
  await world.act("ada", "visitor.commons", { action: { kind: "game-start", game: "table" } });
  const turn = await world.act("ada", "visitor.commons", {
    action: { kind: "game-pass", gameId: "game-1" },
  });
  const next = await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId } });
  expect(next.refusal).toBeUndefined();
  expect(world.thing(objectId)?.heldBy).toEqual({ kind: "persona", personaId: "visitor-person-1" });
  return turn.events.flatMap(({ type, payload }) => {
    if (type === "visitor.mobility") return [type];
    const { fact } = payload as { fact?: { action: string; personaId: string } };
    return type === "visitor.commons" && fact?.action === "game-pass" ? [fact.personaId] : [];
  });
}

it("passes after exhausting moves and lets the player take the hammer", async () => {
  expect(await play("accept-gift")).toEqual([
    "visitor-person-1",
    "visitor.mobility",
    "visitor.mobility",
    "beacon.master",
  ]);
});

it("prepares a legal drop by picking up the hammer first", async () => {
  expect(await play("drop")).toEqual(["visitor-person-1", "visitor.mobility", "visitor.mobility"]);
});
