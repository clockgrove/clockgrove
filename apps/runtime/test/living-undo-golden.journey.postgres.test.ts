// test-tier: 1
// test-seconds: 24
// test-claim: A fresh win replays saved-point requests using replacement IDs from refused saves.
// test-reason: Records and replays a saved-point win through guest MCP with PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const { goldenSteps, play } = await import(
  new URL("../../../packages/world-toolchain/src/golden.mjs", import.meta.url).href
);

it("replays saved-point replacement from the acting visitor’s receipt", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, client } = await start("points", true, undefined, {
    time: "play",
    steadyWeather: true,
    policy: {
      games: [
        {
          id: "home",
          name: "Home",
          about: "Find the gallery.",
          players: { min: 1, max: 1 },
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
    calls.push({ name, input, answer: value });
    return value;
  }
  const { token } = await run("play_start", { entry: "one", time: "play" });
  const act = (action: object) => run("play_act", { token, action });
  const save = () => run("play_undo", { token, point: "save" });
  expect((await save()).outcome.saved).toBe(true);
  const first = (await act({ kind: "undo-save" })).outcome;
  expect(first).toMatchObject({ code: "replace-saved-point", undoId: expect.any(String) });
  expect((await act({ kind: "undo-replace", undoId: first.undoId })).outcome.saved).toBe(true);
  const second = (await save()).outcome;
  expect(second).toMatchObject({ code: "replace-saved-point", undoId: expect.any(String) });
  const replacement = await run("play_undo", { token, answer: "replace", undoId: second.undoId });
  expect(replacement.outcome.saved).toBe(true);
  await act({ kind: "go", exit: "north" });
  await run("play_games", { token });

  const saved = JSON.stringify(goldenSteps({ calls }));
  expect(saved).not.toContain(first.undoId);
  expect(saved).not.toContain(second.undoId);
  const steps = JSON.parse(saved);
  expect(steps[0].action).toEqual({ kind: "play_undo", point: "save" });
  expect(steps[2].action).toEqual({ kind: "undo-replace", undoId: { receipt: 2 } });
  expect(steps[4].action).toEqual({ kind: "play_undo", answer: "replace", undoId: { receipt: 4 } });
  const result = await play(client, steps);
  expect(result.failure).toBeUndefined();
  expect(result.matched).toEqual([true, true, true, true, true, true]);
  expect(result.ending.players).toContainEqual(
    expect.objectContaining({ you: true, result: "win" }),
  );
});
