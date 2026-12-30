// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: Players preview and advance independently, restarting on discovery or a suggested act by handle.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("previews without advancing and resets for discoveries and a resolved pickup", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const game = { players: { min: 1, max: 2 }, start: { on: "players" }, about: "Find the way." };
  const ending = { id: "home", name: "Home", how: "Find home.", says: "Home!", result: "win" };
  const { call } = await start("progress", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: (p) => ({
      entities: p.entities.map((item) =>
        item.id === "beacon.axe-01"
          ? { ...item, discoverBy: "touch" }
          : item.id === "beacon.hammer"
            ? { ...item, light: { flame: true, heat: true } }
            : item,
      ),
      spaces: p.spaces.map(({ denyEntry, ...space }) => ({
        ...space,
        dark: space.id === "beacon.tower",
        exits:
          space.id === "beacon.hall"
            ? [{ name: "stairs", to: "beacon.tower" }]
            : space.id === "beacon.tower"
              ? [{ name: "back", to: "beacon.hall" }]
              : [],
      })),
      games: [
        {
          ...game,
          id: "help",
          name: "Help",
          endings: [{ ...ending, when: { is: "elapsed", ms: 600000 } }],
          hints: [{ nudge: "Look carefully.", pointer: "Look down.", answer: "Try the floor." }],
          hintCosts: { pointer: 2 },
          allowNegativeHintScore: true,
        },
        {
          ...game,
          id: "shine",
          name: "Shine",
          walkthroughHints: {},
          endings: [
            {
              ...ending,
              when: {
                is: "all",
                of: [
                  { is: "thing-state", thing: "beacon.hammer", state: "burning" },
                  { is: "player-holds", thing: "beacon.axe-01" },
                ],
              },
            },
            {
              ...ending,
              id: "early",
              name: "Too soon",
              result: "loss",
              when: { is: "player-holds", thing: "beacon.axe-01" },
            },
          ],
        },
        {
          ...game,
          id: "fetch",
          name: "Fetch",
          walkthroughHints: {},
          endings: [
            {
              ...ending,
              when: {
                is: "all",
                of: [
                  { is: "player-in", space: "beacon.tower" },
                  { is: "player-holds", thing: "beacon.axe-01" },
                ],
              },
            },
          ],
        },
      ],
    }),
  });
  const { token } = (await call("play_join")).value;
  const bo = (await call("play_join")).value;
  async function act(action: object, who = token) {
    const result = await call("play_act", { token: who, action });
    expect(result.value.outcome, result.text).toMatchObject({ status: "committed" });
  }
  async function ask(fields: object = {}, who = token) {
    const result = await call("play_hint", { token: who, ...fields });
    expect(result.error, result.text).toBe(false);
    expect(result.value.hint, result.text).toBeDefined();
    return result.value.hint;
  }
  const games = async () => (await call("play_games", { token })).value.playing;
  await act({ kind: "game-start", game: "help" });
  const gameId = (await games())[0].id;
  await act({ kind: "game-invite", gameId, personaId: bo.personaId });
  await act({ kind: "game-join", gameId }, bo.token);
  expect(await ask({ preview: true })).toMatchObject({
    level: "nudge",
    cost: 0,
    text: "This hint is free.",
  });
  expect(await ask()).toMatchObject({ level: "nudge", text: "Look carefully." });
  const quote = await ask({ preview: true });
  expect(quote).toMatchObject({
    level: "pointer",
    cost: 2,
    text: "This hint costs 2 points. Take it?",
  });
  expect(await ask()).toEqual(quote);
  expect((await ask({}, bo.token)).level).toBe("nudge");
  await act(quote.action);
  expect(await ask()).toMatchObject({ level: "pointer", text: "Look down." });
  expect(await ask()).toMatchObject({ level: "answer", text: "Try the floor." });
  expect((await ask()).level).toBe("answer");
  await act({ kind: "touch" });
  expect((await ask()).level).toBe("nudge");
  expect((await ask({ preview: true }, bo.token)).cost).toBe(2);
  await act({ kind: "game-start", game: "fetch" });
  const fetch = { gameId: (await games()).find((g: { id: string }) => g.id !== gameId).id };
  expect((await ask(fetch)).level).toBe("nudge");
  expect((await ask({ ...fetch, level: "answer" })).text).toBe("Pick up Axe.");
  const carry = async (thingId: string) => {
    const result = await call("shared_carry", { token, act: "pickup", thingId });
    expect(result.value.outcome, result.text).toMatchObject({ status: "committed" });
  };
  await carry("beacon.hammer");
  expect((await ask({ ...fetch, preview: true })).level).toBe("answer");
  await act({ kind: "game-start", game: "shine" });
  const shine = {
    gameId: (await games()).find((g: { id: string }) => g.id !== gameId && g.id !== fetch.gameId)
      .id,
  };
  expect((await ask({ ...shine, level: "answer" })).text).toBe("Light Hammer.");
  await act({ kind: "light", target: "beacon.hammer" });
  expect((await ask(shine)).level).toBe("nudge");
  await act({ kind: "extinguish", target: "beacon.hammer" });
  await carry("visitor-object-9");
  expect(await ask(fetch)).toMatchObject({ level: "nudge", text: "Look for a way out." });
  await act({ kind: "go", exit: "stairs" });
  expect((await ask({ gameId })).level).toBe("nudge");
  expect((await ask({ gameId, preview: true })).level).toBe("pointer");
  await act({ kind: "light", target: "beacon.hammer" });
  expect((await ask({ gameId })).level).toBe("nudge");
  // Bo sees the lit tower and leaves without ever asking for a hint there.
  await act({ kind: "go", exit: "stairs" }, bo.token);
  await act({ kind: "go", exit: "back" }, bo.token);
  expect((await ask({ gameId }, bo.token)).level).toBe("nudge");
  await act({ kind: "go", exit: "stairs" }, bo.token);
  expect((await ask({ gameId }, bo.token)).level).toBe("pointer");
  await act({ kind: "go", exit: "back" });
  expect((await ask({ gameId })).level).toBe("nudge");
  await act({ kind: "go", exit: "stairs" });
  expect((await ask({ gameId })).level).toBe("pointer");
  await act({ kind: "go", exit: "back" });
  expect((await ask({ gameId })).level).toBe("answer");
});
