import { decodeOpaqueId } from "@clockgrove/contracts";
import { parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import type { ExpeditionAction, ExpeditionState } from "../src/index.js";
import { loadExpedition } from "./fixtures/expedition.js";

const { expedition, bind, policy, issuer } = await loadExpedition();
const { turn: caveTurn, actions: caveActions, initial: initialCaveState } = expedition;

it("binds the guest and fuel supply to the selected pack policy", () => {
  const variant = parseVisitorPolicy({
    ...policy,
    game: {
      expedition: { ...policy.game!.expedition!, capacity: 3, goal: "Return to the entrance." },
    },
  });
  const world = bind(variant);
  expect(() => world.expedition({ ...issuer })).toThrow("Untrusted game issuer");
  expect(world.start(issuer).read()).toMatchObject({ outcome: "playing", inventory: [] });
  const game = world.expedition(issuer).start();
  expect(game.view()).toMatchObject({ goal: "Return to the entrance.", state: { oil: 3 } });
  game.act("take lantern");
  expect(game.act("light")?.state.oil).toBe(2);
});

it("plays an expedition through the structured private-game protocol", () => {
  const world = bind();
  const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
  const game = world.start(issuer);
  expect(game.act({ kind: "move", exit: "up" }).refusal?.code).toBe("no-exit");
  expect(game.act({ kind: "light", target: lantern }).refusal?.code).toBe("not-held");
  expect(game.act({ kind: "pickup", objectId: lantern })).toMatchObject({
    turn: 1,
    inventory: [{ id: lantern }],
    look: { name: expect.any(String) },
  });
  expect(game.act({ kind: "light", target: lantern })).not.toHaveProperty("refusal");
  expect(game.undo()).toMatchObject({ turn: 1, inventory: [{ id: lantern }] });
  for (const exit of ["mouth", "seep", "stairs", "ledge", "gallery"])
    expect(game.act({ kind: "move", exit })).not.toHaveProperty("refusal");
  expect(game.act({ kind: "wait" }).sounds).toEqual([expect.stringContaining("Leave now")]);
  // A look offers no fatal turn: it would only answer `confirm`. A way out stays offered.
  expect(game.scene().actions).not.toContainEqual({ kind: "wait" });
  expect(game.scene().actions).toContainEqual(expect.objectContaining({ kind: "move" }));
  // A fatal turn asks first: repeating it confirms; anything else would cancel it.
  const warned = game.act({ kind: "wait" });
  // Once warned, repeating it is a turn the expedition takes.
  expect(game.scene().actions).toContainEqual({ kind: "wait" });
  expect(warned.refusal).toMatchObject({ code: "confirm", reason: expect.stringContaining("die") });
  const journal = game.snapshot().journal;
  expect(world.resume(issuer, journal).read()).toEqual(game.read());
  const died = game.act({ kind: "wait" });
  expect(died).toMatchObject({ inventory: [], sounds: [expect.stringContaining("You die")] });
  expect(died).not.toHaveProperty("refusal");
  expect(world.replay(game.snapshot().journal)).toEqual(game.snapshot());
  expect(() =>
    world.replay(journal.with(2, { ...journal[2]!, event: { kind: "said" } } as never)),
  ).toThrow("Inconsistent game journal");
  expect(game.startOver()).toMatchObject({ turn: 0, inventory: [], outcome: "playing" });
  expect(game.act({ kind: "referee", action: "dig" }).refusal?.code).toBe("referee-off");
});

it("credits the expedition's winning return at its journal position after resume", () => {
  const world = bind();
  const game = world.start(issuer);
  const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
  game.act({ kind: "pickup", objectId: lantern });
  for (const exit of ["mouth", "seep", "stairs", "ledge"]) game.act({ kind: "move", exit });
  game.act({ kind: "light", target: lantern });
  game.act({ kind: "move", exit: "gallery" });
  game.act({ kind: "pickup", objectId: decodeOpaqueId("cave.stone", "ObjectId") });
  for (const exit of ["ledge", "stairs", "seep", "mouth"]) game.act({ kind: "move", exit });
  expect(game.act({ kind: "move", exit: "hut" })).toMatchObject({ outcome: "won", score: 1 });
  const resumed = world.resume(issuer, game.snapshot().journal);
  expect(resumed.why()).toEqual([
    { id: "cave.stone", cause: 14, event: { kind: "moved", spaceId: "cave.hut" } },
  ]);
  resumed.undo();
  expect(resumed.why()).toEqual([]);
});

it("counts active turns, cancels a warning on any action and shows dropped things", () => {
  const world = bind();
  const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
  const game = world.start(issuer);
  // Each accepted action is one turn; undo takes one back; controls are none.
  expect(game.act({ kind: "pickup", objectId: lantern }).turn).toBe(1);
  expect(game.act({ kind: "light", target: lantern }).turn).toBe(2);
  expect(game.undo().turn).toBe(1);
  expect(game.act({ kind: "move", exit: "mouth" }).turn).toBe(2);
  for (const exit of ["seep", "stairs", "ledge", "gallery"]) game.act({ kind: "move", exit });
  expect(game.act({ kind: "wait" }).turn).toBe(7);
  expect(game.act({ kind: "wait" }).refusal?.code).toBe("confirm");
  // A refused action cancels the warning: the next wait warns again rather than kills.
  expect(game.act({ kind: "move", exit: "up" })).toMatchObject({
    turn: 7,
    refusal: { code: "no-exit" },
  });
  const resumed = world.resume(issuer, game.snapshot().journal);
  for (const copy of [game, resumed]) {
    expect(copy.act({ kind: "wait" })).toMatchObject({ turn: 7, refusal: { code: "confirm" } });
    expect(copy.undo()).toMatchObject({ turn: 6, inventory: [{ id: lantern }] });
  }
  expect(world.replay(game.snapshot().journal)).toEqual(game.snapshot());
  // Death drops the lantern on the approach, where the room now shows it.
  game.act({ kind: "move", exit: "gallery" });
  game.act({ kind: "wait" });
  game.act({ kind: "wait" });
  const died = game.act({ kind: "wait" });
  expect(died).toMatchObject({ turn: 8, inventory: [] });
  expect(died.look.ok && died.look.entities.map((e) => e.id)).not.toContain(lantern);
  const route = ["mouth", "seep", "stairs", "ledge"];
  const there = route.map((exit) => game.act({ kind: "move", exit })).at(-1)!;
  expect(there.look.ok && there.look.entities.map((e) => e.id)).toContain(lantern);
  expect(game.act({ kind: "pickup", objectId: lantern })).toMatchObject({
    inventory: [{ id: lantern }],
  });
});

it("cancels a warning on a refused referee action or another light target, kept on resume", () => {
  const world = bind();
  const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
  const stone = decodeOpaqueId("cave.stone", "ObjectId");
  const game = world.start(issuer);
  game.act({ kind: "pickup", objectId: lantern });
  for (const exit of ["mouth", "seep", "stairs", "ledge", "gallery"])
    game.act({ kind: "move", exit });
  game.act({ kind: "wait" });
  // A fatal wait, a refused referee action, then a wait: the player is warned again.
  expect(game.act({ kind: "wait" }).refusal?.code).toBe("confirm");
  expect(game.act({ kind: "referee", action: "pray" }).refusal?.code).toBe("referee-off");
  const resumed = world.resume(issuer, game.snapshot().journal);
  for (const copy of [game, resumed]) {
    expect(copy.act({ kind: "wait" })).toMatchObject({ refusal: { code: "confirm" } });
    expect(copy.act({ kind: "light", target: stone }).refusal?.code).toBe("unusable");
    // Lighting another target cancelled the warning: the wait warns again and kills no one.
    expect(copy.act({ kind: "wait" })).toMatchObject({
      refusal: { code: "confirm" },
      inventory: [{ id: lantern }],
    });
  }
  expect(world.replay(game.snapshot().journal)).toEqual(game.snapshot());
});

it("journals its own copy of each action, so the caller's later change leaves resume intact", () => {
  const world = bind();
  const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
  const game = world.start(issuer);
  const pickup: { kind: "pickup"; objectId: string } = { kind: "pickup", objectId: lantern };
  expect(game.act(pickup as never)).toMatchObject({ turn: 1 });
  pickup.objectId = decodeOpaqueId("cave.stone", "ObjectId");
  const { journal } = game.snapshot();
  expect(journal).toContainEqual(
    expect.objectContaining({ action: { kind: "pickup", objectId: lantern } }),
  );
  expect(world.resume(issuer, journal).read()).toMatchObject({ inventory: [{ id: lantern }] });
});

it("takes exactly the thing an id names when the lantern and the stone share one name", () => {
  const twin = parseVisitorPolicy({
    ...policy,
    entities: policy.entities.map((e) => (e.id === "cave.stone" ? { ...e, name: "lantern" } : e)),
  });
  const world = bind(twin);
  // Text commands take by name, so such a world has no text form; the id path needs none.
  expect(() => world.expedition(issuer)).toThrow("distinct names");
  const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
  const stone = decodeOpaqueId("cave.stone", "ObjectId");
  const game = world.start(issuer);
  game.act({ kind: "pickup", objectId: lantern });
  for (const exit of ["mouth", "seep", "stairs", "ledge"]) game.act({ kind: "move", exit });
  game.act({ kind: "light", target: lantern });
  game.act({ kind: "move", exit: "gallery" });
  expect(game.act({ kind: "pickup", objectId: stone }).inventory.map((i) => i.id)).toEqual([
    lantern,
    stone,
  ]);
  // Death drops both on the ledge: two things named "lantern", each with its own id.
  expect(game.act({ kind: "wait" }).refusal?.code).toBe("confirm");
  expect(game.act({ kind: "wait" }).inventory).toEqual([]);
  const ledge = ["mouth", "seep", "stairs", "ledge"]
    .map((exit) => game.act({ kind: "move", exit }))
    .at(-1)!;
  const here = ledge.look.ok ? ledge.look.entities : [];
  expect(here.filter((e) => e.name === "lantern").map((e) => e.id)).toEqual([lantern, stone]);
  // The lantern's id takes the lantern and leaves the stone lying there.
  const took = game.act({ kind: "pickup", objectId: lantern });
  expect(took.inventory.map((i) => i.id)).toEqual([lantern]);
  expect(took.look.ok && took.look.entities.map((e) => e.id)).toEqual([stone]);
  // The stone lifts only by lantern-light; then its id takes the stone.
  game.act({ kind: "light", target: lantern });
  expect(game.act({ kind: "pickup", objectId: stone }).inventory.map((i) => i.id)).toEqual([
    lantern,
    stone,
  ]);
  expect(world.replay(game.snapshot().journal)).toEqual(game.snapshot());
});

it("refuses an expedition's turn past the simulator's limit until undo", () => {
  const game = bind().start(issuer);
  for (let i = 0; i < 256; i++) expect(game.act({ kind: "wait" })).not.toHaveProperty("refusal");
  expect(game.act({ kind: "wait" })).toMatchObject({ turn: 256, refusal: { code: "turn-limit" } });
  expect(game.undo().turn).toBe(255);
  expect(game.act({ kind: "wait" })).toMatchObject({ turn: 256 });
  expect(game.startOver().turn).toBe(0);
});

function travel(start: ExpeditionState, ...actions: ExpeditionAction[]) {
  let state = start;
  for (const action of actions) {
    const turn = caveTurn(state, action);
    if (!turn) throw new Error(`Cannot ${action} at ${state.place}`);
    state = turn.state;
  }
  return state;
}

it("waits out an empty lantern, fills it from the seep and brings the stone home", () => {
  const start = initialCaveState();
  const mouth = travel(start, "take lantern", "light", "go mouth");
  expect(start).toMatchObject({ lamp: "cave.hut", oil: 6, basin: 0 });
  expect(mouth).toMatchObject({ oil: 4, basin: 1 });
  const low = caveTurn(travel(mouth, "go seep"), "wait")!;
  expect(low.events).toContainEqual({ kind: "low", left: 2 });
  expect(caveTurn(travel(low.state, "wait"), "wait")?.events).toContainEqual({ kind: "out" });
  const dry = travel(mouth, "go seep", "wait", "wait", "wait");
  expect(dry).toMatchObject({ oil: 0, lit: false, basin: 3 });
  expect(caveTurn(dry, "light")).toBeUndefined();
  expect(caveTurn(dry, "wait")?.events).toEqual([
    { kind: "turn", action: "wait" },
    { kind: "seep", amount: 1 },
  ]);
  const full = travel(dry, "wait", "wait", "wait", "wait", "wait");
  expect(full.basin).toBe(6);
  expect(travel(full, "wait", "wait").basin).toBe(6);
  const filled = travel(full, "refill");
  expect(filled).toMatchObject({ oil: 6, basin: 0 });
  const ledge = travel(
    filled,
    "light",
    "go stairs",
    "go ledge",
    "go gallery",
    "take stone",
    "go ledge",
  );
  expect(ledge).toMatchObject({ oil: 0, lit: false, exposure: 0, treasure: "carried", won: false });
  const home = caveTurn(travel(ledge, "go stairs", "go seep", "go mouth"), "go hut");
  expect(home?.state.won).toBe(true);
  expect(home?.events).toContainEqual({ kind: "win" });
});

it("warns twice in darkness and lets a visitor retreat and reenter safely", () => {
  const ledge = travel(initialCaveState(), "go mouth", "go seep", "go stairs", "go ledge");
  const entry = caveTurn(ledge, "go gallery")!;
  expect(entry.events).toContainEqual({
    kind: "warning",
    message: "The air tastes of metal. Bad air! Head back to the ledge.",
  });
  expect(caveActions(entry.state)).toEqual(["wait", "go ledge"]);
  const last = caveTurn(entry.state, "wait")!;
  expect(last.events).toContainEqual({
    kind: "warning",
    message: "The air tastes of metal. Leave now or die.",
  });
  expect(travel(last.state, "go ledge", "go gallery").exposure).toBe(1);
  expect(travel(last.state, "wait")).toMatchObject({
    place: "cave.hut",
    lamp: "cave.hut",
    treasure: "cave.gallery",
  });
});

it("drops carried items on the ledge after two flame warnings and lets the visitor recover both", () => {
  const ledge = travel(
    initialCaveState(),
    "take lantern",
    "go mouth",
    "go seep",
    "go stairs",
    "go ledge",
    "light",
  );
  const entry = caveTurn(ledge, "go gallery")!;
  expect(entry.events).toContainEqual({
    kind: "warning",
    message: "The flame gutters. Bad air! Head back to the ledge.",
  });
  const last = caveTurn(entry.state, "take stone")!;
  expect(last.events).toContainEqual({
    kind: "warning",
    message: "The flame gutters. Leave now or die.",
  });
  const death = caveTurn(last.state, "wait")!;
  expect(death.events).toContainEqual({ kind: "death" });
  expect(death.state).toMatchObject({
    place: "cave.hut",
    lamp: "cave.ledge",
    treasure: "cave.ledge",
    oil: 2,
    lit: false,
    exposure: 0,
    won: false,
  });
  const recovered = travel(
    death.state,
    "go mouth",
    "go seep",
    "go stairs",
    "go ledge",
    "take lantern",
    "light",
    "take stone",
  );
  expect(travel(recovered, "go stairs", "go seep", "go mouth", "go hut").won).toBe(true);
});
