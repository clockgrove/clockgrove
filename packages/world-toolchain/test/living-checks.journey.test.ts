// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 8
// test-claim: A pack checks and replays living games with play time, multiple players and explicit limits.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { installToolchain } from "./installed-runtime.js";

it("checks and replays the lighthouse on the living path, including losses, cutoffs and joint play", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-pack-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const run = (command: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      // Exercise the default position budget in a small heap with room for the bundled CLI.
      ["--max-old-space-size=96", cli, "pack", command, "--pack", ".", ...args],
      { cwd, encoding: "utf8" },
    );
    expect(stderr).toBe("");
    const reply = JSON.parse(stdout);
    expect(status).toBe(reply.exitCode);
    return reply;
  };
  const check = (...args: string[]) => run("winnability", "--game", "race", ...args);
  const replay = (route: unknown) =>
    run("walkthrough", "--game", "race", "--steps", JSON.stringify(route));
  async function pack(
    players: number,
    scenario?:
      | "visible"
      | "withheld"
      | "trap"
      | "retrieval"
      | "dark-retrieval"
      | "missing"
      | "loop"
      | "guest-loop"
      | "repeating"
      | "changing"
      | "process"
      | "water"
      | "environment"
      | "elapsed"
      | "disconnected"
      | "rules"
      | "turns"
      | "timed",
    givingUp = false,
  ) {
    const trap = scenario === "trap";
    const retrieval = scenario === "retrieval" || scenario === "dark-retrieval";
    const pursuit = scenario === "visible" || scenario === "withheld";
    const source = await privateLighthouseSource(pursuit, scenario === "rules");
    if (pursuit) {
      source.manifest.facts = [
        { subject: "beacon.hammer", fact: "heat", status: "confirmed", value: "burning" },
        { subject: "beacon.hammer", fact: "material", status: "confirmed", value: "linen" },
      ];
      source.manifest.elementClasses = [{ material: "linen", status: "confirmed", class: "cloth" }];
      if (scenario === "withheld") {
        const path = "policies/perception.json";
        const senses = decodeResource(source.resources[path]!, path) as Json;
        source.resources[path] = encodeResource({ ...senses, actors: ["beacon.master"] });
        source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
          source.resources[path],
        );
      }
    }
    const keeper = ["repeating", "changing", "process", "elapsed"].includes(scenario ?? "");
    const loop = ["loop", "guest-loop", "repeating", "changing", "elapsed"].includes(
      scenario ?? "",
    );
    const corridor = ["timed", "disconnected", "environment"].includes(scenario ?? "");
    const cyclic =
      pursuit || scenario === "water" || keeper || loop || scenario === "missing" || corridor;
    if (cyclic) {
      for (const { path } of source.manifest.cognitiveSeeds) delete source.resources[path];
      source.manifest.cognitiveSeeds = [];
    }
    if (cyclic && scenario !== "environment") {
      const path = "policies/behavior.json";
      const behavior = decodeResource(source.resources[path]!, path) as Json;
      delete behavior.policy.environment;
      delete behavior.policy.utility;
      delete behavior.policy.wellbeing;
      if (scenario === "process")
        behavior.policy.processes = [
          {
            id: "drain",
            principalId: "steward",
            firstAtMs: 500000n,
            periodMs: 86400000n,
            command: {
              type: "amount.settle",
              payload: {
                schemaVersion: 1,
                objectId: "beacon.cistern",
                kind: "water",
                change: "use",
                quantity: 5,
              },
            },
          },
        ];
      source.resources[path] = encodeResource(behavior);
      source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
        source.resources[path],
      );
    }
    if (keeper && scenario !== "changing") {
      const path = "traits/needs.json";
      const trait = decodeResource(source.resources[path]!, path) as Json;
      trait.components["clockgrove.actor"].state.meters = [];
      source.resources[path] = encodeResource(trait);
      source.manifest.traits.find((t: Json) => t.path === path).sha256 = await sha256Hex(
        source.resources[path],
      );
    }
    if (cyclic && !keeper) {
      const path = "archetypes/keeper.json";
      source.resources[path] = encodeResource({
        ...(decodeResource(source.resources[path]!, path) as object),
        traits: [],
      });
      source.manifest.archetypes.find((a: Json) => a.path === path).sha256 = await sha256Hex(
        source.resources[path],
      );
    }
    const goal = {
      id: "light",
      name: "Light",
      how: "Reach the top.",
      says: "Done.",
      result: "win",
      when: retrieval
        ? { is: "player-holds", thing: "beacon.hammer" }
        : { is: "player-in", space: loop ? "beacon.gallery" : "beacon.tower" },
    };
    await rm(join(cwd, "resources"), { recursive: true, force: true });
    await writePack(
      cwd,
      await editVisitorPolicy(source, (policy) => ({
        ...policy,
        ...(scenario === "guest-loop" && {
          sharedGuests: true,
          opening: "The lighthouse has gone dark.",
          presentation: { voice: "Keep it brief.", media: ["text"] },
        }),
        ...(pursuit && {
          entities: policy.entities.map((e) =>
            e.id === "beacon.pilot" ? { ...e, pursuitMs: 100 } : e,
          ),
        }),
        spaces: policy.spaces.map(({ denyEntry: _deny, ...s }) => ({
          ...s,
          ...(scenario === "dark-retrieval" && s.id === "beacon.hall" && { dark: true }),
          ...(pursuit && s.id === "beacon.hall" && { lights: ["beacon.gallery"] }),
          exits: loop
            ? s.exits.map((e) => {
                if (e.name === "west") return { ...e, to: "beacon.tower" };
                if (e.name === "down") return { ...e, to: "beacon.store" };
                return e;
              })
            : s.exits.filter(
                ({ name }) =>
                  !retrieval &&
                  (corridor
                    ? ["north", "south"]
                    : ["north", "up", ...(cyclic ? ["south"] : []), ...(trap ? ["east"] : [])]
                  ).includes(name),
              ),
        })),
        mobility: {
          ...policy.mobility,
          archetypes: policy.mobility!.archetypes.map((a) => ({
            ...a,
            mobility:
              (pursuit || retrieval || scenario === "missing") && a.id === "beacon.hammer-kind"
                ? "world"
                : "anchored",
          })),
        },
        livingOnly: true,
        ...(pursuit && { fire: true }),
        actLengths: { move: scenario === "water" ? 6000 : keeper ? 60000 : 1234 },
        ...(scenario === "water" && {
          waters: [
            {
              spaceId: "beacon.gallery",
              levels: ["Dry.", "Flooded."],
              level: 0,
              deepAt: 1,
              every: 1,
              driver: "rise",
              closes: [{ exit: "up", above: 0 }],
            },
          ],
        }),
        maximumPlayers: players,
        games: [
          {
            id: "race",
            name: "Race",
            ...(scenario === "guest-loop" && { space: "beacon.hall" }),
            about: "Light the lamp",
            ...(givingUp && { givingUp: { name: "Stop", says: "Stopped.", result: "loss" } }),
            players: { min: players, max: players },
            start: { on: players === 2 ? "players" : "world" },
            ...(scenario === "turns" && {
              turns: {
                acts: ["move"],
                pieces: ["beacon.hammer"],
                leaveOnExit: false,
                phases: [{ id: "race", rule: "ordered", end: { count: 1 } }],
              },
            }),
            ...((trap || (players === 2 && !scenario)) && {
              score: {
                name: "Points",
                points: [
                  { id: "charts", worth: 1, when: { is: "player-in", space: "beacon.gallery" } },
                  { id: "lamp", worth: 1, when: goal.when },
                  { id: "tool", worth: 1, when: { is: "player-holds", thing: "beacon.hammer" } },
                ],
              },
            }),
            endings: [
              ...(scenario === "process"
                ? [
                    {
                      ...goal,
                      id: "dry",
                      result: "loss",
                      when: { is: "amount", thing: "beacon.cistern", atMost: 0 },
                    },
                  ]
                : []),
              pursuit
                ? { ...goal, when: { is: "thing-in", thing: "beacon.pilot", space: "beacon.hall" } }
                : scenario === "elapsed"
                  ? { ...goal, when: { is: "elapsed", ms: 6000000 } }
                  : scenario === "timed"
                    ? { ...goal, when: { is: "elapsed", ms: 7404 } }
                    : goal,
              ...(trap
                ? [
                    {
                      ...goal,
                      id: "lost",
                      result: "loss",
                      when: { is: "player-in", space: "beacon.store" },
                    },
                  ]
                : []),
              ...(trap || scenario === "missing"
                ? [
                    {
                      ...goal,
                      id: "never",
                      when: {
                        is: "all",
                        of: [goal.when, { is: "player-in", space: "beacon.hall" }],
                      },
                    },
                  ]
                : []),
            ],
          },
        ],
      })),
    );
  }
  await pack(1);
  const north = { kind: "move", exit: "north" },
    up = { kind: "move", exit: "up" };
  const solo = [
    { ...north, player: 1 },
    { ...up, player: 1 },
  ];
  const climb = check();
  expect(climb.result.scope).toMatchObject({ game: "race", players: 1 });
  expect(climb).toMatchObject({
    status: "ok",
    result: { complete: true, walkthrough: solo, elapsedMs: "2468", unreachable: [] },
  });
  expect(replay(solo)).toMatchObject({
    status: "ok",
    result: { ending: "light", elapsedMs: "2468" },
  });
  const cut = check("--max-positions", "1");
  expect(cut).toMatchObject({
    status: "failed",
    result: {
      complete: false,
      stopped: "max-positions",
      positions: 1,
      attempts: 1,
      reached: [],
      walkthrough: null,
    },
  });
  expect(cut.result).not.toHaveProperty("unreachable");
  await pack(1, "missing");
  expect(check()).toMatchObject({
    status: "failed",
    refusal: { code: "UNREACHABLE" },
    result: {
      complete: true,
      walkthrough: solo,
      loss: null,
      reached: ["light"],
      unreachable: ["never"],
    },
  });
  for (const scenario of ["loop", "guest-loop"] as const) {
    await pack(1, scenario);
    expect(check("--max-positions", "20")).toMatchObject({
      refusal: { code: "TRAP" },
      result: {
        complete: true,
        positions: 4,
        traps: [{ how: { stranded: "no path to a win" }, lasting: "rest of game" }],
        walkthrough: [solo[0]],
        loss: [{ player: 1, kind: "move", exit: "east" }],
        lostEnding: null,
        unreachable: [],
      },
    });
  }
  await pack(1, "repeating");
  expect(check("--max-positions", "20")).toMatchObject({
    refusal: { code: "TRAP" },
    result: { complete: true, loss: [{ player: 1, kind: "move", exit: "east" }] },
  });
  await pack(1, "changing");
  expect(check("--max-positions", "20")).toMatchObject({
    refusal: { code: "INCOMPLETE", message: expect.stringContaining("beacon.master") },
    result: { complete: false, stopped: "max-positions" },
  });
  await pack(1, "process");
  const laps = Array.from({ length: 7 }, (_, i) => ({
    player: 1,
    kind: "move",
    exit: i % 2 ? "south" : "north",
  }));
  expect(check("--max-positions", "20")).toMatchObject({
    refusal: { code: "INCOMPLETE" },
    result: {
      complete: false,
      stopped: "max-positions",
      omitted: expect.arrayContaining(["amount limit: wait"]),
      routes: {
        edges: expect.arrayContaining([
          expect.objectContaining({
            step: { kind: "offer", player: 1, act: { kind: "wait", minutes: 1 } },
          }),
        ]),
      },
    },
  });
  expect(replay(laps.slice(0, 6))).toMatchObject({
    refusal: { code: "NOT_WON" },
    result: { ending: null, steps: 6 },
  });
  expect(replay(laps)).toMatchObject({
    refusal: { code: "NOT_WON" },
    result: { ending: "dry", steps: 7 },
  });
  await pack(1, "water");
  const stairs = (moves: number) => [
    ...Array.from({ length: moves }, (_, i) => laps[i % 2]),
    solo[1],
  ];
  expect(replay(stairs(9))).toMatchObject({ status: "ok", result: { elapsedMs: "60000" } });
  expect(replay(stairs(11))).toMatchObject({
    refusal: { message: expect.stringMatching(/^Step 12 \(move by player 1 in .+\): fastened$/) },
    result: { index: 11 },
  });
  expect(check("--max-positions", "20")).toMatchObject({
    refusal: { code: "INCOMPLETE", message: expect.stringContaining("elements") },
    result: {
      complete: false,
      stopped: "max-positions",
      walkthrough: solo,
      routes: {
        blocked: expect.arrayContaining([
          expect.objectContaining({ step: solo[1], reason: "fastened" }),
        ]),
      },
    },
  });
  for (const [scenario, reason] of [
    ["environment", "environment"],
    ["elapsed", "elapsed time in ending race/light"],
    ["process", "process drain"],
  ] as const) {
    await pack(1, scenario);
    const limited = check("--max-positions", "8");
    expect(limited.refusal).toMatchObject({
      code: "INCOMPLETE",
      message: expect.stringContaining(reason),
    });
    expect(limited.refusal.message).not.toContain("beacon.master");
    expect(limited.result).not.toHaveProperty("unreachable");
  }
  // The environment keeps histories distinct in a corridor without a win. Keep every edge of this long corridor.
  await pack(1, "environment");
  const bounded = check().result;
  expect(bounded).toMatchObject({ complete: false, positions: 1000, stopped: "max-positions" });
  expect(bounded.routes.edges).toHaveLength(999);
  expect(bounded.routes.edges.at(-1)).toMatchObject({ from: 998, to: 999, durationMs: "1234" });
  await pack(1, "disconnected");
  expect(check("--max-positions", "20")).toMatchObject({
    refusal: { code: "UNREACHABLE" },
    result: { complete: true, walkthrough: null, reached: [], unreachable: ["light"] },
  });
  // Lit crossings no longer matter. The same pair of rooms can have different busy players.
  await pack(2, "disconnected");
  // Departures and returns add 14 positions to the 13 with both players present.
  expect(check()).toMatchObject({
    refusal: { code: "TRAP" },
    result: {
      complete: true,
      positions: 27,
      unreachable: ["light"],
      stranded: { position: 0, walk: [] },
    },
  });
  expect(check("--max-positions", "12")).toMatchObject({
    refusal: { code: "INCOMPLETE", message: expect.stringContaining("overlapping acts") },
    result: { complete: false, positions: 12, stopped: "max-positions" },
  });
  // Giving up brings the full words menu into the two-player search.
  await pack(2, "disconnected", true);
  expect(check()).toMatchObject({
    refusal: { code: "TRAP" },
    result: { complete: true, unreachable: ["light"] },
  });
  await pack(1, "timed");
  expect(check("--max-positions", "20")).toMatchObject({
    refusal: { code: "INCOMPLETE" },
    result: {
      complete: false,
      elapsedMs: "60000",
      reached: ["light"],
      walkthrough: [{ kind: "offer", player: 1, act: { kind: "wait", minutes: 1 } }],
    },
  });
  expect(replay(laps.slice(0, 6))).toMatchObject({
    status: "ok",
    result: { ending: "light", elapsedMs: "7404" },
  });
  await pack(1, "trap");
  const partial = check("--max-positions", "3").result;
  expect(partial).toMatchObject({
    complete: false,
    positions: 3,
    routes: {
      complete: false,
      goals: [
        { goal: "charts", attainable: true, walkthrough: [solo[0]] },
        { goal: "lamp", attainable: null },
        { goal: "tool", attainable: null },
        { goal: "light", attainable: null },
        { goal: "never", attainable: null },
      ],
    },
  });
  expect(partial.routes).not.toHaveProperty("closed");
  expect(partial).not.toHaveProperty("traps");
  const trapped = check();
  const { routes, traps } = trapped.result;
  expect(routes.goals).toMatchObject([
    { kind: "point", goal: "charts", attainable: true, walkthrough: [solo[0]] },
    { kind: "point", goal: "lamp", attainable: true, walkthrough: solo },
    { kind: "point", goal: "tool", attainable: false, walkthrough: null },
    { kind: "win", goal: "light", attainable: true, walkthrough: solo },
    { kind: "win", goal: "never", attainable: false, walkthrough: null },
  ]);
  expect(routes.edges[routes.goals[3].targets[0]]).toMatchObject({
    step: solo[1],
    awards: ["lamp"],
  });
  expect(traps).toEqual([
    { edge: expect.any(Number), how: { ending: "lost" }, lasting: "rest of game" },
  ]);
  const edge = traps[0].edge;
  expect(routes.edges[edge]).toEqual({
    from: 0,
    to: expect.any(Number),
    step: { player: 1, kind: "move", exit: "east" },
    spaceId: "beacon.hall",
    durationMs: "1234",
    awards: [],
  });
  expect(routes.closed).toEqual([
    { edge, kind: "point", goal: "charts" },
    { edge, kind: "point", goal: "lamp" },
    { edge, kind: "win", goal: "light" },
  ]);
  expect(trapped).toMatchObject({
    status: "failed",
    refusal: { code: "TRAP" },
    result: {
      complete: true,
      walkthrough: solo,
      loss: [{ player: 1, kind: "move", exit: "east" }],
      lostEnding: "lost",
      unreachable: ["never"],
    },
  });
  await pack(1, "retrieval");
  const hammer = [{ player: 1, kind: "pickup", objectId: "beacon.hammer" }];
  expect(check()).toMatchObject({ status: "ok", result: { walkthrough: hammer } });
  expect(replay(hammer)).toMatchObject({ status: "ok", result: { ending: "light" } });
  await pack(1, "dark-retrieval");
  expect(replay(hammer)).toMatchObject({ status: "ok", result: { ending: "light" } });
  expect(check()).toMatchObject({ status: "ok", result: { walkthrough: hammer } });
  await pack(2);
  const together = [solo[0], { ...north, player: 2 }, solo[1]];
  expect(check()).toMatchObject({
    status: "failed",
    refusal: { code: "UNREACHABLE" },
    result: {
      missingPoints: [{ goal: "tool", requires: { is: "player-holds", thing: "beacon.hammer" } }],
      walkthrough: solo,
      elapsedMs: "2468",
      // Either player can earn charts, but reaching the tower always passes the gallery.
      routes: {
        goals: [
          { goal: "charts", walkthrough: [solo[0]] },
          { goal: "lamp" },
          { goal: "tool" },
          { goal: "light" },
        ],
        closed: [],
      },
    },
  });
  expect(replay(together)).toMatchObject({
    status: "ok",
    result: { ending: "light", elapsedMs: "2468" },
  });
  await pack(2, "turns");
  // Moving without touching the hammer is free. Passing advances the ordered seat.
  const ordered = check("--max-positions", "20");
  expect(ordered.result.walkthrough).toEqual(solo);
  expect(ordered.result.routes.edges).toContainEqual(
    expect.objectContaining({
      from: 0,
      step: { kind: "game-pass", player: 1 },
    }),
  );
  expect(replay(together)).toMatchObject({
    status: "ok",
    result: { ending: "light", elapsedMs: "2468" },
  });
  expect(replay([{ player: 2, kind: "game-pass" }])).toMatchObject({
    refusal: { code: "STEP_FAILED", message: expect.stringContaining("out-of-turn") },
  });
  await pack(1, "visible");
  expect(replay(hammer)).toMatchObject({ status: "ok", result: { ending: "light" } });
  await pack(1, "withheld");
  expect(replay(hammer)).toMatchObject({ refusal: { code: "NOT_WON" } });
  await pack(1, "rules");
  expect(check("--max-positions", "1")).toMatchObject({
    refusal: { code: "INCOMPLETE" },
    result: { complete: false, stopped: "max-positions" },
  });
  expect(replay(solo)).toMatchObject({
    status: "ok",
    result: { ending: "light", elapsedMs: "2468" },
  });
});
