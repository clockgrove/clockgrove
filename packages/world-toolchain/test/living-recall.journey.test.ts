// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 18
// test-claim: A shared player can call a perceived thing back from another room, even after a departure.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installToolchain } from "./installed-runtime.js";

it("searches and replays recall only for a player who knows the thing at entry", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-recall-"));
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
  const gallery = async (event: boolean) =>
    writePack(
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
        games: [
          {
            id: "race",
            name: "Race",
            about: "Bring the hammer back from the one-way gallery.",
            players: { min: 2, max: 2 },
            start: event
              ? { on: "event", type: "visitor.mobility", thing: objectId }
              : { on: "players" },
            score: {
              name: "Delivery",
              points: [
                {
                  id: "delivered",
                  worth: 1,
                  when: { is: "thing-in", thing: objectId, space: "beacon.gallery" },
                },
              ],
            },
            endings: [
              {
                id: "returned",
                name: "Returned",
                how: "Take the returned hammer.",
                says: "Done.",
                result: "win",
                when: {
                  is: "all",
                  of: [
                    { is: "score", atLeast: 1 },
                    { is: "thing-in", thing: objectId, space: "beacon.hall" },
                    { is: "player-holds", thing: objectId },
                  ],
                },
              },
            ],
          },
        ],
      })),
    );

  await gallery(false);
  const pickup = { player: 1, kind: "pickup", objectId };
  const move = { player: 1, kind: "move", exit: "north" };
  const recall = { player: 2, kind: "offer", act: { kind: "recall", objectId } };
  const leave = { player: 1, kind: "leave" };
  const drop = { ...pickup, kind: "drop" };
  const take = { ...pickup, player: 2 };
  const replay = (steps: object[]) => run("walkthrough", "--steps", JSON.stringify(steps));
  // Only the first few layers are needed to see the departure and return.
  const checked = run("winnability", "--max-positions", "350");
  expect(checked.result.walkthrough).toEqual([pickup, move, recall, take]);
  for (const path of [
    [pickup, move, recall],
    [pickup, move, leave, recall],
  ]) {
    const played = replay([...path, take]);
    expect(played).toMatchObject({
      status: "ok",
      result: { ending: "returned", steps: path.length + 1 },
    });
    let from = 0;
    for (const step of path) {
      const edge = checked.result.routes.edges.find(
        (e: { from: number; step: unknown }) => e.from === from && isDeepStrictEqual(e.step, step),
      );
      expect(
        edge,
        JSON.stringify({
          from,
          step,
          stopped: checked.result.stopped,
          acts: checked.result.scope.acts,
        }),
      ).toBeDefined();
      from = edge.to;
    }
  }
  const gift = { player: 1, kind: "offer", act: { kind: "give", objectId, to: "guest-2" } };
  expect(
    replay([
      pickup,
      gift,
      { player: 2, kind: "offer", act: { kind: "accept-gift", personId: "guest-1" } },
      { player: 2, kind: "offer", act: { kind: "own-allow", objectId, to: "guest-1" } },
      { ...move, player: 2 },
      { ...recall, player: 1 },
      pickup,
    ]),
  ).toMatchObject({
    status: "ok",
    result: { ending: "returned", steps: 7 },
  });
  for (const path of [
    [pickup, { ...recall, player: 1 }],
    [pickup, { ...move, player: 2 }, recall],
    [pickup, move, take],
    [pickup, move, drop, recall],
    [{ ...leave, player: 2 }, pickup, { player: 2, kind: "join" }, recall],
  ]) {
    expect(replay(path)).toMatchObject({
      refusal: { code: "STEP_FAILED" },
      result: { index: path.length - 1 },
    });
  }

  // The pickup itself seats the players, after the hammer has disappeared from view.
  await gallery(true);
  const triggered = run("winnability", "--max-positions", "350");
  expect(triggered.result.walkthrough).toEqual([pickup, move, recall, take]);
  expect(replay([pickup, move, leave, recall, take])).toMatchObject({
    status: "ok",
    result: { ending: "returned", steps: 5 },
  });
});
