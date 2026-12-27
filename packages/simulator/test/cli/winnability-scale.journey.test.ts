import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { createPrivateGameWorld, createSimulatorPackPorts, seedGenesis } from "../../src/index.js";
import { explore, type Position } from "../../src/walkthrough.js";
import { loadPack } from "../conformance/pack-source.js";
import { engineMap } from "../fixtures/engine-map.js";
import { type FixtureSource, type Json, sha256Hex } from "../fixtures/lamp-hall.js";
import { editVisitorPolicy, lighthouseSource, writePack } from "../fixtures/winnability.js";
import { readEnvelope, runExecutable, temporaryDirectory, unguarded } from "./helpers.js";

// The retired solver needs a looping graph. Borrow only the map and occupants
// from Orchard and give the solver its own moved-point rules.
async function solverGraph(trap = false) {
  const { source } = await loadPack(join(import.meta.dirname, "../fixtures/orchard"));
  const clock = "policies/clock.json";
  const { time: _, ...rules } = decodeResource(source.resources[clock]!, clock) as Json;
  source.resources[clock] = encodeResource(rules);
  source.manifest.policies.find((p: Json) => p.path === clock).sha256 = await sha256Hex(
    source.resources[clock],
  );
  const goals = ["hives", "pond", "cellar", "press"];
  return editVisitorPolicy(source, ({ schemaVersion, type, entrySpaceId, entities, spaces }) => ({
    schemaVersion,
    type,
    entrySpaceId,
    entities,
    spaces: spaces.map((s) => (trap && s.id === "orchard.well" ? { ...s, exits: [] } : s)),
    game: {
      maximumScore: goals.length,
      points: goals.map((id) => ({ id, when: { kind: "moved", spaceId: "orchard." + id } })),
      win: { points: goals },
    },
  }));
}

async function solverPack(trap = false) {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writePack(path, await solverGraph(trap));
  return path;
}

const move = (exit: string) => ({ kind: "move", exit });

async function winnability(pack: string, ...options: string[]) {
  return check("winnability", pack, ...options);
}

async function check(command: string, pack: string, ...options: string[]) {
  const run = await runExecutable(["pack", command, "--pack", pack, ...options]);
  expect(run.stderr).toBe("");
  const envelope = readEnvelope(run.stdout);
  expect(run.exitCode).toBe(envelope.exitCode);
  return envelope;
}

it("finds the shortest win through a nine-room orchard with loops", async () => {
  const run = await winnability(await solverPack());
  expect(run.exitCode).toBe(0);
  expect(run.result).toEqual({
    walkthrough: ["east", "east", "south", "west", "west", "south", "east", "east"].map(move),
    // Every route to each of the orchard's goals, all of them checked.
    routes: { ...unguarded("hives", "pond", "cellar", "press"), checked: 158 },
  });
});

it("reports the shortest route into a well with no way out", async () => {
  const failure = await winnability(await solverPack(true));
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TRAPPED");
  // Every way into the well, once each, and what it loses for good.
  const all = ["hives", "pond", "cellar", "press"];
  const into = (from: string, name: string, route: string[], points = all) => {
    const quoted = points.map((goal) => `"${goal}"`);
    const never = `You can never get back to ${name}.`;
    const how = {
      lost: [...points.map((goal) => ({ goal, kind: "point" })), { goal: "win", kind: "win" }],
      lasting: [never],
      words: `After it, the points ${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)} and the win can no longer be reached. ${never}`,
    };
    return { spaceId: from, step: move(route.at(-1)!), route: route.map(move), how };
  };
  const gate = into("orchard.gate", "Gate", ["south"]);
  expect(failure.result).toEqual({
    spaceId: "orchard.well",
    step: move("south"),
    route: [move("south")],
    goals: [],
    how: gate.how,
    traps: [
      gate,
      into("orchard.green", "Green", ["east", "south", "west"]),
      into(
        "orchard.pond",
        "Pond",
        ["east", "south", "south", "west", "north"],
        ["hives", "cellar", "press"],
      ),
    ],
    routes: {
      ...unguarded("hives", "pond", "cellar", "press"),
      checked: expect.any(Number),
    },
  });
});

it("refuses a world with more positions than its limit", async () => {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writePack(path, await engineMap(true));
  for (const [pack, limit] of [
    [await solverPack(), 20],
    [path, 100],
  ] as const) {
    const failure = await winnability(pack, "--max-positions", String(limit));
    expect(failure.exitCode).toBe(1);
    expect(failure.status).toBe("failed");
    expect(failure.refusal?.code).toBe("TOO_LARGE");
    expect(failure.result).toEqual({ positions: limit });
  }
});

it("refuses Bellwater when its positions played together pass the limit", async () => {
  const failure = await winnability(
    "packages/simulator/test/fixtures/cave-engine",
    "--max-positions",
    "46667",
  );
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TOO_LARGE");
  expect(failure.result).toEqual({ positions: 46667 });
});

it("refuses Bellwater's worst-case search past its limit", async () => {
  const bellwater = "packages/simulator/test/fixtures/cave-engine";
  const failure = await check("winnability-worst-case", bellwater, "--max-positions", "10");
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TOO_LARGE");
  expect(failure.result).toEqual({ positions: 10 });
  const malformed = await check("winnability-worst-case", bellwater, "--max-positions", "0");
  expect(malformed.exitCode).toBe(2);
  expect(malformed.refusal?.code).toBe("MALFORMED_VALUE");
});

async function positions(source: FixtureSource) {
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
  const issuer = { issue: () => ({ gameId: "game", guestId: "guest" }) };
  const definition = {
    state: seeded.value.bundle.state,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  } as const;
  const world = createPrivateGameWorld(definition, issuer);
  const { start } = explore(
    definition.policy,
    () => world.start(issuer, { search: true }),
    "complete",
  );
  return (route: unknown[]) =>
    route.reduce<Position>((at, action) => {
      const move = at.moves.find((m) => isDeepStrictEqual(m.action, action));
      if (!move) throw new Error(`No move ${JSON.stringify(action)}`);
      return move.target;
    }, start);
}

it("merges positions that differ only in a passage walked back", async () => {
  const follow = await positions(await solverGraph());
  const cellar = ["east", "east", "south", "south"].map(move);
  expect(follow([...cellar, move("north"), move("south")])).toBe(follow(cellar));
});

it("merges positions that differ only in the order lights were lit", async () => {
  const lights = ["beacon.chest", "beacon.chair"];
  const follow = await positions(
    await lighthouseSource((policy) => ({
      ...policy,
      entities: policy.entities.map((item) => ({ ...item, light: lights.includes(item.id) })),
      game: {
        points: [{ id: "gallery", when: { kind: "moved", spaceId: "beacon.gallery" } }],
        win: { points: ["gallery"] },
      },
    })),
  );
  const light = (id: string) => ({ kind: "light", target: decodeOpaqueId(id, "ObjectId") });
  const [chest, chair] = lights.map(light);
  expect(follow([chest, chair])).toBe(follow([chair, chest]));
});
