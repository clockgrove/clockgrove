// test-tier: 1
// test-seconds: 26
// test-claim: Players transport cargo, assemble a structure, bridge a gap and escape pursuit in replayable living worlds.
// test-reason: Real guest tools must commit the physical changes and pursuit schedule through the Worker to PostgreSQL.
import { expect, it } from "vitest";
import { desk, facts, gallery, hall, hammer, journey } from "./living-play.js";

const cart = "beacon.chest",
  board = "beacon.axe-01";
const north = { kind: "go", exit: "north" };
const carry = (thingId: string, act = "pickup") => ({ kind: "carry", act, thingId });
it("drives a loaded cart to the gallery", async (ctx) => {
  const { act, replays } = await journey(ctx, {
    facts: [
      ...facts(cart, {
        bears: 215000,
        mass: 40000,
        moves: "rolled",
        people: 1,
        propulsion: "drive",
        riderMass: 70000,
        runsOn: ["road"],
      }),
      ...facts(gallery, { ground: "road" }),
      ...facts(hall, { ground: "road" }),
      ...facts(hammer, { mass: 3000 }),
    ],
    policy: (p) => ({
      livingOnly: true,
      carrying: true,
      mobility: {
        ...p.mobility!,
        archetypes: p.mobility!.archetypes.map((a) =>
          a.id === "beacon.chest-kind" ? { ...a, mobility: "world" } : a,
        ),
      },
      spaces: p.spaces.map((s) => ({
        ...s,
        exits: s.exits.map((e) => ({ ...e, way: { width: "wide" } })),
      })),
    }),
  });
  await act({ kind: "put", objectId: hammer, containerId: cart });
  await act(carry(cart));
  expect((await act(north)).place.id).toBe(gallery);
  await act(carry(cart, "drop"));
  await act({ kind: "take-out", objectId: hammer, containerId: cart });
  await replays();
});
it("fits a post and panel before entering", async (ctx) => {
  const build = { site: hall, interior: gallery };
  const { act, replays } = await journey(ctx, {
    facts: [
      ...facts(board, { mass: 1000, material: "oak" }),
      ...facts(desk, { mass: 30000, material: "iron" }),
      ...facts(hammer, { mass: 3000, material: "iron" }),
    ],
    policy: {
      livingOnly: true,
      carrying: true,
      game: {
        structure: [
          { id: desk, part: "floor", bears: 20000 },
          { id: hammer, part: "post", restsOn: [desk], bears: 10000, build },
          { id: board, part: "panel", restsOn: [hammer], bears: 0, build },
        ],
      },
    },
  });
  for (const part of [hammer, board]) {
    await act(north, "fastened");
    await act(carry(part));
    await act(carry(part, "drop"));
  }
  expect((await act(north)).place.id).toBe(gallery);
  await replays();
});
it("crosses a gap only after laying a board", async (ctx) => {
  const { act, replays } = await journey(ctx, {
    facts: facts(board, { bears: 4000, mass: 6000, spanMm: 1000 }),
    policy: (p) => ({
      livingOnly: true,
      carrying: true,
      spaces: p.spaces.map((s) => ({
        ...s,
        exits: s.exits.map((e) => (e.name === "north" ? { ...e, way: { gapMm: 1000 } } : e)),
      })),
    }),
  });
  await act(north, "fastened");
  await act(carry(board));
  await act({ kind: "brace", objectId: board, exit: "north" });
  expect((await act(north)).place.id).toBe(gallery);
  await replays();
});
it("loses the pursuing pilot behind a desk", async (ctx) => {
  const { act, events, replays } = await journey(ctx, {
    policy: (p) => ({
      livingOnly: true,
      entities: p.entities.map((e) =>
        e.id === "beacon.pilot"
          ? { ...e, pursuitMs: 3000 }
          : e.id === desk
            ? { ...e, cover: "behind" }
            : e,
      ),
    }),
  });
  await act({ kind: "sound", sound: "call" });
  await act({ kind: "hide", target: desk });
  await act({ kind: "sleep", minutes: 1 });
  const trail = (await events()).map((e) => e.type).filter((type) => type.startsWith("pursuit."));
  expect(trail[0]).toBe("pursuit.tracked");
  expect(trail.at(-1)).toBe("pursuit.lost");
  await replays();
});
