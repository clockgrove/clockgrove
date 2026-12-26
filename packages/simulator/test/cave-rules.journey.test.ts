import { expect, it } from "vitest";
import { bindCave } from "../src/cave.js";
import { createPrivateGameWorld } from "../src/index.js";
import { engineFixture } from "./engine-fixture.js";

it("spends only accepted turns, resolves local nouns and follows the exchange to the choir", async () => {
  const { definition, home } = await engineFixture();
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
  expect(play("listen").message).toBe("Sounds from the seep grow louder toward seep.");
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
  const { definition, home } = await engineFixture();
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
  const { definition, home } = await engineFixture(false, "fork");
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
  const { definition, home } = await engineFixture(false, "stairs");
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
    "The singing stone returns to the seep. Its holder returns home.",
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

it("replays a likely meaning, a cornered bluff and the hermit's guarded secret", async () => {
  const { definition } = await engineFixture();
  const issuer = { issue: () => ({ gameId: "cavern", guestId: "guest" }) };
  const cave = createPrivateGameWorld(definition, issuer).cave(issuer);
  const game = cave.start();
  const play = async (command: string, ...choices: string[]) => {
    const result = await game.actLive(command, async () => choices.shift() ?? null);
    if (!result.ok) throw new Error(result.reason);
    return result.record;
  };
  expect((await play("talk", "trust")).message).toBe("I trust you. Find my fork.");
  await play("take key");
  await play("go mouth");
  expect(await game.actLive("take stone", async () => "take_fork")).toEqual({
    ok: false,
    reason: "Which one? singing stone or grey stone?",
  });
  const take = await play("take stone", "take_0");
  expect(take.message).toBe("You take the singing stone.");
  expect(take.decisions?.[0]?.options.map((o) => o.key)).toEqual(["take_0", "take_1", "clarify"]);
  const corner = await play("corner tinker", "bluff");
  expect(corner.decisions?.[0]?.options.map((o) => o.key)).toEqual([
    "flee",
    "hide",
    "bargain",
    "bluff",
  ]);
  expect(corner.events[0]).toMatchObject({
    kind: "corner",
    response: "bluff",
    place: "cave.mouth",
  });
  await play("go hut");
  await play("drop singing stone");
  await play("go mouth");
  await play("go seep");
  await play("take fork");
  await play("go mouth");
  await play("go hut");
  const guarded = await play("return fork", "trust", "withhold");
  expect(guarded.message).toBe("My secret can wait.");
  expect(guarded.decisions?.map((d) => d.pointId)).toEqual(["hermit.trust", "hermit.secret"]);
  expect((await play("talk", "doubt")).message).toBe("I don't know you well enough yet.");
  expect(game.act("talk")).toMatchObject({
    record: {
      message: "Follow the singing.",
      decisions: [
        { choice: "trust", status: "off" },
        { choice: "share", status: "off" },
      ],
    },
  });
  const replay = cave.resume(game, game.journal());
  expect(replay.journal()).toEqual(game.journal());
  expect(replay.view()).toEqual(game.view());
});

it("journals chosen and fallback clarifications without advancing the cave", async () => {
  const { definition } = await engineFixture();
  const issuer = { issue: () => ({ gameId: "cavern", guestId: "guest" }) };
  const cave = createPrivateGameWorld(definition, issuer).cave(issuer);
  const game = cave.start();
  game.act("take key");
  game.act("go mouth");
  const before = game.view();
  const reason = "Which one? singing stone or grey stone?";
  for (const [answer, status] of [
    ["clarify", "picked"],
    [null, "unavailable"],
    ["invented", "invalid"],
    [undefined, "off"],
  ] as const) {
    const result =
      answer === undefined
        ? game.act("take stone")
        : await game.actLive("take stone", async () => answer);
    expect(result).toEqual({ ok: false, reason });
    expect(game.view()).toEqual(before);
    expect(game.journal().at(-1)).toMatchObject({
      command: "take stone",
      message: reason,
      events: [],
      decisions: [
        {
          pointId: "visitor.meaning",
          actorId: "guest",
          status,
          options: [{ key: "take_0" }, { key: "take_1" }, { key: "clarify" }],
          fallback: "clarify",
          choice: "clarify",
          modelChoice: status === "picked" ? "clarify" : null,
        },
      ],
    });
  }
  game.act("take nothing");
  expect(game.journalSize()).toBe(6);
  const history = game.journal();
  const resumed = cave.resume(game, history);
  expect(resumed.journal()).toEqual(history);
  expect(resumed.view()).toEqual(before);
  expect(resumed.why(3)).toEqual(["guest (Model choice): Ask which one."]);
  const last = history.at(-1)!;
  const changed = { ...last.decisions![0]!, choice: "take_0" };
  expect(() =>
    cave.resume(game, [...history.slice(0, -1), { ...last, decisions: [changed] }]),
  ).toThrow("Inconsistent decision journal");
});

it("takes exactly the thing a typed key names by id, and never matches text", async () => {
  const { definition, home } = await engineFixture();
  const cave = bindCave(definition, home);
  function typed(state: ReturnType<typeof cave.initial>, key: string) {
    const steps = cave.typedSteps(state, key, "solo", "Visitor 1");
    let step = steps.next();
    while (!step.done) step = steps.next(step.value.fallback);
    return step.value;
  }
  function play(state: ReturnType<typeof cave.initial>, key: string) {
    const result = typed(state, key);
    if (!result.ok) throw new Error(`${key}: ${result.reason}`);
    return result.state;
  }
  const mouth = play(play(cave.initial(), "take:cave.key"), "go:mouth");
  // Two stones lie here; the typed key takes the one its id names, with no "Which one?".
  expect(cave.view(play(mouth, "take:cave.stone")).inventory).toEqual(["key", "singing stone"]);
  // A name is no key: text never resolves on the typed path.
  expect(typed(mouth, "take grey stone")).toEqual({
    ok: false,
    reason: "You cannot do that here.",
  });
  expect(typed(mouth, "go mouth")).toEqual({ ok: false, reason: "You cannot do that here." });
});
