import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { createPrivateGameWorld } from "../src/index.js";
import { caveFixture } from "./cave-fixture.js";

const { definition } = await caveFixture();
let issued = 0;
const issuer = {
  issue() {
    issued++;
    return { gameId: `game-${issued}`, guestId: `guest-${issued}` };
  },
};
const world = createPrivateGameWorld(definition, issuer);
const cave = world.cave(issuer);

it("binds a private copy to its issued guest and checks the host journal on resume", () => {
  expect(() => world.cave({ ...issuer })).toThrow("Untrusted game issuer");
  const first = cave.start();
  const second = cave.start();
  expect(first.act("go mouth")).toEqual({ ok: false, reason: "Bring the key." });
  first.act("take key");
  expect(first.journal()).toMatchObject([
    { mode: "private", gameId: "game-1", actor: "guest-1", turn: 1, command: "take key" },
  ]);
  expect(second.view().inventory).toEqual([]);
  expect(second.act("take key").ok).toBe(true);
  expect(cave.resume(first, first.journal()).view().inventory).toEqual(["key"]);
  expect(() => cave.resume(second, first.journal())).toThrow("Inconsistent cave journal");
});

it("recalls an abandoned key, preserves its holder's treasure and replays a shared victory", () => {
  const board = cave.shared("mine");
  const a = decodeOpaqueId("alice", "SubjectId");
  const b = decodeOpaqueId("bob", "SubjectId");
  const alice = board.visitor(a);
  const bob = board.visitor(b);
  alice.act("take key");
  expect(bob.act("take key").ok).toBe(false);
  alice.act("go mouth");
  alice.act("take singing stone");
  expect(bob.view()).toMatchObject({
    goal: "Bring the singing stone home.",
    remaining: ["singing stone"],
    inventory: [],
    score: 0,
  });
  bob.act("recall key");
  expect(board.journal()[3]).toMatchObject({
    mode: "shared",
    actor: "bob",
    events: [
      { kind: "recall", holder: "alice", itemId: "cave.key" },
      { kind: "walk", actorId: "cave.tinker", place: "cave.mouth" },
    ],
  });
  expect(alice.view()).toMatchObject({ place: "cave.hut", inventory: ["singing stone"] });
  expect(bob.act("take key").ok).toBe(true);
  alice.act("deposit singing stone");
  expect(alice.view()).toMatchObject({ score: 1, credit: 1, remaining: [], won: true });
  expect(bob.view()).toMatchObject({ score: 1, credit: 0, inventory: ["key"], won: true });
  const history = board.journal();
  expect(history.map((r) => r.actor)).toEqual([a, a, a, b, b, a]);
  const replay = cave.shared("mine", history);
  expect(replay.visitor(a).view()).toEqual(alice.view());
  expect(replay.visitor(b).view()).toEqual(bob.view());
  expect(() => cave.shared("mine", history.with(3, { ...history[3]!, events: [] }))).toThrow(
    "Inconsistent cave journal",
  );
});

it("renews a hunt on the first accepted command and explains its cause on replay", async () => {
  const { definition } = await caveFixture(false, "renewal");
  const games = createPrivateGameWorld(definition, issuer).cave(issuer);
  const board = games.shared("mine");
  const a = decodeOpaqueId("alice", "SubjectId");
  const alice = board.visitor(a);
  expect(alice.act("go mouth").ok).toBe(false);
  alice.act("take key");
  board.visitor(a).act("go mouth");
  const history = board.journal();
  const renewal = {
    kind: "renewal",
    actor: "alice",
    rule: "per-visitor",
    cause: "first-accepted-command",
    turn: 1,
  } as const;
  expect(history.flatMap((r) => r.events.filter((e) => e.kind === "renewal"))).toEqual([renewal]);
  expect(games.shared("mine", history).visitor(a).act("why?")).toMatchObject({
    ok: true,
    record: {
      events: [],
      message:
        "alice's first accepted command on turn 1 renewed the treasures and puzzles under the per-visitor rule.",
    },
  });
  expect(() =>
    games.shared(
      "mine",
      history.with(0, {
        ...history[0]!,
        events: [{ ...renewal, turn: 2 }, ...history[0]!.events.slice(1)],
      }),
    ),
  ).toThrow("Inconsistent cave journal");
});

it("lets another visitor win with a humming stone while a lantern burns below", async () => {
  const { definition } = await caveFixture(false, "renewal");
  const games = createPrivateGameWorld(definition, issuer).cave(issuer);
  const board = games.shared("mine");
  const a = decodeOpaqueId("alice", "SubjectId");
  const alice = board.visitor(a);
  for (const command of [
    "take key",
    "go mouth",
    "take humming stone",
    "go hut",
    "take lantern",
    "go mouth",
    "go seep",
    "go stairs",
    "use key on gate",
    "light",
    "go ledge",
  ])
    expect(alice.act(command).ok).toBe(true);
  const below = alice.view();
  expect(below).toMatchObject({
    place: "cave.ledge",
    lit: true,
    burningLanterns: ["alice"],
    inventory: ["lantern", "key", "humming stone"],
    won: false,
  });
  const bob = board.visitor(decodeOpaqueId("bob", "SubjectId"));
  expect(bob.view()).toMatchObject({ burningLanterns: ["alice"], lit: false });
  for (const command of [
    "take key",
    "go mouth",
    "take humming stone",
    "go hut",
    "deposit humming stone",
  ])
    expect(bob.act(command).ok).toBe(true);
  expect(bob.view()).toMatchObject({ credit: 1, won: true, burningLanterns: ["alice"] });
  expect(games.shared("mine", board.journal()).visitor(a).view()).toEqual(below);
});

it("leaves the stone on a live pass and reconstructs that choice without the chooser", async () => {
  const game = cave.start();
  game.act("take key");
  game.act("go mouth");
  game.act("wait");
  await game.actLive("wait", async () => "pass");
  const history = game.journal();
  const turn = history[3]!;
  const choice = {
    actorId: "cave.tinker",
    pointId: "tinker.collect",
    options: [
      {
        key: "exchange_0",
        description: "Take cave.stone (hum) to cave.seep and leave cave.pin in cave.mouth.",
      },
      { key: "pass", description: "Leave everything in place." },
    ],
    fallback: "exchange_0",
    status: "picked",
    modelChoice: "pass",
    choice: "pass",
  } as const;
  expect(turn.decisions).toEqual([choice]);
  const resumed = cave.resume(game, history);
  expect(resumed.view().visible).toEqual(["singing stone", "grey stone", "tinker"]);
  expect(resumed.journal()).toEqual(history);
  expect(() =>
    cave.resume(
      game,
      history.with(3, {
        ...turn,
        decisions: [{ ...choice, options: choice.options.slice(1) }],
      }),
    ),
  ).toThrow("Inconsistent decision journal");
});

it("takes the fixed exchange when off, unavailable or given an invented option", async () => {
  for (const status of ["off", "unavailable", "invalid"]) {
    const game = cave.start();
    game.act("take key");
    game.act("go mouth");
    game.act("wait");
    if (status === "off") game.act("wait");
    else
      await game.actLive("wait", async (point) => {
        if (status === "unavailable") throw new Error("offline");
        Object.assign(point.options[0]!, { key: "take_key" });
        return "take_key";
      });
    expect(game.journal()[3]!.decisions).toMatchObject([
      { status, modelChoice: null, choice: "exchange_0" },
    ]);
    expect(cave.resume(game, game.journal()).view().visible).toEqual([
      "grey stone",
      "pin",
      "tinker",
    ]);
  }
});

it("discards a shared answer if another visitor advanced the board", async () => {
  const board = cave.shared("race");
  const alice = board.visitor(decodeOpaqueId("alice", "SubjectId"));
  const bob = board.visitor(decodeOpaqueId("bob", "SubjectId"));
  alice.act("wait");
  alice.act("wait");
  alice.act("wait");
  const pending = alice.actLive("wait", async () => "pass");
  bob.act("wait");
  expect(await pending).toEqual({ ok: false, reason: "The board changed." });
  expect(board.journal().map((turn) => turn.actor)).toEqual(["alice", "alice", "alice", "bob"]);
});
