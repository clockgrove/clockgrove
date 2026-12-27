// test-tier: 0
// test-seconds: 6
// test-claim: The installed living checker unlocks a sealed way and replays a handoff after a departure.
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
  const checked = run("winnability", "--max-positions", "400");
  expect(checked).toMatchObject({ result: { walkthrough: [pickup, open, move] } });
  const replay = (steps: object[]) => run("walkthrough", "--steps", JSON.stringify(steps));
  expect(replay(checked.result.walkthrough)).toMatchObject({
    status: "ok",
    result: { ending: "light" },
  });
  const gift = { player: 1, kind: "offer", act: { kind: "give", objectId, to: "guest-2" } };
  const handoff = [pickup, gift, { player: 2, kind: "leave" }, { player: 2, kind: "join" }];
  let from = 0;
  for (const step of handoff) {
    const edge = checked.result.routes.edges.find(
      (e: { from: number; step: unknown }) => e.from === from && isDeepStrictEqual(e.step, step),
    );
    expect(
      edge,
      JSON.stringify({
        step,
        from,
        last: checked.result.routes.edges.at(-1)?.from,
        stopped: checked.result.stopped,
      }),
    ).toBeDefined();
    from = edge.to;
  }
  expect(replay([...handoff, pickup, open, move])).toMatchObject({
    status: "ok",
    result: { ending: "light" },
  });
  expect(replay([pickup, { player: 2, kind: "leave" }, gift])).toMatchObject({
    refusal: { code: "STEP_FAILED" },
    result: { index: 2 },
  });
});
