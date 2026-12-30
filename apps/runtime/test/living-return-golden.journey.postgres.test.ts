// test-tier: 1
// test-seconds: 24
// test-claim: A visitor acts to return from both their own and a friend's step-out on replay.
// test-reason: Records and replays a multiplayer win through guest MCP with PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const { goldenSteps, play } = await import(
  new URL("../../../packages/world-toolchain/src/golden.mjs", import.meta.url).href
);

it("replays returns by acting after self and peer step-outs", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, client } = await start("returns", true, undefined, {
    time: "play",
    steadyWeather: true,
    policy: {
      games: [
        {
          id: "home",
          name: "Home",
          about: "Find the gallery.",
          players: { min: 1, max: 2 },
          start: { on: "world" },
          endings: [
            {
              id: "there",
              name: "There",
              how: "Go north.",
              says: "Home.",
              result: "win",
              when: { is: "player-in", space: "beacon.gallery" },
            },
          ],
        },
      ],
    },
  });
  const calls: object[] = [];
  async function run(name: string, input: Record<string, unknown>) {
    const { error, value } = await call(name, input);
    expect(error, name).toBe(false);
    if (value.outcome) expect(value.outcome.status, name).toBe("committed");
    calls.push({ name, input, answer: value });
    return value;
  }
  const host = await run("play_start", { entry: "invited", time: "play" });
  const friend = await run("play_join", { invitation: host.invitation });
  const { roster } = await run("play_look", { token: host.token, roster: true });
  expect(roster).toContainEqual(expect.objectContaining({ id: friend.personaId }));
  for (const leave of [
    { token: friend.token, stepOut: true },
    { token: host.token, peer: friend.personaId },
  ]) {
    await run("play_leave", leave);
    const back = await run("play_act", {
      token: friend.token,
      action: { kind: "say", text: "Back." },
    });
    expect(back.look.place.id).toBe("beacon.hall");
  }
  await run("play_act", { token: host.token, action: { kind: "go", exit: "north" } });
  await run("play_games", { token: host.token });
  const saved = JSON.stringify(goldenSteps({ calls }));
  expect(saved).not.toContain(friend.personaId);
  const steps = JSON.parse(saved);
  expect(steps[2]).toMatchObject({
    player: 1,
    action: { kind: "play_leave", peer: { player: 2 } },
  });
  const result = await play(client, steps);
  expect(result.failure).toBeUndefined();
  expect(result.matched).toEqual([true, true, true, true, true]);
  expect(result.ending.players).toContainEqual(
    expect.objectContaining({ you: true, result: "win" }),
  );
});
