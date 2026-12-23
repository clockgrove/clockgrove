import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { caveFixture } from "../cave-fixture.js";
import { writeLighthouseGame } from "../fixtures/winnability.js";
import {
  readEnvelope,
  runExecutable,
  stableBytes,
  temporaryDirectory,
  unguarded,
} from "./helpers.js";

const pickup = { kind: "pickup", objectId: "beacon.hammer" };
const north = { kind: "move", exit: "north" };
const up = { kind: "move", exit: "up" };

const caveKey = {
  past: "cave.hut/mouth",
  by: "key",
  with: "cave.key",
  written: true,
  words: "The way mouth from hut lets you past with its key, the key.",
};
const caveRoutes = {
  goals: [
    {
      goal: "win",
      kind: "win",
      routes: [{ written: true, ways: [caveKey], turns: 5, words: caveKey.words }],
    },
  ],
  complete: true,
  checked: 17460,
  words: "These are all the routes to each goal.",
};

async function lighthouse(
  game: unknown,
  layout: "cyclic" | "trap" | "forward" | "forward-with-desk-strikes" = "cyclic",
) {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeLighthouseGame(path, game, layout);
  return async () => {
    const run = await runExecutable(["pack", "winnability", "--pack", path]);
    expect(run.stderr).toBe("");
    const envelope = readEnvelope(run.stdout);
    expect(run.exitCode).toBe(envelope.exitCode);
    return envelope;
  };
}

it("prints a repeatable shortest walkthrough for all required points", async () => {
  const game = {
    points: [
      { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
      { id: "light", when: { kind: "moved", spaceId: "beacon.tower" } },
    ],
    win: { points: ["charts", "light"] },
  };
  const check = await lighthouse(game, "forward");
  const first = await check();
  expect(first.exitCode).toBe(0);
  expect(first.result).toEqual({
    walkthrough: [north, up],
    routes: unguarded("charts", "light"),
  });
  expect(stableBytes(await check())).toEqual(stableBytes(first));

  // A strike that changes nothing repeats a position; that wastes turns but traps nothing.
  const withStrikes = await lighthouse(game, "forward-with-desk-strikes");
  const struck = await withStrikes();
  expect(struck.exitCode).toBe(0);
  expect(struck.result).toEqual({
    walkthrough: [north, up],
    routes: unguarded("charts", "light"),
  });
});

it("finds the shortest win in a world the player can walk back through", async () => {
  const check = await lighthouse({
    points: [
      { id: "tool", when: pickup },
      { id: "light", when: { kind: "moved", spaceId: "beacon.tower" } },
    ],
    win: { points: ["tool", "light"] },
  });
  const run = await check();
  expect(run.exitCode).toBe(0);
  expect(run.result).toEqual({
    walkthrough: [pickup, north, up],
    routes: unguarded("tool", "light"),
  });
});

it("identifies an unreachable store goal even with a winning route", async () => {
  const goal = { id: "oil", when: { kind: "moved", spaceId: "beacon.store" } };
  const check = await lighthouse({ points: [goal], win: pickup });
  const failure = await check();
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("UNREACHABLE_GOAL");
  expect(failure.result).toEqual({
    spaceId: "beacon.hall",
    step: "start",
    route: [],
    goals: [goal],
    // Nothing is in the way of the win; the store has no route.
    routes: {
      ...unguarded("oil"),
      goals: [{ goal: "oil", kind: "point", routes: [] }, unguarded().goals[0]],
    },
  });
});

it("reports the one-way step that strands the player away from the hammer", async () => {
  const check = await lighthouse({ win: pickup }, "trap");
  const failure = await check();
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TRAPPED");
  const how = {
    lost: [{ goal: "win", kind: "win" }],
    lasting: ["You can never get back to Lighthouse hall."],
    words: "After it, the win can no longer be reached. You can never get back to Lighthouse hall.",
  };
  expect(failure.result).toEqual({
    spaceId: "beacon.gallery",
    step: north,
    route: [north],
    goals: [],
    how,
    traps: [{ spaceId: "beacon.hall", step: north, route: [north], how }],
    routes: unguarded(),
  });
});

it("finds a sensory win from the installed visitor policy", async () => {
  const check = await lighthouse({ win: { kind: "sensed", sense: "listen" } }, "forward");
  const run = await check();
  expect(run.exitCode).toBe(0);
  expect(run.result).toEqual({ walkthrough: [{ kind: "listen" }], routes: unguarded() });
});

it("finds a win from every cave position including every confirmed death recovery", async () => {
  const run = await runExecutable([
    "pack",
    "winnability",
    "--pack",
    "packages/simulator/test/fixtures/expedition",
  ]);
  expect(run.stderr).toBe("");
  expect(run.exitCode).toBe(0);
  expect(readEnvelope(run.stdout).result).toEqual({
    positions: 3313,
    deaths: { wait: 360, light: 162, extinguish: 135, "take stone": 45 },
    recoveries: 119,
    walkthrough: [
      "take lantern",
      "go mouth",
      "go seep",
      "go stairs",
      "go ledge",
      "light",
      "go gallery",
      "take stone",
      "go ledge",
      "go stairs",
      "go seep",
      "go mouth",
      "go hut",
    ],
    routes: { ...unguarded(), checked: 3313 },
  });
});

async function caveCheck(
  trap = false,
  variant?: "stairs" | "recall-trap" | "spent-pin" | "renewal",
  command: "winnability" | "winnability-worst-case" = "winnability",
) {
  const { source } = await caveFixture(trap, variant);
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeFile(join(path, "manifest.json"), encodeResource(source.manifest));
  for (const [name, bytes] of Object.entries(source.resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const run = await runExecutable(["pack", command, "--pack", path]);
  expect(run.stderr).toBe("");
  expect(run.exitCode).toBe(
    (command === "winnability-worst-case" && variant === "stairs") ||
      trap ||
      variant === "recall-trap" ||
      variant === "spent-pin"
      ? 1
      : 0,
  );
  return readEnvelope(run.stdout);
}

it("checks every reachable cave position as the tinker walks and trades", async () => {
  expect((await caveCheck()).result).toEqual({
    positions: 17460,
    shared: { boards: 49201, simultaneous: 40128, simultaneousExchanges: 3341 },
    walkthrough: ["take key", "go mouth", "take singing stone", "go hut", "deposit singing stone"],
    routes: caveRoutes,
  });
});

it("checks personal wins for visitors arriving mid-game and after victory", async () => {
  expect((await caveCheck(false, "renewal")).result).toEqual({
    positions: 17460,
    shared: { midGame: true, afterWin: true },
    walkthrough: ["take key", "go mouth", "take humming stone", "go hut", "deposit humming stone"],
    routes: caveRoutes,
  });
});

it("reports a shortest route into a gallery with no return even when victory is possible", async () => {
  const failure = await caveCheck(true);
  expect(failure.refusal?.code).toBe("TRAPPED");
  const route = [
    "take lantern",
    "take key",
    "go mouth",
    "go seep",
    "go stairs",
    "use key on gate",
    "light",
    "go ledge",
    "go gallery",
  ];
  const how = {
    lost: [{ goal: "win", kind: "win" }],
    lasting: ["You can never get back to ledge."],
    words: "After it, the win can no longer be reached. You can never get back to ledge.",
  };
  expect(failure.result).toEqual({
    route,
    step: "go gallery",
    how,
    traps: [{ step: "go gallery", route, how }],
    routes: caveRoutes,
    state: {
      visitors: [{ actor: "solo", place: "cave.gallery" }],
      locations: [
        { holder: "solo" },
        { holder: "solo" },
        { room: "cave.seep" },
        { room: "cave.mouth" },
        { room: "cave.seep" },
        { room: "cave.mouth" },
      ],
      lit: true,
      opened: [2],
      phase: 1,
      collected: ["cave.stone"],
      won: false,
    },
  });
});

it("checks an exchanged treasure recalled behind an impassable entrance", async () => {
  expect((await caveCheck(false, "stairs")).result).toMatchObject({ positions: 1876 });
});

it("rejects reliance on a tinker who can always pass", async () => {
  // The visitor must carry the key. Only the tinker can bring the stone
  // across the stairs' zero-load guard.
  const failure = await caveCheck(false, "stairs", "winnability-worst-case");
  expect(failure.refusal?.code).toBe("TRAPPED");
  expect(failure.result).toMatchObject({
    route: [],
    state: { phase: 0, collected: [], won: false },
  });
});

it("rejects a shared recovery that bypasses the only way to open the return passage", async () => {
  // Alice takes the grey stone on the stairs. Bob recalls her key, bringing her
  // home before she opens the exit. Banking the grey stone strands the other one.
  const failure = await caveCheck(false, "recall-trap");
  expect(failure.refusal?.code).toBe("UNPROVEN_RECOVERY");
  expect(failure.result).toMatchObject({
    state: {
      opened: [],
      locations: [
        { room: "cave.hut" },
        { room: "cave.hut" },
        { room: "cave.ledge" },
        { credit: "solo" },
        { room: "cave.seep" },
        "tinker",
      ],
    },
  });
});

it("cannot spend the same pin twice to recover a treasure after shared recall", async () => {
  // The tinker trades his only pin for the key before reaching the ledge.
  // Once the gate tool is banked, he cannot trade again to rescue the stone.
  const failure = await caveCheck(false, "spent-pin");
  expect(failure.refusal?.code).toBe("UNPROVEN_RECOVERY");
  expect(failure.result).toMatchObject({
    state: {
      collected: ["cave.key"],
      locations: [
        { room: "cave.hut" },
        { room: "cave.seep" },
        { room: "cave.ledge" },
        { credit: "solo" },
        { room: "cave.seep" },
        { room: "cave.stairs" },
      ],
    },
  });
});
