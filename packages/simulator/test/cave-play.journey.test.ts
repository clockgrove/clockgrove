import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { createPrivateGameWorld, type GameAction } from "../src/index.js";
import { engineFixture } from "./engine-fixture.js";

const { definition } = await engineFixture();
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
    { gameId: "game-1", actor: "guest-1", turn: 1, command: "take key" },
  ]);
  expect(second.view().inventory).toEqual([]);
  expect(second.act("take key").ok).toBe(true);
  expect(cave.resume(first, first.journal()).view().inventory).toEqual(["key"]);
  expect(() => cave.resume(second, first.journal())).toThrow("Inconsistent cave journal");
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

it("refuses a whisper in a cave without taking a turn", () => {
  const whisper = { kind: "whisper", personId: "p1", text: "psst" } as const;
  const game = world.start(issuer);
  expect(game.act(whisper).refusal).toEqual({
    code: "policy-denied",
    reason: "This cave does not allow that.",
  });
  expect(game.read().turn).toBe(0);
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
  // The hermit knows the visitor by name, never by guest id.
  expect(recorded.decisions[0]!.options[0]!.description).toBe(
    "Trust Visitor 1. The fork is missing.",
  );
  copy.act(talk, recorded.decisions, true);
  const copied = copy.snapshot().journal.find((entry) => entry.kind === "action");
  expect(copied?.kind === "action" && copied.decisions?.map((d) => d.choice)).toEqual(
    recorded.decisions.map((d) => d.choice),
  );
  expect(world.resume(issuer, copy.snapshot().journal).read()).toEqual(copy.read());
});

it("opens a gate with whichever of its guards' tools the visitor uses", async () => {
  const { definition: gates } = await engineFixture(false, "two-gates");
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
