import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { createPrivateGameWorld, type GameAction } from "../src/index.js";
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
  expect(board.journalSize()).toBe(6);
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
        description: "Take the singing stone (hum) to the seep and leave the pin in the mouth.",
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

it("shares drop memory across renewed hunts while keeping personal patrols", async () => {
  const { definition } = await caveFixture(false, "renewal");
  const games = createPrivateGameWorld(definition, issuer).cave(issuer);
  const board = games.shared("learning");
  const alice = board.visitor(decodeOpaqueId("alice", "SubjectId"));
  const b = decodeOpaqueId("bob", "SubjectId");
  const bob = board.visitor(b);
  for (const visitor of [alice, bob, alice]) {
    visitor.act("take key");
    visitor.act("drop key");
  }
  const history = board.journal();
  expect(history.map((r) => r.events[0]!.kind)).toEqual([
    "renewal",
    "walk",
    "renewal",
    "walk",
    "walk",
    "inspect",
  ]);
  expect(history[5]!.events[1]).toMatchObject({ kind: "walk", place: "cave.mouth" });
  const resumed = games.shared("learning", history);
  resumed.visitor(b).act("take key");
  expect(resumed.journal()[6]!.events).toMatchObject([
    { kind: "inspect", place: "cave.hut", found: ["cave.lantern"] },
    { kind: "walk", place: "cave.seep" },
  ]);
});

it("looks first at the third shared drop and explains the reconstructed round", () => {
  const board = cave.shared("learning");
  const alice = board.visitor(decodeOpaqueId("alice", "SubjectId"));
  const bob = board.visitor(decodeOpaqueId("bob", "SubjectId"));
  for (const visitor of [alice, bob]) {
    visitor.act("take key");
    visitor.act("drop key");
  }
  expect(alice.act("drop key").ok).toBe(false);
  alice.act("take key");
  expect(
    board
      .journal()
      .flatMap((r) => r.events)
      .filter((e) => e.kind === "inspect"),
  ).toEqual([]);
  alice.act("drop key");
  expect(board.journal()[5]!.events).toEqual([
    {
      kind: "inspect",
      actorId: "cave.tinker",
      place: "cave.hut",
      route: ["cave.seep", "cave.mouth", "cave.hut", "cave.mouth", "cave.seep"],
      found: ["cave.lantern", "cave.key"],
    },
    { kind: "walk", actorId: "cave.tinker", place: "cave.stairs" },
  ]);
  const history = board.journal();
  const restored = cave.shared("learning", history);
  const visitor = restored.visitor(decodeOpaqueId("bob", "SubjectId"));
  expect(visitor.why()).toEqual([
    "cave.tinker looked in cave.hut first because visitors left things there three times.",
    "cave.tinker walked to cave.stairs, the next stop on his patrol.",
  ]);
  expect(visitor.why(4)).toEqual([
    "cave.tinker walked to cave.mouth, the next stop on his patrol.",
    "cave.tinker (Models off, using the fallback): Take the singing stone (hum) to the seep and leave the pin in the mouth.",
  ]);
  expect(restored.journal()).toEqual(history);
  visitor.act("talk");
  expect(visitor.why()[0]).toBe(
    "cave.hermit (Models off, using the fallback): Decline to confide in bob.",
  );
  expect(restored.journal()[6]!.events[1]).toMatchObject({ kind: "inspect", place: "cave.hut" });
});

it("explains a pass and a corner response from their recorded choices", async () => {
  const game = cave.start();
  for (const command of ["take key", "go mouth", "wait"]) game.act(command);
  await game.actLive("wait", async () => "pass");
  expect(game.why()[1]).toBe("cave.tinker (Model choice): Leave everything in place.");
  await game.actLive("corner tinker", async () => "invented");
  expect(game.why()[0]).toBe(
    "cave.tinker (Invalid choice, using the fallback): The tinker slips past you and runs.",
  );
});

it("tells a player only what acted in their room, in the pack's own names", () => {
  const renamed = { "cave.tinker": "magpie", "cave.lantern": "lamp", "cave.seep": "Bell hall" };
  const rename = <T extends { id: string; name: string }>(x: T) => ({
    ...x,
    name: renamed[x.id as keyof typeof renamed] ?? x.name,
  });
  const { policy } = definition;
  const game = createPrivateGameWorld(
    {
      ...definition,
      policy: {
        ...policy,
        entities: policy.entities.map(rename),
        spaces: policy.spaces.map(rename),
      },
    },
    issuer,
  ).start(issuer);
  const id = (name: string) => decodeOpaqueId(`cave.${name}`, "ObjectId");
  const words: string[] = [];
  const act = (action: GameAction) => {
    const { sounds = [], speech = [], explanations = [], refusal } = game.act(action);
    words.push(...sounds, ...speech.map((s) => s.text), ...explanations, refusal?.reason ?? "");
    return [...sounds, ...explanations];
  };
  act({ kind: "pickup", objectId: id("lantern") });
  expect(act({ kind: "light", target: id("lantern") })).toEqual(["Your lamp shines."]);
  act({ kind: "pickup", objectId: id("key") });
  // The magpie's walk to the seep and the stairs stays hidden; its arrival and trade do not.
  expect(act({ kind: "move", exit: "mouth" })).toEqual([
    "A cool draft slips through the cave mouth.",
    "The magpie arrives, making the rounds.",
    "The magpie takes the singing stone and leaves the pin.",
  ]);
  const listened = game.snapshot().journal.length + 1;
  expect(act({ kind: "listen" })).toEqual([
    "Sounds from the Bell hall grow louder toward seep.",
    "The magpie moves on, making the rounds.",
  ]);
  expect(game.explanations!(listened, "operator")).toEqual([
    "cave.tinker walked to cave.seep, the next stop on his patrol.",
  ]);
  for (const _ of [1, 2, 3]) act({ kind: "wait" });
  expect(act({ kind: "talk", characterId: "cave.tinker" })).toContain(
    "The magpie slips past you and runs.",
  );
  expect(act({ kind: "extinguish", target: id("lantern") })).toEqual(["Your lamp goes out."]);
  act({ kind: "pickup", objectId: id("nothing") });
  for (const entry of game.snapshot().journal)
    if (entry.kind === "perception" && "text" in entry.perception)
      words.push(entry.perception.text);
  expect(words.join(" ")).not.toMatch(
    /tinker|choir|lantern|referee|budget|model|fallback|cave[.]/iu,
  );
});

it("refuses a whisper in a cave, alone or on a shared board, without taking a turn", () => {
  const whisper = { kind: "whisper", personId: "p1", text: "psst" } as const;
  const alone = world.start(issuer);
  const board = world.sharedCave(issuer)("board-whisper").visitor("alice");
  for (const game of [alone, board]) {
    const before = game.read().turn;
    expect(game.act(whisper).refusal).toEqual({
      code: "policy-denied",
      reason: "This cave does not allow that.",
    });
    expect(game.read().turn).toBe(before);
  }
});

it("keeps a shared board's common score, recall and renewal reasons in structured play", async () => {
  const shared = world.sharedCave(issuer)("board-1");
  const [alice, bob] = ["alice", "bob"].map((s) => shared.visitor(s));
  alice!.act({ kind: "pickup", objectId: decodeOpaqueId("cave.key", "ObjectId") });
  alice!.act({ kind: "move", exit: "mouth" });
  alice!.act({ kind: "pickup", objectId: decodeOpaqueId("cave.stone", "ObjectId") });
  const lantern = { kind: "recall", objectId: decodeOpaqueId("cave.lantern", "ObjectId") } as const;
  expect(bob!.act(lantern).refusal?.code).toBe("unknown-target");
  const key = { kind: "recall", objectId: decodeOpaqueId("cave.key", "ObjectId") } as const;
  expect(bob!.act(key)).not.toHaveProperty("refusal");
  expect(alice!.read()).toMatchObject({ look: { name: "hut" }, inventory: [{ id: "cave.stone" }] });
  const stone = decodeOpaqueId("cave.stone", "ObjectId");
  // Setting a treasure down at home banks nothing, and another member may take it up.
  alice!.act({ kind: "drop", objectId: stone });
  expect(alice!.read()).toMatchObject({ score: 0, credit: 0, inventory: [] });
  expect(bob!.act({ kind: "pickup", objectId: stone })).not.toHaveProperty("refusal");
  expect(bob!.act({ kind: "drop", objectId: stone })).not.toHaveProperty("refusal");
  alice!.act({ kind: "pickup", objectId: stone });
  alice!.act({ kind: "deposit", objectId: stone });
  expect(alice!.read()).toMatchObject({ outcome: "won", score: 1, credit: 1 });
  expect(bob!.read()).toMatchObject({ outcome: "won", score: 1, credit: 0 });

  const { definition: renewing } = await caveFixture(false, "renewal");
  const board = createPrivateGameWorld(renewing, issuer).sharedCave(issuer)("board-2");
  const taken = board
    .visitor("alice")
    .act({ kind: "pickup", objectId: decodeOpaqueId("cave.key", "ObjectId") });
  const renewed = "Your first turn renewed the treasures and puzzles for you.";
  expect(taken.explanations?.[0]).toBe(renewed);
  expect(board.visitor("alice").explanations(1)?.[0]).toBe(renewed);
  expect(board.visitor("alice").explanations(1, "operator")?.[0]).toBe(
    "alice's first accepted command on turn 1 renewed the treasures and puzzles under the per-visitor rule.",
  );
  expect(board.visitor("alice").read().burningLanterns).toEqual([]);
});

it("explains fixed choices and rebinds recorded ones to a copy's guest", async () => {
  const talk = { kind: "talk", characterId: "cave.hermit" } as const;
  const fixed = world.start(issuer);
  expect(fixed.act(talk).explanations).toEqual(["The hermit is not ready to confide in you."]);
  expect(fixed.explanations!(2, "operator")).toEqual(
    expect.arrayContaining([expect.stringMatching(/^cave\.hermit \(Models off/u)]),
  );
  const original = world.start(issuer);
  const decisions = await original.decide!(talk, async (point) =>
    point.pointId === "hermit.trust" ? "doubt" : null,
  );
  original.act(talk, decisions);
  const recorded = original.snapshot().journal.find((entry) => entry.kind === "action");
  if (recorded?.kind !== "action" || !recorded.decisions) throw new Error("Expected choices");
  const copy = world.start(issuer);
  expect(() => world.start(issuer).act(talk, recorded.decisions)).toThrow(
    "Inconsistent decision journal",
  );
  copy.act(talk, recorded.decisions, true);
  const copied = copy.snapshot().journal.find((entry) => entry.kind === "action");
  expect(copied?.kind === "action" && copied.decisions?.map((d) => d.choice)).toEqual(
    recorded.decisions.map((d) => d.choice),
  );
  expect(world.resume(issuer, copy.snapshot().journal).read()).toEqual(copy.read());
});

it("projects the characters' shared movements into each member's own feed", () => {
  const board = world.sharedCave(issuer)("board-feed");
  const [alice, bob] = ["alice", "bob"].map((s) => board.visitor(s));
  const lantern = decodeOpaqueId("cave.lantern", "ObjectId");
  alice!.act({ kind: "pickup", objectId: decodeOpaqueId("cave.key", "ObjectId") });
  expect(alice!.act({ kind: "move", exit: "mouth" })).not.toHaveProperty("refusal");
  for (let i = 0; i < 4; i++) {
    expect(bob!.act({ kind: "pickup", objectId: lantern })).not.toHaveProperty("refusal");
    expect(bob!.act({ kind: "drop", objectId: lantern })).not.toHaveProperty("refusal");
  }
  // Alice, waiting at the mouth, perceives the tinker's comings and goings on Bob's turns.
  const seen = alice!.perceptions(0).map((p) => [p.cause, p.perception.kind]);
  expect(seen).toEqual([
    [4, "arrived"],
    [4, "act"],
    [5, "left"],
    [8, "arrived"],
    [9, "left"],
  ]);
  // Bob, a member at home since he came, perceives Alice leave; his own turns are his.
  const alicePerson = { id: "alice", name: "another visitor", kind: "visitor" };
  expect(bob!.perceptions(0)).toEqual([
    { position: 1, cause: 2, perception: { kind: "left", person: alicePerson } },
  ]);
  // A board rebuilt from its journal projects the same feed.
  const replayed = world
    .sharedCave(issuer)("board-feed", board.journal(), board.members())
    .visitor("alice");
  expect(replayed.perceptions(0)).toEqual(alice!.perceptions(0));
});

it("projects another visitor's turns from the viewer's own tinker under per-visitor renewal", async () => {
  const { definition: renewing } = await caveFixture(false, "renewal");
  const shared = createPrivateGameWorld(renewing, issuer).sharedCave(issuer);
  const board = shared("board-own");
  const [alice, bob] = ["alice", "bob"].map((s) => board.visitor(s));
  alice!.act({ kind: "pickup", objectId: decodeOpaqueId("cave.key", "ObjectId") });
  expect(alice!.act({ kind: "move", exit: "mouth" })).not.toHaveProperty("refusal");
  const own = alice!.read();
  // Bob's tinker walks through the mouth and trades there; Alice's own tinker stays put.
  for (let i = 0; i < 4; i++) expect(bob!.act({ kind: "wait" })).not.toHaveProperty("refusal");
  const walks = board.journal().flatMap((r) => r.events.filter((e) => e.kind === "walk"));
  expect(walks).toContainEqual(expect.objectContaining({ place: "cave.mouth" }));
  expect(alice!.read()).toMatchObject({ people: own.people, look: own.look });
  expect(alice!.perceptions(0)).toEqual([]);
  expect(
    shared("board-own", board.journal(), board.members()).visitor("alice").perceptions(0),
  ).toEqual([]);
  // Bob walks into Alice's place: she perceives him arrive, then leave, and not his walk on.
  const visitor = { id: "bob", name: "another visitor", kind: "visitor" };
  bob!.act({ kind: "pickup", objectId: decodeOpaqueId("cave.key", "ObjectId") });
  expect(bob!.act({ kind: "move", exit: "mouth" })).not.toHaveProperty("refusal");
  expect(alice!.perceptions(0)).toMatchObject([
    { perception: { kind: "arrived", person: visitor } },
  ]);
  expect(alice!.read().people).toContainEqual(visitor);
  expect(bob!.act({ kind: "move", exit: "seep" })).not.toHaveProperty("refusal");
  expect(bob!.act({ kind: "move", exit: "mouth" })).not.toHaveProperty("refusal");
  expect(bob!.act({ kind: "move", exit: "hut" })).not.toHaveProperty("refusal");
  const arrivals = alice!.perceptions(0).map(({ perception }) => perception);
  expect(arrivals).toEqual(
    ["arrived", "left", "arrived", "left"].map((kind) => ({ kind, person: visitor })),
  );
  expect(alice!.read().people).not.toContainEqual(visitor);
  expect(
    shared("board-own", board.journal(), board.members()).visitor("alice").perceptions(0),
  ).toEqual(alice!.perceptions(0));
});

it("feeds a member who came before any turn of their own, live and after replay", async () => {
  const { definition: renewing } = await caveFixture(false, "renewal");
  const shared = createPrivateGameWorld(renewing, issuer).sharedCave(issuer);
  const board = shared("board-joined");
  // Bob leaves home first; Alice then comes to the board at home and takes no turn.
  const bob = board.visitor("bob");
  bob.act({ kind: "pickup", objectId: decodeOpaqueId("cave.key", "ObjectId") });
  expect(bob.act({ kind: "move", exit: "mouth" })).not.toHaveProperty("refusal");
  const alice = board.visitor("alice");
  expect(board.members()).toContainEqual({ subject: "alice", at: board.journalSize() });
  expect(alice.perceptions(0)).toEqual([]);
  expect(bob.act({ kind: "move", exit: "hut" })).not.toHaveProperty("refusal");
  const visitor = { id: "bob", name: "another visitor", kind: "visitor" };
  expect(alice.read().people).toContainEqual(visitor);
  const arrival = [{ kind: "arrived", person: visitor }];
  expect(alice.perceptions(0).map(({ perception }) => perception)).toEqual(arrival);
  const replayed = shared("board-joined", board.journal(), board.members()).visitor("alice");
  expect(replayed.perceptions(0)).toEqual(alice.perceptions(0));
});

it("refuses a referee action on a shared board as referee-off", async () => {
  const { definition: renewing } = await caveFixture(false, "renewal");
  const board = createPrivateGameWorld(renewing, issuer).sharedCave(issuer)("board-referee");
  expect(
    board.visitor("alice").act({ kind: "referee", action: "look for something" }),
  ).toMatchObject({ refusal: { code: "referee-off" } });
});

it("opens a gate with whichever of its guards' tools the visitor uses", async () => {
  const { definition: gates } = await caveFixture(false, "two-gates");
  const game = createPrivateGameWorld(gates, issuer).start(issuer);
  const id = (name: string) => decodeOpaqueId(`cave.${name}`, "ObjectId");
  for (const action of [
    { kind: "pickup", objectId: id("key") },
    { kind: "pickup", objectId: id("lantern") },
    { kind: "move", exit: "mouth" },
    { kind: "move", exit: "seep" },
    { kind: "move", exit: "stairs" },
  ] as const)
    expect(game.act(action)).not.toHaveProperty("refusal");
  const use = { kind: "use", targetId: id("gate"), use: "open" } as const;
  expect(game.act({ ...use, toolId: id("lantern") })).not.toHaveProperty("refusal");
  expect(game.act({ ...use, toolId: id("key") })).not.toHaveProperty("refusal");
  expect(game.act({ ...use, toolId: id("stone") }).refusal?.code).toBe("not-held");
});

it("shows a private cave's place, things and accepted actions and wins it by their ids", () => {
  const game = world.start(issuer);
  const first = game.scene();
  expect(first.place).toMatchObject({ id: expect.stringMatching(/^visitor-place-\d+$/u) });
  expect(first.things.length).toBeGreaterThan(0);
  expect(first.actions.length).toBeGreaterThan(0);
  // Play only what a scene offers, by the ids it lists: take, then walk and deposit to win.
  const ids = (scene: ReturnType<typeof game.scene>) => new Set(scene.things.map(({ id }) => id));
  const order = ["deposit", "pickup", "move"] as const;
  const visited = new Set<string>();
  for (let turn = 0; turn < 40 && game.read().outcome !== "won"; turn++) {
    const scene = game.scene();
    const listed = ids(scene);
    for (const action of scene.actions)
      for (const [field, value] of Object.entries(action))
        if (["objectId", "containerId", "toolId", "targetId", "target"].includes(field))
          expect(listed.has(String(value))).toBe(true);
    const pick =
      order
        .flatMap((kind) => scene.actions.filter((action) => action.kind === kind))
        .find(
          (action) => action.kind !== "move" || !visited.has(`${scene.place?.id}:${action.exit}`),
        ) ?? scene.actions.find((action) => action.kind === "move");
    if (!pick) throw new Error("The cave offers nothing to do");
    if (pick.kind === "move") visited.add(`${scene.place?.id}:${pick.exit}`);
    const answer = game.act(pick);
    expect(answer.refusal).toBeUndefined();
    // The cave's own words for what the turn did.
    if (pick.kind === "deposit")
      expect(answer.sounds).toEqual([expect.stringMatching(/^You deposit the /u)]);
  }
  expect(game.read()).toMatchObject({ outcome: "won", score: 1 });
  expect(game.scene().actions).toEqual([]);
  // Another guest's cave is untouched.
  expect(world.start(issuer).read()).toMatchObject({ outcome: "playing", score: 0 });
});
