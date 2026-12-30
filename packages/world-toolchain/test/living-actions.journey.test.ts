// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 16
// test-claim: The installed living checker unlocks a sealed way and replays a handoff after a departure.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installToolchain } from "./installed-runtime.js";

it("opens a sealed way from the visitor menu and replays gifts and reentry", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-actions-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const run = (command: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [cli, "pack", command, "--pack", ".", "--game", "race", ...args],
      { cwd, encoding: "utf8" },
    );
    expect(stderr).toBe("");
    const reply = JSON.parse(stdout);
    expect(status).toBe(reply.exitCode);
    return reply;
  };
  const objectId = "beacon.hammer";
  await writePack(
    cwd,
    await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
      ...policy,
      livingOnly: true,
      maximumPlayers: 2,
      spaces: policy.spaces.map(({ denyEntry: _, ...space }) => ({
        ...space,
        exits: space.exits.filter((e) => e.name === "north"),
      })),
      mobility: {
        ...policy.mobility,
        acceptsGifts: [],
        archetypes: policy.mobility!.archetypes.map((a) => ({
          ...a,
          mobility: a.id === "beacon.hammer-kind" ? "world" : "anchored",
        })),
      },
      fastenings: [
        {
          id: "gate",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: objectId,
          sealed: true,
          withstands: 1,
        },
      ],
      games: [
        {
          id: "race",
          name: "Race",
          about: "Open the gate.",
          players: { min: 2, max: 2 },
          start: { on: "players" },
          endings: [
            {
              id: "light",
              name: "Light",
              how: "Climb.",
              says: "Done.",
              result: "win",
              when: { is: "player-in", space: "beacon.gallery" },
            },
          ],
        },
      ],
    })),
  );
  const pickup = { player: 1, kind: "pickup", objectId };
  const open = { player: 1, kind: "offer", act: { kind: "unfasten", target: "north" } };
  const move = { player: 1, kind: "move", exit: "north" };
  // Check acceptance through departure and reentry after pickup within the search budget, then replay the full five-step handoff.
  const checked = run("winnability", "--max-positions", "350");
  expect(checked).toMatchObject({ result: { walkthrough: [pickup, open, move] } });
  const replay = (steps: object[]) => run("walkthrough", "--steps", JSON.stringify(steps));
  expect(replay(checked.result.walkthrough)).toMatchObject({
    status: "ok",
    result: { ending: "light" },
  });
  const gift = { player: 1, kind: "offer", act: { kind: "give", objectId, to: "guest-2" } };
  const handoff = [
    pickup,
    gift,
    { player: 2, kind: "offer", act: { kind: "accept-gift", personId: "guest-1" } },
    { player: 2, kind: "leave" },
    { player: 2, kind: "join" },
  ];
  const [take, offer, accept, leave, joinAgain] = handoff;
  for (const path of [
    [take, offer, accept, leave],
    [take, leave, joinAgain],
  ]) {
    let from = 0;
    for (const step of path) {
      const edge = checked.result.routes.edges.find(
        (e: { from: number; step: unknown }) => e.from === from && isDeepStrictEqual(e.step, step),
      );
      expect(edge, JSON.stringify(step)).toBeDefined();
      from = edge.to;
    }
  }
  expect(replay([...handoff, pickup, open, move])).toMatchObject({
    refusal: { code: "STEP_FAILED" },
    result: { index: 5 },
  });
  const allow = { player: 2, kind: "offer", act: { kind: "own-allow", objectId, to: "guest-1" } };
  expect(replay([...handoff, allow, pickup, open, move])).toMatchObject({
    status: "ok",
    result: { ending: "light" },
  });
  expect(replay([pickup, { player: 2, kind: "leave" }, gift])).toMatchObject({
    refusal: { code: "STEP_FAILED" },
    result: { index: 2 },
  });

  await rm(join(cwd, "resources"), { recursive: true, force: true });
  const put = { kind: "put", objectId, containerId: "beacon.chest" };
  const packing = await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
    ...policy,
    livingOnly: true,
    maximumPlayers: 1,
    spaces: policy.spaces.map(({ denyEntry: _, ...space }) => ({ ...space, exits: [] })),
    mobility: {
      ...policy.mobility,
      archetypes: policy.mobility!.archetypes.map((a) => ({
        ...a,
        mobility: a.id === "beacon.hammer-kind" ? "world" : "anchored",
      })),
    },
    games: [
      {
        id: "race",
        name: "Race",
        about: "Stow the hammer.",
        players: { min: 1, max: 1 },
        start: { on: "players" },
        tests: [{ ...swingTest, act: put }],
        score: {
          name: "Packing",
          points: [
            { id: "neat", worth: 1, when: { is: "tried", test: "swing", result: "good" } },
            { id: "gallery", worth: 1, when: { is: "player-in", space: "beacon.gallery" } },
          ],
        },
        endings: [
          {
            id: "packed",
            name: "Packed",
            how: "Pack neatly.",
            says: "Done.",
            result: "win",
            when: { is: "score", atLeast: 1 },
          },
        ],
      },
    ],
  }));
  await writePack(cwd, packing);
  const offered = { player: 1, kind: "offer", act: put };
  // The first layer after pickup contains the plain act and all three claims.
  const stowing = run("winnability", "--max-positions", "12").result;
  const claims = ["good", "fair", "poor"].map((result) => ({ ...offered, result }));
  expect(stowing.walkthrough).toEqual([pickup, claims[0]]);
  expect(
    stowing.routes.edges
      .filter(
        (e: { from: number; step: { act?: unknown } }) =>
          e.from === 1 && isDeepStrictEqual(e.step.act, put),
      )
      .map((e: { step: unknown }) => e.step),
  ).toEqual([offered, ...claims]);
  expect(replay(stowing.walkthrough)).toMatchObject({ status: "ok", result: { ending: "packed" } });

  const dark = await editVisitorPolicy(packing, (policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: true })),
  }));
  await writePack(cwd, dark);
  const packed = run("winnability", "--max-positions", "12").result;
  expect(packed.walkthrough).toEqual([pickup, { player: 1, ...put, result: "good" }]);
  expect(replay(packed.walkthrough)).toMatchObject({ result: { ending: "packed" } });

  await writePack(
    cwd,
    await editVisitorPolicy(dark, (policy) => ({
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === objectId ? { ...item, discoverBy: "listen" } : item,
      ),
      stateConditions: [
        { entityId: objectId, state: "found", actions: ["touch"], reason: "Feel for the hammer." },
      ],
      games: policy.games!.map((game) => ({
        ...game,
        tests: [swingTest],
        score: {
          ...game.score,
          points: [
            ...game.score!.points,
            { id: "miss", worth: 1, when: { is: "tried", test: "swing", result: "poor" } },
          ],
        },
      })),
    })),
  );
  // The hammer can strike from the floor, but only after this player finds it.
  const struck = run("winnability", "--max-positions", "12").result;
  expect(struck.walkthrough).toEqual([
    { player: 1, kind: "offer", act: { kind: "touch" } },
    {
      player: 1,
      kind: "use",
      toolId: expect.stringMatching(/^visitor-object-\d+$/),
      targetId: "beacon.desk",
      use: "strike",
      result: "good",
    },
  ]);
  expect(struck.routes.goals[0]).toMatchObject({
    goal: "neat",
    routes: [{ ways: [{ by: "tool", past: "beacon.desk" }] }],
  });
  expect(struck.routes.goals[2]).toMatchObject({
    goal: "miss",
    routes: [
      {
        walkthrough: [struck.walkthrough[0], { ...struck.walkthrough[1], result: "poor" }],
        ways: [],
      },
    ],
  });
  expect(replay(struck.walkthrough)).toMatchObject({ result: { ending: "packed" } });
});
