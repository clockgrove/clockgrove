// test-tier: 0
// test-seconds: 1
// test-claim: Game phases bind known pieces, sealed phases declare their orders, and only a whole play world can promise round time.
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
    [{ phases: [{ ...round, rule: "secret" }] }, "phases[0].rule"],
    [{ phases: [{ ...round, end: { act: "ask" } }] }, "phases[0].end.act"],
    [{ phases: [{ id: "talk", rule: "free" }, round] }, "phases[0].end"],
  ] as const)
    expect(() => parse(changes)).toThrow(
      expect.objectContaining({ path: `visitorPolicy.games[0].turns.${path}` }),
    );
});

const sealed = {
  id: "night",
  rule: "sealed",
  from: "leader",
  orders: { most: 3, kinds: ["drop", "take"] },
  conflicts: "lot",
  missing: "leave",
  lengthMs: 60000,
  deadlineMs: 300000,
  remindMs: 200000,
  advance: true,
};

it("reads who gives sealed orders, how many, what they contain, how long they wait and what clashes come to", () => {
  const { orders: _, ...choosing } = sealed;
  const options = [{ id: "north", name: "North" }];
  const won = { is: "chosen", phase: "night", option: "north" };
  const parse = (phase: object, when: object = { is: "elapsed", ms: 1 }) =>
    parseVisitorPolicy({
      ...visitor,
      games: [
        {
          ...game,
          turns: { ...turns, acts: [...turns.acts, "say", "emote", "game-agree"], phases: [phase] },
          endings: [{ ...game.endings[0], when }],
        },
      ],
    }).games![0]!;
  expect(parse(sealed).turns?.phases).toStrictEqual([sealed]);
  const vote = { ...choosing, choose: { by: "vote", options } };
  expect(parse(vote, won)).toMatchObject({ turns: { phases: [vote] }, endings: [{ when: won }] });
  const bid = { ...choosing, choose: { by: "bid", most: 10 } };
  expect(parse(bid, { is: "chosen", phase: "night" }).turns?.phases).toStrictEqual([bid]);
  const orders = (changes: object) => ({ ...sealed, orders: { ...sealed.orders, ...changes } });
  const speech = orders({ kinds: ["say"] });
  expect(parse(speech).turns?.phases).toStrictEqual([speech]);
  for (const [phase, path, when] of [
    [choosing, "turns.phases[0]"],
    [{ ...sealed, choose: vote.choose }, "turns.phases[0]"],
    [orders({ most: 9 }), "turns.phases[0].orders.most"],
    [orders({ kinds: ["light"] }), "turns.phases[0].orders.kinds[0]"],
    [
      { ...choosing, choose: { by: "vote", options: [{ id: "north", name: "N".repeat(449) }] } },
      "turns.phases[0].choose.options[0].name",
    ],
    [orders({ kinds: ["emote"] }), "turns.phases[0].orders.kinds[0]"],
    [orders({ kinds: ["game-agree"] }), "turns.phases[0].orders.kinds[0]"],
    [{ ...sealed, conflicts: "all" }, "turns.phases[0].conflicts"],
    [{ ...sealed, missing: "wait" }, "turns.phases[0].missing"],
    [{ ...sealed, remindMs: 300000 }, "turns.phases[0].remindMs"],
    [{ ...sealed, waitFor: "present" }, "turns.phases[0].waitFor"],
    [sealed, "endings[0].when.phase", won],
    [vote, "endings[0].when.option", { ...won, option: "south" }],
    [vote, "endings[0].when.who", { ...won, who: "another" }],
  ] as const)
    expect(() => parse(phase, when)).toThrow(
      expect.objectContaining({ path: `visitorPolicy.games[0].${path}` }),
    );
});

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: [{ type: "world.weather.set", version: 2 }],
  visitorActs: ["drop"],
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
  const ordered = {
    ...game,
    turns: { ...turns, phases: [turns.phases[0], turns.phases[1], sealed] },
  };
  expect(await validate("play", [ordered])).toMatchObject({ ok: true });
  // This port supplies only configurable lengths. Fixed acts are still valid orders.
  const fixed = [
    "show",
    "pass",
    "play-piece",
    "say",
    "whisper",
    "listen",
    "touch",
    "lay",
    "draw-card",
    "smell",
    "taste",
  ];
  const trade = { ...sealed, orders: { ...sealed.orders, kinds: fixed } };
  expect(
    await validate("play", [
      { ...game, turns: { ...turns, acts: [...turns.acts, ...fixed], phases: [trade] } },
    ]),
  ).toMatchObject({ ok: true });
  const { turns: _, ...other } = game;
  for (const result of [
    await validate("own", [game]),
    await validate("either", [game]),
    await validate("own", [ordered]),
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
  // A kind of order no act has would leave a round nobody can give anything for.
  const orders = { ...sealed.orders, kinds: ["take", "hit"] };
  const acts = [...turns.acts, "hit"];
  const phases = [{ ...sealed, orders }];
  expect(await validate("play", [{ ...game, turns: { ...turns, acts, phases } }])).toMatchObject({
    ok: false,
    error: { path: expect.stringMatching(/\.phases\[0\]\.orders\.kinds\[1\]$/) },
  });
});
