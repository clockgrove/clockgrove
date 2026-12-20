import { expect, it } from "vitest";
import {
  type CaveAction,
  type CaveState,
  caveActions,
  caveTurn,
  initialCaveState,
} from "../src/cave.js";

function travel(start: CaveState, ...actions: CaveAction[]) {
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
  expect(start).toMatchObject({ lantern: "hut", oil: 6, basin: 0 });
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
  expect(ledge).toMatchObject({ oil: 0, lit: false, exposure: 0, stone: "carried", won: false });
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
    place: "hut",
    lantern: "hut",
    stone: "gallery",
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
    place: "hut",
    lantern: "ledge",
    stone: "ledge",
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
