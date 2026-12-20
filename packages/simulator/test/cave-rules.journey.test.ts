import { expect, it } from "vitest";
import { bindCave } from "../src/cave.js";
import { caveFixture } from "./cave-fixture.js";

it("spends only accepted turns, resolves local nouns and follows the exchange to the choir", async () => {
  const { definition, home } = await caveFixture();
  const cave = bindCave(definition, home);
  let state = cave.initial();
  function play(command: string) {
    const result = cave.turn(state, command);
    if (!result.ok) throw new Error(`${command}: ${result.reason}`);
    state = result.state;
    return result;
  }
  function refuse(command: string, reason: string) {
    expect(cave.turn(state, command)).toEqual({ ok: false, reason });
  }
  refuse("go mouth", "Bring the key.");
  expect(play("talk").message).toBe("Find my fork.");
  play("take key");
  play("go mouth");
  refuse("Take the stone", "Which one? singing stone or grey stone?");
  expect(play("take grey stone").events).toEqual([
    { kind: "walk", actorId: "cave.tinker", place: "cave.mouth" },
    {
      kind: "exchange",
      actorId: "cave.tinker",
      place: "cave.mouth",
      itemId: "cave.stone",
      trinketId: "cave.pin",
    },
  ]);
  refuse("go seep", "Too heavy. Leave something at home.");
  expect(cave.view(state).visible).toEqual(["pin", "tinker"]);
  expect(play("listen").message).toBe("The choir sounds louder toward seep.");
  play("go hut");
  play("drop grey stone");
  play("go mouth");
  play("go seep");
  play("take fork");
  play("take singing stone");
  play("go mouth");
  play("go hut");
  expect(play("return fork").message).toBe("Follow the singing.");
  expect(cave.view(state)).toMatchObject({
    goal: "Bring the singing stone home.",
    remaining: ["singing stone"],
    score: 0,
    won: false,
  });
  play("deposit singing stone");
  expect(cave.view(state)).toMatchObject({
    remaining: [],
    score: 1,
    credit: 1,
    won: true,
    actions: [],
  });
});

it("keeps a held treasure safe, opens a persistent route and requires a burning light", async () => {
  const { definition, home } = await caveFixture();
  const cave = bindCave(definition, home);
  let state = cave.initial();
  for (const action of [
    "take key",
    "wait",
    "go mouth",
    "take singing stone",
    "go hut",
    "drop singing stone",
    "take lantern",
    "go mouth",
    "go seep",
    "go stairs",
    "use key on gate",
    "light",
    "go ledge",
  ]) {
    if (action === "use key on gate" || action === "light")
      expect(cave.turn(state, "go ledge")).toEqual({
        ok: false,
        reason:
          action === "light"
            ? "Light your lantern before entering the dark."
            : "Turn the key in the gate.",
      });
    const result = cave.turn(state, action);
    if (!result.ok) throw new Error(`${action}: ${result.reason}`);
    expect(result.events.map((e) => e.kind)).toEqual(["walk"]);
    state = result.state;
  }
  expect(cave.view(state)).toMatchObject({ place: "cave.ledge", lit: true });
});

it("names the missing gate tool without offering or spending a turn", async () => {
  const { definition, home } = await caveFixture(false, "fork");
  const cave = bindCave(definition, home);
  let state = cave.initial();
  for (const command of ["take key", "go mouth", "go seep", "go stairs"]) {
    const result = cave.turn(state, command);
    if (!result.ok) throw new Error(result.reason);
    state = result.state;
  }
  const action = "use fork on gate";
  const before = cave.position(state);
  expect(cave.turn(state, action)).toEqual({
    ok: false,
    reason: "You need to hold the fork first.",
  });
  expect(cave.position(state)).toBe(before);
  expect(cave.actions(state)).not.toContain(action);
  expect([...cave.transitions(state)].map((move) => move.action)).not.toContain(action);
});

it("recalls a traded stone to the choir when its original stairs are inaccessible", async () => {
  const { definition, home } = await caveFixture(false, "stairs");
  const cave = bindCave(definition, home);
  let state = cave.initial();
  function play(actor: string, command: string) {
    const result = cave.turn(state, command, actor);
    if (!result.ok) throw new Error(result.reason);
    state = result.state;
    return result.message;
  }
  for (const action of ["take key", "go mouth", "go seep", "take singing stone"])
    play("alice", action);
  expect(cave.turn(state, "go stairs", "alice")).toEqual({
    ok: false,
    reason: "Cross empty-handed.",
  });
  expect(play("bob", "recall singing stone")).toBe(
    "The singing stone returns to the choir. Its holder returns home.",
  );
  play("bob", "recall key");
  for (const action of [
    "take key",
    "go mouth",
    "go seep",
    "take singing stone",
    "go mouth",
    "go hut",
    "deposit singing stone",
  ])
    play("bob", action);
  expect(state.collected).toEqual(["cave.stone"]);
  expect(cave.view(state, "bob")).toMatchObject({ won: true, credit: 1 });
});
