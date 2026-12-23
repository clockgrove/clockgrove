import { expect, it, onTestFinished } from "vitest";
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

async function gated(fastening: object) {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  const source = await lighthouseSource((policy) => ({
    ...policy,
    // Only the Hammer and the Axe can be handled, so the search stays small.
    entities: policy.entities.flatMap((item) => {
      if (item.id === "beacon.axe-01") return [{ ...item, toolUses: ["pry" as const] }];
      return ["beacon.chair", "beacon.chest", "beacon.desk", "beacon.glass"].includes(item.id)
        ? []
        : [item];
    }),
    game: { points: [charts], win: { points: ["charts"] }, fastenings: [fastening] },
  }));
  await writePack(path, source);
  return path;
}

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
  words: "The lock on the way north from Lighthouse hall can be forced with the Axe.",
};

it("lists the routes the general rules allow to each goal and marks the forced one unwritten", async () => {
  const run = await check(await gated(gate));
  expect(run.exitCode).toBe(0);
  expect(routesOf(run)).toEqual({
    goals: [
      { goal: "charts", routes: [byKey, forced] },
      { goal: "win", routes: [byKey, forced] },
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
    { goal: "charts", routes: [byKey] },
    { goal: "win", routes: [byKey] },
  ]);
  expect(closed).toEqual([
    { goal: "charts", route: forced, sealedBy: ["beacon.blue-door"] },
    { goal: "win", route: forced, sealedBy: ["beacon.blue-door"] },
  ]);
  expect(complete).toBe(true);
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
    lost: ["hammer", "win"],
    lasting: ["You can never get back to Lighthouse hall."],
    words:
      'After it, "hammer" and "win" can no longer be reached. You can never get back to Lighthouse hall.',
  };
  const north = { kind: "move", exit: "north" };
  expect(failure.result).toMatchObject({ step: north, route: [north], how });
  expect((failure.result as { traps: unknown }).traps).toEqual([
    { spaceId: "beacon.hall", step: north, route: [north], how },
  ]);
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
