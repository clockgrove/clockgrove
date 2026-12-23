import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { checkWinnability } from "../cli/winnability.js";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  seedGenesis,
} from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const desk = decodeOpaqueId("beacon.desk", "ObjectId");
const glass = decodeOpaqueId("beacon.glass", "ObjectId");
const swing = { kind: "use", use: "strike", toolId: hammer, targetId: desk } as const;
const north = { kind: "move", exit: "north" } as const;
const up = { kind: "move", exit: "up" } as const;
const claim = (result: "good" | "fair" | "poor", action: typeof swing = swing): GameAction => ({
  kind: "try",
  result,
  action,
});

/** A hammer swung at the desk: a good swing rings true, a poor one glances off and does nothing. */
const swingTest = {
  id: "swing",
  act: { kind: "use", use: "strike", targetId: "beacon.desk" },
  does: "Swing the hammer at the desk.",
  good: { happens: true, words: "The hammer rings true." },
  fair: { happens: true, words: "The hammer lands." },
  poor: { happens: false, words: "The hammer glances off." },
};

function game(extra: Record<string, unknown> = {}) {
  return {
    points: [
      { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
      { id: "lens", when: { kind: "moved", spaceId: "beacon.tower" } },
      { id: "struck", when: { kind: "use", use: "strike", targetId: "beacon.desk" } },
      { id: "true", when: { kind: "skill", test: "swing", result: "good" }, value: 2 },
    ],
    win: { points: ["charts", "lens"] },
    skillTests: [swingTest],
    ...extra,
  };
}

/**
 * `carriedGlass`: the glass can be carried, so one visitor can hold what another might strike.
 * `shut`: the hall has no way out.
 */
async function lighthouse(rules: unknown, { carriedGlass = false, shut = false } = {}) {
  // Forward only, with an anchored hammer that still strikes: the checks' searches stay small.
  const source = await lighthouseSource((policy) => ({
    ...policy,
    game: rules,
    spaces: policy.spaces.map((space) => ({
      ...space,
      exits: space.exits.filter(({ name }) => !shut && (name === "north" || name === "up")),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: [
        ...policy.mobility!.archetypes.map((kind) => ({ ...kind, mobility: "anchored" })),
        ...(carriedGlass ? [{ id: "beacon.glass-kind", mobility: "world" }] : []),
      ],
    },
  }));
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const definition = {
    state: seeded.value.bundle.state,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  };
  return { issuer, definition, world: createPrivateGameWorld(definition, issuer) };
}

/** Parse `game` in the lighthouse's own visitor policy. */
async function parser() {
  const source = await lighthouseSource((policy) => policy);
  const path = "policies/visitors.json";
  const base = decodeResource(source.resources[path]!, path) as Record<string, unknown>;
  return (rules: unknown) => () => parseVisitorPolicy({ ...base, game: rules }).game;
}

it("a pack declares a test of skill only where it wants one, never in a ranked game", async () => {
  const parsedGame = await parser();
  const strike = swingTest.act;
  const test = swingTest;
  expect(parsedGame({ skillTests: [test] })()).toEqual({ skillTests: [test] });
  expect(parsedGame({ points: [{ id: "p", when: strike }] })()).not.toHaveProperty("skillTests");
  expect(
    parsedGame({
      points: [{ id: "p", when: strike }],
      ranks: [{ score: 1, title: "Ace" }],
      skillTests: [test],
    }),
  ).toThrow("a ranked game cannot take tests of skill");
  expect(parsedGame({ skillTests: [{ ...test, fair: { happens: "yes", words: "w" } }] })).toThrow(
    "expected a boolean",
  );
  expect(parsedGame({ skillTests: [test, { ...test, id: "again" }] })).toThrow(
    "another test covers this act",
  );
  expect(
    parsedGame({ points: [{ id: "p", when: { kind: "skill", test: "nope", result: "good" } }] }),
  ).toThrow("unknown game reference");

  // Without tests, a claim is refused and the plain act plays as it always has.
  const { world, issuer } = await lighthouse({
    points: game().points.slice(0, 3),
    win: game().win,
  });
  const plain = world.start(issuer);
  expect(plain.act(claim("good")).refusal?.code).toBe("no-skill-test");
  expect(plain.act(swing)).toMatchObject({ score: 1 });
  expect(plain.act(swing)).not.toHaveProperty("skill");
});

it("the rules settle every result first; the app's claim only picks one, recorded as its own", async () => {
  const { world, issuer } = await lighthouse(game());
  const session = world.start(issuer);
  expect(session.skillTest(swing)).toEqual({
    ok: true,
    test: {
      id: "swing",
      does: "Swing the hammer at the desk.",
      results: {
        good: {
          happens: true,
          words: "The hammer rings true.",
          points: ["struck", "true"],
          won: false,
        },
        fair: { happens: true, words: "The hammer lands.", points: ["struck"], won: false },
        poor: { happens: false, words: "The hammer glances off.", points: [], won: false },
      },
    },
  });
  // A poor try spends the turn and changes nothing; a claim never reaches past what the act can do.
  expect(session.act(claim("poor"))).toMatchObject({
    turn: 1,
    score: 0,
    skill: { test: "swing", result: "poor", source: "app-claim", happens: false },
  });
  expect(session.act(claim("good"))).toMatchObject({
    turn: 2,
    score: 3,
    skill: { test: "swing", result: "good", source: "app-claim", happens: true },
  });
  // A perfect try every time gains nothing beyond the best allowed result: each point pays once.
  expect(session.act(claim("good"))).toMatchObject({ turn: 3, score: 3 });
  expect(
    session.act({ kind: "try", result: "perfect", action: swing } as never).refusal,
  ).toBeDefined();
  // No arrow passes a wall: from the gallery the desk is out of reach, whatever is claimed.
  const wall = session.act(north);
  expect(wall.score).toBe(4);
  const refused = session.act(claim("good"));
  expect(refused.turn).toBe(4);
  expect(refused.refusal?.code).not.toMatch(/skill/u);
  expect(session.skillTest(swing)).toMatchObject({ ok: false });

  const journal = session.snapshot().journal;
  const tries = journal.flatMap((entry) => (entry.kind === "action" && entry.skill ? [entry] : []));
  expect(tries.map(({ skill }) => skill)).toEqual([
    { test: "swing", result: "poor", source: "app-claim", by: "guest-1" },
    { test: "swing", result: "good", source: "app-claim", by: "guest-1" },
    { test: "swing", result: "good", source: "app-claim", by: "guest-1" },
  ]);
  expect(tries[0]).toMatchObject({
    action: swing,
    event: { kind: "skill", test: "swing", result: "poor" },
  });
  // Replay and resume read the claim from the record and reach the same game.
  expect(world.replay(journal).score).toBe(4);
  expect(world.resume(issuer, journal).read().score).toBe(4);
});

it("without an app the player gets the fair result and the game can still be won", async () => {
  const { world, issuer, definition } = await lighthouse(game());
  const session = world.start(issuer);
  expect(session.act(swing)).toMatchObject({
    score: 1,
    skill: {
      test: "swing",
      result: "fair",
      source: "fair-default",
      happens: true,
      words: "The hammer lands.",
    },
  });
  const entry = session.snapshot().journal.at(-2);
  expect(entry).toMatchObject({
    kind: "action",
    skill: { result: "fair", source: "fair-default", by: "guest-1" },
  });
  session.act(north);
  expect(session.act(up)).toMatchObject({ outcome: "won" });

  // The check counts the good result's point as reachable and walks the fair play.
  expect(checkWinnability(definition)).toMatchObject({
    status: "ok",
    result: { walkthrough: [north, up] },
  });
  // A win only a good try reaches is refused: a player without an app could never finish.
  const needsGood = await lighthouse(
    game({ points: game().points.slice(2), win: { points: ["true"] } }),
    { shut: true },
  );
  expect(checkWinnability(needsGood.definition)).toMatchObject({
    status: "failed",
    refusal: { code: "UNREACHABLE_GOAL", path: "game.skillTests" },
  });
});

it("a claim never takes from another invited player", async () => {
  const glassTest = {
    ...swingTest,
    id: "smash",
    act: { kind: "use", use: "strike", targetId: "beacon.glass" },
  };
  const { world, issuer } = await lighthouse(
    game({ skillTests: [swingTest, glassTest], visitors: { maximum: 2 } }),
    { carriedGlass: true },
  );
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(JSON.stringify(joined.refusal));
  const bo = joined.session;
  expect(bo.act({ kind: "pickup", objectId: glass }).refusal).toBeUndefined();
  const smash = { kind: "use", use: "strike", toolId: hammer, targetId: glass } as const;
  const taken = ada.act({ kind: "try", result: "good", action: smash });
  // The rules let no act reach a thing another visitor holds, so no claim can take it either.
  expect(taken.refusal?.code).toBe("target-unreachable");
  expect(ada.skillTest(smash)).toMatchObject({
    ok: false,
    refusal: { code: "target-unreachable" },
  });
  const claims = ada
    .snapshot()
    .journal.flatMap((entry) => (entry.kind === "action" && entry.skill ? [entry.skill] : []));
  expect(claims).toEqual([]);
  expect(ada.act(claim("good"))).toMatchObject({ skill: { result: "good", source: "app-claim" } });
});
