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
  expect(game.act({ kind: "light", target: "lantern" }).refusal?.code).toBe("not-held");
  expect(game.act({ kind: "pickup", objectId: lantern })).toMatchObject({
    turn: 1,
    inventory: [lantern],
    look: { name: expect.any(String) },
  });
  expect(game.act({ kind: "light", target: "lantern" })).not.toHaveProperty("refusal");
  expect(game.undo()).toMatchObject({ turn: 1, inventory: [lantern] });
  for (const exit of ["mouth", "seep", "stairs", "ledge", "gallery"])
    expect(game.act({ kind: "move", exit })).not.toHaveProperty("refusal");
  expect(game.act({ kind: "wait" }).sounds).toEqual([expect.stringContaining("Leave now")]);
  // A fatal turn asks first: repeating it confirms; anything else would cancel it.
  const warned = game.act({ kind: "wait" });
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
