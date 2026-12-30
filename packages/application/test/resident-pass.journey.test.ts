// test-tier: 1 (30s)
// test-seconds: 2
// test-claim: Ordered residents pass after cycling but can prepare an ending, including repeated moves and draws.
// test-reason: Starts a world.
import { expect, it } from "vitest";
import { living } from "./living-lighthouse.js";

const objectId = "beacon.hammer";

async function startTurn(end: "accept-gift" | "drop", travel = false) {
  const route = ["beacon.hall", "beacon.gallery", "beacon.tower", "beacon.store"];
  const world = await living((policy) => ({
    ...policy,
    ...(travel && {
      // Keep the gallery and tower indistinguishable to a resident carrying the hammer.
      entities: policy.entities.map((item) =>
        ["beacon.pilot", "beacon.lamp"].includes(item.id)
          ? { ...item, discoverBy: "listen" }
          : item,
      ),
      spaces: policy.spaces.map(({ denyEntry: _, ...room }) => {
        const to = route[route.indexOf(room.id) + 1];
        return { ...room, exits: to ? [{ name: "forward", to }] : [] };
      }),
    }),
    games: [
      {
        id: "table",
        name: "Table",
        about: "Play.",
        players: { min: 2, max: 2 },
        start: { on: "players" },
        turns: {
          acts: ["take", "drop", "accept-gift", ...(travel ? ["move"] : [])],
          pieces: [objectId],
          leaveOnExit: false,
          characters: [
            {
              actorId: "beacon.master",
              fallback: travel ? ["take", "move", "drop"] : ["take", "drop"],
            },
          ],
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
  return { world, turn };
}

async function play(end: "accept-gift" | "drop") {
  const { world, turn } = await startTurn(end);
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

it("draws twice from the same pile to prepare a legal meld", async () => {
  const cards = ["ruby", "jade", "pearl", "amber"];
  const world = await living((policy) => ({
    ...policy,
    holdings: [
      {
        id: "deck",
        game: "table",
        stream: "weather",
        deal: 1,
        outside: "count",
        pieces: cards.map((id) => ({ id, name: id })),
        piles: [{ id: "board", face: "up" }],
      },
    ],
    games: [
      {
        id: "table",
        name: "Table",
        about: "Lay any three.",
        players: { min: 2, max: 2 },
        start: { on: "players" },
        actRules: [
          {
            id: "triple",
            act: "lay",
            pile: "board",
            when: {
              is: "any",
              of: cards.map((other) => ({
                is: "move-is",
                pieces: cards.filter((id) => id !== other),
              })),
            },
          },
        ],
        turns: {
          acts: ["draw-card", "lay"],
          pieces: cards,
          leaveOnExit: false,
          characters: [{ actorId: "beacon.master", fallback: ["lay", "draw-card"] }],
          phases: [{ id: "turn", rule: "ordered", end: { act: "lay" } }],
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
  const deck = world.state().privateHoldings![0]!;
  expect(deck.pile).toHaveLength(2);
  await world.act("ada", "visitor.commons", { action: { kind: "game-pass", gameId: "game-1" } });
  expect(
    world
      .state()
      .privateHoldings![0]!.table?.map((card) => card.piece)
      .sort(),
  ).toEqual([...deck.hands[1]!.pieces, ...deck.pile].sort());
});

it("prepares a drop by following same-named exits through distinct rooms", async () => {
  const { world } = await startTurn("drop", true);
  expect(world.thing(objectId)?.spaceId).toBe("beacon.store");
  expect(world.thing(objectId)?.heldBy).toBeUndefined();
});
