import { expect, it, onTestFinished } from "vitest";
import { findRoutes, type Way } from "../../cli/routes.js";
import { lighthouseSource, writeLighthouseGame, writePack } from "../fixtures/winnability.js";
import { type Envelope, readEnvelope, runExecutable, temporaryDirectory } from "./helpers.js";

// The lighthouse hall holds the Hammer and the Axe; north is the gallery. A lock on the way north
// opens with the Hammer and stands 60 kilogram-force: an ordinary body pushes 40, twice that with
// the Axe, which pries.
const gate = {
  id: "beacon.blue-door",
  kind: "lock",
  on: { spaceId: "beacon.hall", exit: "north" },
  keyId: "beacon.hammer",
  withstands: 60,
};
const charts = { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } };

interface Report {
  readonly goals: readonly { readonly routes: readonly { readonly words: string }[] }[];
  readonly closed?: unknown;
  readonly complete: boolean;
  readonly checked: number;
}
const routesOf = (envelope: Envelope) => (envelope.result as { routes: Report }).routes;

async function check(path: string, ...options: string[]) {
  const run = await runExecutable(["pack", "winnability", "--pack", path, ...options]);
  expect(run.stderr).toBe("");
  const envelope = readEnvelope(run.stdout);
  expect(run.exitCode).toBe(envelope.exitCode);
  return envelope;
}

/**
 * The lighthouse with `game`. Each place `exits` names has those exits instead of its own, and
 * lets anyone in.
 */
async function beacon(game: object, exits: Record<string, object[]> = {}) {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  const source = await lighthouseSource((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => {
      if (!exits[space.id]) return space;
      const { denyEntry: _denyEntry, ...open } = space;
      return { ...open, exits: exits[space.id] };
    }),
    // Only the Hammer and the Axe can be handled, so the search stays small.
    entities: policy.entities.flatMap((item) => {
      if (item.id === "beacon.axe-01") return [{ ...item, toolUses: ["pry" as const] }];
      return ["beacon.chair", "beacon.chest", "beacon.desk", "beacon.glass"].includes(item.id)
        ? []
        : [item];
    }),
    game,
  }));
  await writePack(path, source);
  return path;
}

const gated = (fastening: object) =>
  beacon({ points: [charts], win: { points: ["charts"] }, fastenings: [fastening] });

const byKey = {
  written: true,
  ways: [
    {
      past: "beacon.blue-door",
      by: "key",
      with: "beacon.hammer",
      written: true,
      words: "The lock on the way north from Lighthouse hall opens with its key, the Hammer.",
    },
  ],
  turns: 3,
  words: "The lock on the way north from Lighthouse hall opens with its key, the Hammer.",
};
const forced = {
  written: false,
  ways: [
    {
      past: "beacon.blue-door",
      by: "force",
      with: "beacon.axe-01",
      written: false,
      words: "The lock on the way north from Lighthouse hall can be forced with the Axe.",
    },
  ],
  turns: 3,
  words: "The lock on the way north from Lighthouse hall can be forced with the Axe.",
};
const chartsGoal = { goal: "charts", kind: "point" };
const win = { goal: "win", kind: "win" };

it("lists the routes the general rules allow to each goal and marks the forced one unwritten", async () => {
  const run = await check(await gated(gate));
  expect(run.exitCode).toBe(0);
  expect(routesOf(run)).toEqual({
    goals: [
      { ...chartsGoal, routes: [byKey, forced] },
      { ...win, routes: [byKey, forced] },
    ],
    complete: true,
    checked: expect.any(Number),
    words: "These are all the routes to each goal.",
  });
});

it("a seal closes the forced route, and the check shows the route it closed", async () => {
  const run = await check(await gated({ ...gate, sealed: true }));
  expect(run.exitCode).toBe(0);
  const { goals, closed, complete } = routesOf(run);
  expect(goals).toEqual([
    { ...chartsGoal, routes: [byKey] },
    { ...win, routes: [byKey] },
  ]);
  expect(closed).toEqual([
    { ...chartsGoal, route: forced, sealedBy: ["beacon.blue-door"] },
    { ...win, route: forced, sealedBy: ["beacon.blue-door"] },
  ]);
  expect(complete).toBe(true);
});

it("routes: lists a forced shortcut beside a longer way round, whatever the fastening's id", async () => {
  // A bar on the gallery's side of the way north stands 20: a bare hand forces it from the hall.
  // The way round, east to the store, up to the lantern room and down, is a turn longer.
  const exits = {
    "beacon.store": [{ name: "up", to: "beacon.tower" }],
    "beacon.tower": [{ name: "down", to: "beacon.gallery" }],
  };
  for (const id of ["beacon.bar", "beacon.bar\nsouth"]) {
    const bar = {
      id,
      kind: "bar",
      on: { spaceId: "beacon.gallery", exit: "south" },
      withstands: 20,
    };
    const path = await beacon(
      { points: [charts], win: { points: ["charts"] }, fastenings: [bar] },
      exits,
    );
    const words = "The bar on the way south from Chart gallery can be forced by hand.";
    const routes = [
      {
        written: true,
        ways: [],
        turns: 3,
        words: "Nothing fastened or guarded stands in the way.",
      },
      { written: false, ways: [{ past: id, by: "force", written: false, words }], turns: 2, words },
    ];
    expect(routesOf(await check(path)).goals).toEqual([
      { ...chartsGoal, routes },
      { ...win, routes },
    ]);
  }
});

it("routes: keeps a point named win apart from the win", async () => {
  const pickup = { kind: "pickup", objectId: "beacon.hammer" };
  const path = await beacon({
    points: [{ id: "win", when: pickup }],
    win: { kind: "moved", spaceId: "beacon.gallery" },
    fastenings: [gate],
  });
  const free = {
    written: true,
    ways: [],
    turns: 1,
    words: "Nothing fastened or guarded stands in the way.",
  };
  expect(routesOf(await check(path)).goals).toEqual([
    { goal: "win", kind: "point", routes: [free] },
    { ...win, routes: [byKey, forced] },
  ]);
});

it("says which act makes the game unwinnable, and how", async () => {
  // The gallery has no way back: going north before taking the Hammer leaves it behind for good.
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  const pickup = { kind: "pickup", objectId: "beacon.hammer" };
  await writeLighthouseGame(
    path,
    { points: [{ id: "hammer", when: pickup }, charts], win: { points: ["hammer", "charts"] } },
    "trap",
  );
  const failure = await check(path);
  expect(failure.refusal?.code).toBe("TRAPPED");
  const how = {
    lost: [{ goal: "hammer", kind: "point" }, win],
    lasting: ["You can never get back to Lighthouse hall."],
    words:
      'After it, the point "hammer" and the win can no longer be reached. You can never get back to Lighthouse hall.',
  };
  const north = { kind: "move", exit: "north" };
  expect(failure.result).toMatchObject({ step: north, route: [north], how });
  expect((failure.result as { traps: unknown }).traps).toEqual([
    { spaceId: "beacon.hall", step: north, route: [north], how },
  ]);
});

it("finds the game unwinnable when a latch fastened behind the player shuts them out", async () => {
  // The latch north of the hall is open and opens only by hand from the hall; nothing forces it.
  // East is a one-way way to the lantern room, whose stair leads down to the gallery.
  const latch = {
    id: "beacon.latch",
    kind: "latch",
    on: { spaceId: "beacon.hall", exit: "north" },
    withstands: 100,
    fastened: false,
  };
  const pickup = { kind: "pickup", objectId: "beacon.hammer" };
  const path = await beacon(
    { points: [{ id: "hammer", when: pickup }], win: { points: ["hammer"] }, fastenings: [latch] },
    {
      "beacon.hall": [
        { name: "north", to: "beacon.gallery" },
        { name: "east", to: "beacon.tower" },
      ],
    },
  );
  const failure = await check(path);
  expect(failure.refusal?.code).toBe("TRAPPED");
  const route = [
    { kind: "fasten", target: "north" },
    { kind: "move", exit: "east" },
  ];
  expect((failure.result as { traps: unknown }).traps).toEqual([
    {
      spaceId: "beacon.hall",
      step: route[1],
      route,
      how: {
        lost: [{ goal: "hammer", kind: "point" }, win],
        lasting: ["You can never get back to Lighthouse hall."],
        words:
          'After it, the point "hammer" and the win can no longer be reached. You can never get back to Lighthouse hall.',
      },
    },
  ]);
});

it("seal: shows the routes seals close, when they close the last, and which seal closes each", async () => {
  // The lock north opens only to the lamp, up in the lantern room; the lock up only to the Hammer.
  const north = { ...gate, keyId: "beacon.lamp", sealed: true };
  const up = {
    ...gate,
    id: "beacon.trapdoor",
    on: { spaceId: "beacon.gallery", exit: "up" },
    sealed: true,
  };
  const path = await beacon({
    win: { kind: "moved", spaceId: "beacon.tower" },
    fastenings: [north, up],
  });
  const failure = await check(path);
  expect(failure.refusal?.code).toBe("UNREACHABLE_GOAL");
  const axe = (past: string, words: string) => ({
    past,
    by: "force",
    with: "beacon.axe-01",
    written: false,
    words: `${words} can be forced with the Axe.`,
  });
  const first = axe("beacon.blue-door", "The lock on the way north from Lighthouse hall");
  const second = axe("beacon.trapdoor", "The lock on the way up from Chart gallery");
  const keyed = {
    past: "beacon.trapdoor",
    by: "key",
    with: "beacon.hammer",
    written: true,
    words: "The lock on the way up from Chart gallery opens with its key, the Hammer.",
  };
  const route = (ways: object[], turns: number) => ({
    written: false,
    ways,
    turns,
    words: ways.map((way) => (way as { words: string }).words).join(" "),
  });
  expect(routesOf(failure)).toMatchObject({
    goals: [{ ...win, routes: [] }],
    closed: [
      {
        ...win,
        route: route([first, second], 5),
        sealedBy: ["beacon.blue-door", "beacon.trapdoor"],
      },
      // The Hammer opens the lock up even sealed: only the forced lock north closes this one.
      { ...win, route: route([first, keyed], 6), sealedBy: ["beacon.blue-door"] },
    ],
    complete: true,
  });
});

it("routes: lists no route that cannot end within the turn limit", () => {
  // From the start a word opens the way in one turn; fetching the key and using it takes two.
  // Past the way, the goal is one more turn on: only the word's route ends within two turns.
  const way = (by: "word" | "key") => ({ past: "door", by, written: true, words: by });
  const edges: Record<string, { to: string; way?: Way }[]> = {
    start: [{ to: "past", way: way("word") }, { to: "key" }],
    key: [{ to: "past", way: way("key") }],
    past: [{ to: "goal" }],
    goal: [],
  };
  const graph = {
    start: "start",
    budget: 2,
    goals: (node: string) => (node === "goal" ? ["win"] : []),
    edges: (node: string) => edges[node]!.map((edge) => ({ ...edge, act: undefined })),
  };
  const { goals } = findRoutes(graph, [{ goal: "win", kind: "win" }], 100);
  expect(goals[0]!.routes.map(({ words, turns }) => [words, turns])).toEqual([["word", 2]]);
});

it("says when the route search stopped early and lists only routes it found", async () => {
  // Opened by key or by word, the lock leaves the same positions behind it, each reached twice.
  const path = await gated({ ...gate, word: "mariner" });
  const whole = await check(path);
  // Enough for every position, not for every route through them.
  const { checked } = routesOf(whole);
  const limit = String(checked - 1);
  const run = await check(path, "--max-positions", limit);
  expect(run.exitCode).toBe(0);
  expect(routesOf(run)).toMatchObject({
    complete: false,
    checked: checked - 1,
    words: `The route search stopped at the position limit after ${checked - 1} steps: every route listed is real, but there may be more.`,
  });
  const words = (route: { words: string }) => route.words;
  const found = routesOf(whole).goals.flatMap(({ routes }) => routes.map(words));
  expect(found).toContain(
    'The lock on the way north from Lighthouse hall opens to its word, "mariner".',
  );
  for (const { routes } of routesOf(run).goals)
    for (const route of routes) expect(found).toContain(route.words);
});
