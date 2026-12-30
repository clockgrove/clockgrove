// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 3
// test-claim: The installed living checker distinguishes a lucky skill result from a forced win and replays the claim.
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

it("plays every claimed result under an eligible role and distinguishes forced wins", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-claims-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const run = (command: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        cli,
        "pack",
        command,
        "--pack",
        ".",
        ...(command === "walkthrough" || args.length ? ["--game", "race"] : []),
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
    expect(stderr).toBe("");
    const reply = JSON.parse(stdout);
    expect(status).toBe(reply.exitCode);
    return reply;
  };
  const reached = { is: "player-in", space: "beacon.gallery" };
  const tried = (result: string) => ({ is: "tried", test: "climb", result });
  const goal = { id: "light", name: "Light", how: "Climb.", says: "Done.", result: "win" };
  async function pack(mode: "risk" | "sure" | "event" | "seats") {
    const maximumPlayers = mode === "seats" ? 2 : 1;
    const event = mode === "event";
    await writePack(
      cwd,
      await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
        ...policy,
        livingOnly: true,
        maximumPlayers,
        spaces: policy.spaces.map(({ denyEntry: _, ...space }) => ({
          ...space,
          exits: space.exits.filter((e) => e.name === "north"),
        })),
        mobility: {
          ...policy.mobility,
          archetypes: policy.mobility!.archetypes.map((a) => ({ ...a, mobility: "anchored" })),
        },
        games: [
          {
            id: "race",
            name: "Race",
            about: "Go north.",
            players: {
              min: 1,
              max: maximumPlayers,
              ...(!event && { guests: false, roles: ["climber"] }),
            },
            start: event ? { on: "event", type: "VisitorTransition" } : { on: "players" },
            ...(mode !== "seats" &&
              !event && {
                score: {
                  name: "Score",
                  points: [
                    {
                      id: "skilled",
                      worth: 1,
                      when:
                        mode === "risk"
                          ? tried("good")
                          : { is: "any", of: ["good", "fair", "poor"].map(tried) },
                    },
                    { id: "summit", worth: 1, when: { is: "player-in", space: "beacon.tower" } },
                  ],
                },
                tests: [
                  {
                    ...swingTest,
                    poor: { happens: true, words: "Barely made it." },
                    id: "climb",
                    act: { kind: "moved", spaceId: "beacon.gallery" },
                  },
                ],
              }),
            endings:
              mode === "seats" || event
                ? [{ ...goal, when: reached }]
                : [
                    {
                      ...goal,
                      when: { is: "score", atLeast: 1 },
                    },
                    { ...goal, id: "miss", result: "loss", when: reached },
                  ],
          },
        ],
      })),
    );
  }
  await pack("risk");
  const north = { player: 1, kind: "move", exit: "north" };
  const win = [{ ...north, result: "good" }];
  expect(run("winnability-worst-case")).toMatchObject({
    refusal: { code: "NOT_FORCED" },
    result: { complete: true, forcedWin: false },
  });
  const risk = run("winnability");
  expect(risk).toMatchObject({
    refusal: { code: "TRAP" },
    result: { scope: { role: "climber" }, complete: true, forcedWin: false, walkthrough: win },
  });
  expect(risk.result.routes.edges.map((edge: { step: unknown }) => edge.step)).toEqual([
    north,
    ...win,
    { ...north, result: "fair" },
    { ...north, result: "poor" },
  ]);
  expect(run("walkthrough", "--steps", JSON.stringify(win))).toMatchObject({
    status: "ok",
    result: { ending: "light" },
  });
  expect(
    run("walkthrough", "--steps", JSON.stringify([{ ...north, result: "poor" }])),
  ).toMatchObject({ refusal: { code: "NOT_WON" }, result: { ending: "miss" } });
  await pack("sure");
  expect(run("winnability")).toMatchObject({
    result: { complete: true, forcedWin: true, walkthrough: win },
  });
  expect(run("winnability", "--max-positions", "3")).toMatchObject({
    result: { complete: false, forcedWin: null },
  });
  await pack("event");
  expect(run("winnability")).toMatchObject({
    status: "ok",
    result: { complete: true, forcedWin: true, walkthrough: [north] },
  });
  await pack("seats");
  const arrival = { player: 2, kind: "join" };
  const invitation = { player: 1, kind: "game-invite", guest: 2 };
  const seat = { player: 2, kind: "game-join" };
  const shared = run("winnability", "--max-positions", "30");
  expect(shared.result.scope).toMatchObject({ players: 2, seated: 1, role: "climber" });
  let from = 0;
  const route = [arrival, invitation, seat, { ...north, player: 2 }];
  for (const step of route) {
    const edge = shared.result.routes.edges.find(
      (e: { from: number; step: unknown }) => e.from === from && isDeepStrictEqual(e.step, step),
    );
    expect(edge).toBeDefined();
    from = edge.to;
  }
  expect(run("walkthrough", "--steps", JSON.stringify(route))).toMatchObject({
    status: "ok",
    result: { ending: "light" },
  });
});
