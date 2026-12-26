// test-tier: 0
// test-seconds: 1
// test-claim: Game phases bind known pieces and only a whole play world can promise round time.
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
  type WorldPackPorts,
} from "../src/index.js";

const root = join(import.meta.dirname, "../../../worlds/fixture");
const read = (path: string) =>
  decodeResource(readFileSync(join(root, path)), path) as Record<string, unknown>;
const visitor = read("resources/policies/visitors.json");
const round = {
  id: "orders",
  rule: "together",
  lengthMs: 60000,
  waitFor: "present",
  deadlineMs: 300000,
  advance: true,
};
const turns = {
  acts: ["take", "drop"],
  pieces: ["beacon.lamp"],
  leaveOnExit: true,
  phases: [
    { id: "trade", rule: "free", end: { act: "drop" } },
    { id: "choose", rule: "ordered", end: { count: 2 } },
    round,
  ],
};
const game = {
  id: "light",
  name: "Light",
  about: "Move the lamp.",
  space: "beacon.hall",
  players: { min: 1, max: 2 },
  start: { on: "world" },
  turns,
  endings: [
    {
      id: "home",
      name: "Home",
      how: "Bring it home.",
      says: "Home.",
      when: { is: "thing-in", thing: "beacon.lamp", space: "beacon.hall" },
      result: "win",
    },
  ],
};

it("reads free, ordered and together phases with scoped endings and pieces", () => {
  const parse = (changes: object) =>
    parseVisitorPolicy({ ...visitor, games: [{ ...game, turns: { ...turns, ...changes } }] });
  expect(parse({}).games?.[0]?.turns).toStrictEqual(turns);
  for (const [changes, path] of [
    [{ pieces: ["missing"] }, "pieces[0]"],
    [{ phases: [{ ...round, lengthMs: 0 }] }, "phases[0].lengthMs"],
    [{ phases: [{ ...round, deadlineMs: 0 }] }, "phases[0].deadlineMs"],
    [{ phases: [{ ...round, rule: "sealed" }] }, "phases[0].rule"],
    [{ phases: [{ ...round, end: { act: "ask" } }] }, "phases[0].end.act"],
    [{ phases: [{ id: "talk", rule: "free" }, round] }, "phases[0].end"],
  ] as const)
    expect(() => parse(changes)).toThrow(
      expect.objectContaining({ path: `visitorPolicy.games[0].turns.${path}` }),
    );
});

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: [{ type: "world.weather.set", version: 2 }],
  async sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};

it("reserves round advancement for the sole game starting with a play world", async () => {
  const cwd = join(root, "resources");
  const files = Object.fromEntries(
    globSync("**/*.json", { cwd }).map((path) => [path, readFileSync(join(cwd, path))]),
  );
  async function validate(time: string, games: object[]) {
    const manifest = read("manifest.json") as { policies: { path: string; sha256: string }[] };
    const resources: Record<string, Uint8Array> = { ...files };
    for (const policy of manifest.policies) {
      const { path } = policy;
      if (path === "policies/visitors.json")
        resources[path] = encodeResource({ ...visitor, games });
      else if (path === "policies/clock.json")
        resources[path] = encodeResource({ ...read("resources/" + path), time });
      else continue;
      policy.sha256 = await ports.sha256(resources[path]!);
    }
    return validateWorldPack({ manifest, resources, dependencyArtifacts: [] }, ports);
  }
  expect(await validate("play", [game])).toMatchObject({ ok: true });
  expect(
    await validate("own", [
      { ...game, turns: { ...turns, phases: [{ ...round, advance: false }] } },
    ]),
  ).toMatchObject({ ok: true });
  const { turns: _, ...other } = game;
  for (const result of [
    await validate("own", [game]),
    await validate("either", [game]),
    await validate("play", [{ ...game, start: { on: "players" } }]),
    await validate("play", [game, { ...other, id: "another" }]),
  ])
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path: expect.stringMatching(/\.games\[0\]\.turns\.phases\[2\]\.advance$/),
      },
    });
});
