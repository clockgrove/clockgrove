import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
import { type FixtureSource, sha256Hex } from "../fixtures/lamp-hall.js";
import { editVisitorPolicy, lighthouseSource } from "../fixtures/winnability.js";
import { readEnvelope, runExecutable, temporaryDirectory, unguarded } from "./helpers.js";

const orchard = "packages/simulator/test/fixtures/orchard";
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
  const run = await winnability(orchard);
  expect(run.exitCode).toBe(0);
  expect(run.result).toEqual({
    walkthrough: ["east", "east", "south", "west", "west", "south", "east", "east"].map(move),
    // Every route to each of the orchard's goals, all of them checked.
    routes: { ...unguarded("hives", "pond", "cellar", "press"), checked: 158 },
  });
});

it("reports the shortest route into a well with no way out", async () => {
  const { source } = await loadPack(join(import.meta.dirname, "../fixtures/orchard"));
  const { manifest, resources } = await editVisitorPolicy(source, (policy) => ({
    ...policy,
    spaces: policy.spaces.map((s) => (s.id === "orchard.well" ? { ...s, exits: [] } : s)),
  }));
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const failure = await winnability(path);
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
  for (const [pack, limit] of [
    [orchard, 20],
    ["packages/simulator/test/fixtures/expedition", 100],
  ] as const) {
    const failure = await winnability(pack, "--max-positions", String(limit));
    expect(failure.exitCode).toBe(1);
    expect(failure.status).toBe("failed");
    expect(failure.refusal?.code).toBe("TOO_LARGE");
    expect(failure.result).toEqual({ positions: limit });
  }
});

it("refuses Bellwater when its positions played together pass the limit", async () => {
  const failure = await winnability("examples/world-packs/bellwater", "--max-positions", "46667");
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TOO_LARGE");
  expect(failure.result).toEqual({ positions: 46667 });
});

it("refuses Bellwater's worst-case search past its limit", async () => {
  const bellwater = "examples/world-packs/bellwater";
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
  const follow = await positions(
    (await loadPack(join(import.meta.dirname, "../fixtures/orchard"))).source,
  );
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
